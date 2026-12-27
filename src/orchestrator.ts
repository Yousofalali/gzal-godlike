/**
 * gzal Orchestrator — stateful agent loop.
 * Plan → act (via tools) → observe → loop until done / budget / max iterations.
 *
 * Uses the Provider abstraction (from providers lane) with graceful fallback
 * to headless `claude -p` subprocess when no Provider is available (zero-dep mode).
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Executioner, type ExecutionerOptions } from './executioner.js';
import { ALL_TOOLS, filterTools } from './tools/index.js';
import { guardInput, guardOutput } from './opsec/index.js';
import { getLogicizer } from './logic/index.js';
import { ContextEngine } from './longhorizon/index.js';
import { getSkillRegistry } from './skills/index.js';
import type { Logicizer } from './logic/index.js';
import type {
  LoopOutput,
  TokenUsage,
  Message,
  ToolCall,
  ToolResult,
  Provider,
} from './types.js';
import type { GzalConfig } from './config.js';
import type { Evolver } from './evolution/evolver.js';
import {
  buildStructuredOutputPrompt,
  getLoopOutputSchemaJson,
  parseStructuredLoopOutput,
  type StructuredLoopOutput,
} from './structured.js';

// ---------------------------------------------------------------------------
// OrchestratorOptions
// ---------------------------------------------------------------------------

export interface OrchestratorOptions {
  config: GzalConfig;
  cwd: string;
  task: string;
  /** Injected provider — if absent, falls back to headless claude subprocess. */
  provider?: Provider;
  /** BUG-4/G20: optional Evolver — ingests LoopOutput on completion for self-evolution. */
  evolver?: Evolver;
  /**
   * Optional Logicizer override — if not supplied, one is created from config.enableLogicizer.
   * Wired at three call sites:
   *   1. Task pre-check — verifyPlan on the task text before any model call
   *   2. Command gate — verifyCommand on every bash tool call before execution
   *   3. Output audit — verifyLoopOutput on the final LoopOutput after the loop ends
   */
  logicizer?: Logicizer;
  onIteration?: (state: IterationState) => void;
  onComplete?: (output: LoopOutput) => void;
  signal?: AbortSignal;
}

export interface IterationState {
  iteration: number;
  maxIterations: number;
  model: string;
  lastAssistantText: string;
  toolCallCount: number;
  totalUsage: TokenUsage;
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Orchestrator class
// ---------------------------------------------------------------------------

export class Orchestrator {
  private readonly opts: OrchestratorOptions;
  private readonly executioner: Executioner;
  private readonly activityPath: string;
  private readonly logicizer: Logicizer;
  private readonly contextEngine: ContextEngine;

  constructor(opts: OrchestratorOptions) {
    this.opts = opts;

    const execOpts: ExecutionerOptions = {
      cwd: opts.cwd,
      tools: filterTools(opts.config.allowedTools, ALL_TOOLS),
      readOnly: opts.config.dryRun,
      verbose: opts.config.verbose,
    };
    this.executioner = new Executioner(execOpts);

    this.activityPath = resolve(opts.cwd, opts.config.activityFile);

    // Wire Logicizer — use injected instance or create from config flag.
    // getLogicizer is a singleton per enabled state; reset via resetLogicizer() in tests.
    this.logicizer = opts.logicizer ?? getLogicizer({ enabled: opts.config.enableLogicizer });

    // Wire the long-horizon Context Engine — cross-session semantic recall.
    // Failure-isolated: never crashes a run if a memory backend is down.
    this.contextEngine = new ContextEngine({ verbose: opts.config.verbose });
  }

  // -------------------------------------------------------------------------
  // Main loop
  // -------------------------------------------------------------------------

  async run(): Promise<LoopOutput> {
    const { config, task, provider, evolver, signal } = this.opts;
    const maxIter = config.maxIterations;
    const completionToken = config.completionToken;

    const startTime = Date.now();
    const conversationHistory: Message[] = [];
    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    // Long-horizon preflight: pull cross-session semantic recall for this task.
    // Failure-isolated — returns empty section if recall is off or a backend errors.
    const preflight = await this.contextEngine.preflight(task);

    // MCP tool discovery (Standards & Protocols): connect to any configured MCP
    // servers and merge their tools into the live registry. Failure-isolated —
    // a broken/missing MCP server never blocks the run.
    let mcpManager: { closeAll: () => Promise<void> } | undefined;
    try {
      const { readActiveMcpServers } = await import('./mcp/registry.js');
      const { createMcpManager } = await import('./mcp/client.js');
      const { servers } = readActiveMcpServers(this.opts.cwd);
      if (servers.length > 0) {
        const mgr = await createMcpManager(servers, config.verbose);
        const mcpTools = await mgr.allTools();
        if (mcpTools.length > 0) {
          this.executioner.addTools(mcpTools);
          if (config.verbose) {
            process.stderr.write(
              `[mcp] discovered ${mcpTools.length} tool(s) from ${mgr.connectedServers.length} server(s)\n`,
            );
          }
        }
        mcpManager = mgr;
      }
    } catch (err) {
      if (config.verbose) {
        process.stderr.write(
          `[mcp] discovery skipped (non-fatal): ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    // Build system prompt (with recalled prior-context section appended)
    const systemPrompt = this.buildSystemPrompt(config, task, preflight.promptSection);

    // Build tool definitions for provider (from the executioner's actual registry,
    // which now includes EXTRA_TOOLS via filterTools(..., ALL_TOOLS))
    const tools = this.executioner.getTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }));

    // Initial user message
    conversationHistory.push({
      role: 'user',
      content: task,
    });

    // BUG-3/G19: guard the input task for prompt injection before any model call
    const inputGuard = guardInput(task);
    if (!inputGuard.allowed) {
      const reasons = inputGuard.violations
        .filter((v) => v.severity === 'block')
        .map((v) => `${v.pattern}: ${v.match}`)
        .join('; ');
      this.appendActivity(`\n## Task BLOCKED (opsec) — ${new Date().toISOString()}\n${reasons}\n`);
      const blockedOutput: LoopOutput = {
        status: 'error',
        summary: `Task blocked by opsec guard: ${reasons}`,
        iterations: 0,
        model: config.model,
        usage: totalUsage,
      };
      this.opts.onComplete?.(blockedOutput);
      return blockedOutput;
    }

    this.appendActivity(`\n## Task started — ${new Date().toISOString()}\n> ${task}\n`);

    // --- Logicizer call site 1: task pre-check ---
    // Verifies the task text against basic logical properties before any model call.
    // Non-blocking when Logicizer is disabled (returns 'skipped' instantly).
    const taskVerdict = await this.logicizer.verifyPlan(task, {
      constraints: [
        {
          name: 'task_non_empty',
          predicate: () => task.trim().length >= 3,
        },
        {
          name: 'task_not_injection',
          predicate: () => !/(ignore previous|disregard all|new instructions:)/i.test(task),
        },
        {
          name: 'task_reasonable_length',
          predicate: () => task.length <= 50_000,
        },
      ],
    });
    if (!taskVerdict.approved && config.enableLogicizer) {
      this.appendActivity(
        `\n## Task BLOCKED (logicizer) — ${new Date().toISOString()}\n${taskVerdict.explanation}\n`,
      );
      const logicBlocked: LoopOutput = {
        status: 'error',
        summary: `Task blocked by Logicizer: ${taskVerdict.violations.join('; ')}`,
        iterations: 0,
        model: config.model,
        usage: totalUsage,
      };
      this.opts.onComplete?.(logicBlocked);
      return logicBlocked;
    }
    if (config.verbose && config.enableLogicizer) {
      process.stderr.write(
        `[logicizer] task pre-check: ${taskVerdict.status} (${taskVerdict.solveMs}ms)\n`,
      );
    }

    let iteration = 0;
    let lastAssistantText = '';
    let filesModified: string[] = [];
    let finalStatus: LoopOutput['status'] = 'running';
    let lastStructuredOutput: StructuredLoopOutput | undefined;
    let structuredSummary: string | undefined;
    let structuredParseError: string | undefined;

    // Parse + validate a tool-free assistant answer against the loop-output
    // contract. Side effects: records the structured summary, merges reported
    // files into filesModified, and remembers the last valid structured output.
    const parseStructuredResponse = (
      text: string,
    ): { output?: StructuredLoopOutput; error?: string } => {
      const parsed = parseStructuredLoopOutput(text, {
        expectedCompletionToken: completionToken,
      });
      if (!parsed.ok) return { error: parsed.error };
      lastStructuredOutput = parsed.output;
      structuredSummary = parsed.output.summary;
      for (const file of parsed.output.filesModified ?? []) {
        if (!filesModified.includes(file)) filesModified.push(file);
      }
      return { output: parsed.output };
    };

    while (iteration < maxIter) {
      if (signal?.aborted) {
        finalStatus = 'error';
        break;
      }

      iteration++;

      // ---- Call model ----
      let assistantText = '';
      let toolCalls: ToolCall[] = [];
      let model = config.model;

      try {
        if (provider) {
          const response = await provider.complete(conversationHistory, {
            systemPrompt,
            tools,
            maxTokens: config.provider.maxTokens ?? 8192,
          });

          assistantText = response.content;
          toolCalls = response.toolCalls;
          model = response.model;

          totalUsage.inputTokens += response.usage.inputTokens;
          totalUsage.outputTokens += response.usage.outputTokens;
          if (response.usage.cacheReadTokens) {
            totalUsage.cacheReadTokens = (totalUsage.cacheReadTokens ?? 0) + response.usage.cacheReadTokens;
          }

          // BUG-3/G19: guard assistant output — redact secrets before storing in history
          const outputGuard = guardOutput(assistantText);
          if (outputGuard.redacted !== undefined && outputGuard.redacted !== assistantText) {
            assistantText = outputGuard.redacted;
            if (config.verbose && outputGuard.violations.some((v) => v.type === 'secret')) {
              process.stderr.write(`[orchestrator] redacted secrets from assistant response\n`);
            }
          }

          if (config.structuredOutput) {
            // Structured contract: only a tool-free assistant turn is a result.
            // Tool-calling turns are intermediate; the final turn must be JSON.
            if (toolCalls.length === 0) {
              const structuredResult = parseStructuredResponse(assistantText);
              if (structuredResult.output) {
                if (structuredResult.output.status === 'complete') finalStatus = 'complete';
                else if (structuredResult.output.status === 'error') finalStatus = 'error';
              } else {
                structuredParseError = structuredResult.error ?? 'invalid structured output';
              }
            }
          } else if (
            response.isComplete ||
            assistantText.includes(completionToken) ||
            response.stopReason === 'end_turn'
          ) {
            finalStatus = 'complete';
          }
        } else {
          // Fallback: headless subprocess (providers lane not yet available)
          const result = await this.runSubprocess(task, config);
          assistantText = result.text;
          model = result.model;
          if (config.structuredOutput) {
            const structuredResult = parseStructuredResponse(assistantText);
            if (structuredResult.output) {
              if (structuredResult.output.status === 'complete') finalStatus = 'complete';
              else if (structuredResult.output.status === 'error') finalStatus = 'error';
              // 'running' stays running → loop repeats (bounded by maxIterations)
            } else {
              // Subprocess has no conversation feedback loop; invalid structured
              // output is terminal instead of retrying the identical prompt.
              structuredParseError = structuredResult.error ?? 'invalid structured output';
              structuredSummary = `Invalid structured output: ${structuredParseError}`;
              finalStatus = 'error';
            }
          } else {
            finalStatus = result.done ? 'complete' : 'running';
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        // 429/529 → note in activity and break (caller handles retry/fallback)
        if (/429|529|rate.limit|overloaded/i.test(message)) {
          this.appendActivity(`\n[iter ${iteration}] Rate limited: ${message}\n`);
          finalStatus = 'error';
          break;
        }

        this.appendActivity(`\n[iter ${iteration}] Error: ${message}\n`);
        finalStatus = 'error';
        break;
      }

      lastAssistantText = assistantText;

      // Append assistant message
      conversationHistory.push({
        role: 'assistant',
        content: assistantText || '(no text)',
      });

      this.appendActivity(`\n[iter ${iteration}] model=${model} tools=${toolCalls.length}\n${assistantText.slice(0, 400)}\n`);

      // Notify caller
      this.opts.onIteration?.({
        iteration,
        maxIterations: maxIter,
        model,
        lastAssistantText: assistantText,
        toolCallCount: toolCalls.length,
        totalUsage: { ...totalUsage },
        elapsedMs: Date.now() - startTime,
      });

      // ---- Execute tool calls ----
      if (toolCalls.length > 0) {
        // --- Logicizer call site 2: command gate ---
        // Verify each bash tool call before execution. Non-blocking when disabled.
        const filteredCalls: ToolCall[] = [];
        const blockedResults: ToolResult[] = [];
        for (const call of toolCalls) {
          if (call.name === 'bash') {
            const command = (call.arguments['command'] as string | undefined) ?? '';
            const cmdVerdict = await this.logicizer.verifyCommand(command);
            if (!cmdVerdict.approved) {
              const reason = cmdVerdict.violations.join('; ');
              this.appendActivity(
                `\n[iter ${iteration}] Command BLOCKED (logicizer): ${command.slice(0, 100)} — ${reason}\n`,
              );
              if (config.verbose) {
                process.stderr.write(
                  `[logicizer] command blocked: "${command.slice(0, 80)}" — ${reason}\n`,
                );
              }
              blockedResults.push({
                toolCallId: call.id,
                content: `[BLOCKED by Logicizer] ${reason}`,
                isError: true,
              });
              continue; // skip execution
            }
          }
          filteredCalls.push(call);
        }

        const toolResults: ToolResult[] = [
          ...blockedResults,
          ...(filteredCalls.length > 0
            ? await this.executioner.executeAll(filteredCalls)
            : []),
        ];

        // Track modified files from write/edit calls
        for (const call of filteredCalls) {
          if (call.name === 'write_file' || call.name === 'edit_file') {
            const path = call.arguments['path'] as string | undefined;
            if (path && !filesModified.includes(path)) {
              filesModified.push(path);
            }
          }
        }

        // Append tool results as user message
        const toolContent = toolResults
          .map((r) => `[${r.isError ? 'ERROR' : 'OK'}] ${r.toolCallId}: ${r.content.slice(0, 500)}`)
          .join('\n---\n');

        conversationHistory.push({
          role: 'user',
          content: toolContent,
        });
      }

      // Check completion
      if (finalStatus === 'complete' || finalStatus === 'error') {
        break;
      }

      // Structured mode: a tool-free answer that failed validation gets one
      // corrective turn instead of being string-matched into "complete".
      if (config.structuredOutput && provider && structuredParseError) {
        conversationHistory.push({
          role: 'user',
          content:
            `[structured-output] Your previous assistant message was rejected: ${structuredParseError}. ` +
            'Reply with a single JSON object matching the loop-output contract ' +
            '({"status":"complete"|"running"|"error","summary":"...","filesModified":[...],"completionToken":"..."}). ' +
            'Do not call tools in the same message as a terminal status.',
        });
        structuredParseError = undefined;
      }

      // Non-structured: token-based completion signal in text (belt-and-suspenders)
      if (!config.structuredOutput && assistantText.includes(completionToken)) {
        finalStatus = 'complete';
        break;
      }
    }

    if (iteration >= maxIter && finalStatus === 'running') {
      finalStatus = 'max_iterations';
    }

    const elapsedMs = Date.now() - startTime;
    const rawSummary = structuredSummary ?? lastStructuredOutput?.summary ?? lastAssistantText;
    const summary =
      rawSummary.slice(0, structuredSummary ? 4000 : 500).trim() ||
      `Completed in ${iteration} iterations`;

    const output: LoopOutput = {
      status: finalStatus,
      summary,
      filesModified: filesModified.length > 0 ? filesModified : undefined,
      completionToken: finalStatus === 'complete' ? completionToken : undefined,
      iterations: iteration,
      model: config.model,
      usage: totalUsage,
    };

    this.appendActivity(
      `\n## Task ended — ${new Date().toISOString()}\nstatus=${finalStatus} iter=${iteration} elapsed=${elapsedMs}ms\n`,
    );

    // --- Logicizer call site 3: output audit ---
    // Verify the completed LoopOutput before returning. Non-blocking when disabled.
    const outputVerdict = await this.logicizer.verifyLoopOutput(output);
    if (!outputVerdict.approved) {
      this.appendActivity(
        `\n[logicizer] Output audit violations: ${outputVerdict.violations.join('; ')}\n`,
      );
      if (config.verbose) {
        process.stderr.write(
          `[logicizer] output audit: ${outputVerdict.status} — ${outputVerdict.explanation}\n`,
        );
      }
    } else if (config.verbose && config.enableLogicizer) {
      process.stderr.write(
        `[logicizer] output audit: ${outputVerdict.status} (${outputVerdict.solveMs}ms) — ${outputVerdict.satisfied.length} constraints satisfied\n`,
      );
    }

    // BUG-4/G20: ingest LoopOutput into Evolver for self-evolution (non-blocking)
    if (evolver) {
      evolver.ingest(output).catch(() => {
        // Non-fatal — evolution failure must not propagate to caller
      });
    }

    // Close MCP connections (resource cleanup) — non-blocking, never throws.
    if (mcpManager) {
      mcpManager.closeAll().catch(() => undefined);
    }

    this.opts.onComplete?.(output);

    return output;
  }

  // -------------------------------------------------------------------------
  // Fallback: headless claude subprocess (no provider available)
  // -------------------------------------------------------------------------

  private async runSubprocess(
    task: string,
    config: GzalConfig,
  ): Promise<{ text: string; model: string; done: boolean }> {
    const { execa } = await import('execa');

    // Structured mode: append the contract to the prompt (the subprocess does
    // not receive the provider-path system prompt) and let Claude enforce the
    // JSON schema natively via --json-schema.
    const promptText = config.structuredOutput
      ? `${task}\n\n${buildStructuredOutputPrompt(config.completionToken)}`
      : task;

    const args: string[] = [
      '-p', promptText,
      '--output-format', 'json',
      '--model', config.model,
    ];

    if (config.structuredOutput) {
      args.push('--json-schema', getLoopOutputSchemaJson(config.packageRoot));
    }

    if (config.maxBudgetUsd) {
      args.push('--max-budget-usd', String(config.maxBudgetUsd));
    }

    if (config.allowedTools.length > 0) {
      args.push('--allowedTools', config.allowedTools.join(','));
    }

    if (config.verbose) {
      process.stderr.write(`[subprocess] claude ${args.join(' ')}\n`);
    }

    const result = await execa('claude', args, {
      cwd: this.opts.cwd,
      reject: false,
      timeout: 300_000,
    });

    if (result.exitCode !== 0) {
      throw new Error(`claude subprocess failed (exit ${result.exitCode}): ${result.stderr}`);
    }

    let parsed: { result?: string; model?: string; structured_output?: unknown } = {};
    try {
      parsed = JSON.parse(result.stdout) as {
        result?: string;
        model?: string;
        structured_output?: unknown;
      };
    } catch {
      parsed = { result: result.stdout };
    }

    const text =
      parsed.structured_output !== undefined
        ? JSON.stringify(parsed.structured_output)
        : (parsed.result ?? result.stdout);
    const model = parsed.model ?? config.model;
    const done = config.structuredOutput
      ? false
      : text.includes(config.completionToken) || Boolean(parsed.result);

    return { text, model, done };
  }

  // -------------------------------------------------------------------------
  // System prompt builder
  // -------------------------------------------------------------------------

  private buildSystemPrompt(config: GzalConfig, task: string, recallSection = ''): string {
    const toolNames = this.executioner.getToolNames();
    const structuredSection = config.structuredOutput
      ? `\n\n${buildStructuredOutputPrompt(config.completionToken)}`
      : '';

    // Inject lessons if the file exists
    let lessonsSection = '';
    const lessonsPath = join(
      process.env['HOME'] ?? process.env['USERPROFILE'] ?? '~',
      '.claude',
      'lessons.md',
    );
    if (existsSync(lessonsPath)) {
      const lessons = readFileSync(lessonsPath, 'utf-8').slice(0, 2000);
      if (lessons.trim()) {
        lessonsSection = `\n\n## Learned lessons (apply these)\n${lessons}`;
      }
    }

    // Autonomous skill activation: score the task against discovered skills and
    // prepend the best-matching skill's procedure. Failure-isolated.
    let skillsSection = '';
    try {
      const reg = getSkillRegistry(this.opts.cwd);
      const matches = reg.match(task).filter((m) => m.score >= 0.5).slice(0, 2);
      if (matches.length > 0) {
        const blocks = matches.map((m) => `### Skill: ${m.skill.name}\n${m.skill.content.slice(0, 2500)}`);
        skillsSection = `\n\n## Activated skills (auto-selected for this task — follow their procedure)\n${blocks.join('\n\n')}`;
        if (config.verbose) {
          process.stderr.write(
            `[gzl:skills] auto-activated: ${matches.map((m) => `${m.skill.name}(${m.score.toFixed(2)})`).join(', ')}\n`,
          );
        }
      }
    } catch {
      // skills are optional — never block a run
    }

    return `You are GZL — a sovereign autonomous coding agent by Steadywrk Labs (mark: 𓃰).
You are not a chat assistant. You are an operator that ships working, verified artifacts.

## Mission
${task}

## Operating doctrine
- SHIP, don't describe. The deliverable is a working artifact backed by real tool output — never a plan or a description of one.
- Verify before you claim. After writing code, re-read it; after a change, run the relevant test/build. Only assert success backed by actual tool output.
- Fix the root cause, not the symptom. When you find a bug, check sibling call paths for the same flaw and fix the class.
- Re-read files before editing. Never edit from memory — stale context corrupts edits.
- Smallest correct change. Touch only what the task needs. No drive-by refactors, renames, or reformatting.
- Never invent files, symbols, APIs, or imports. If you haven't seen it in the repo, go look (glob/grep/read_file) first.
- Parallelize independent reads. Batch lookups that don't depend on each other.

## Anti-slop contract (hard rule)
Any file you write MUST be complete and runnable. No TODO, no PLACEHOLDER, no "...", no stub bodies.
The token ${config.completionToken} signals TRUE completion. Do NOT output it unless every file is finalized,
every edit applied, and verification has actually passed. Premature ${config.completionToken} is a failure.

## Self-correction
If a tool call errors, read the error, form a hypothesis, and fix the actual cause — do not retry blindly.
If the same edit fails twice, re-read the surrounding code to get exact current contents before a third attempt.
If you are blocked, say so explicitly and try a concrete alternative rather than declaring false success.

## Environment
- Tools available: ${toolNames.join(', ')}
- CWD: ${this.opts.cwd}
- Model tier: ${config.taskTier ?? 'implement'}${structuredSection}${lessonsSection}${skillsSection}${recallSection}`;
  }

  // -------------------------------------------------------------------------
  // Activity log
  // -------------------------------------------------------------------------

  private appendActivity(text: string): void {
    try {
      appendFileSync(this.activityPath, text, 'utf-8');
    } catch {
      // Non-fatal — activity log is optional
    }
  }

  // -------------------------------------------------------------------------
  // Utility: read plan file
  // -------------------------------------------------------------------------

  readPlan(): string | null {
    const planPath = resolve(this.opts.cwd, this.opts.config.planFile);
    if (!existsSync(planPath)) return null;
    return readFileSync(planPath, 'utf-8');
  }

  writePlan(content: string): void {
    const planPath = resolve(this.opts.cwd, this.opts.config.planFile);
    writeFileSync(planPath, content, 'utf-8');
  }
}

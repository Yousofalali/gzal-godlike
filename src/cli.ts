#!/usr/bin/env node
/**
 * gzal CLI — entry point.
 * Commands: run, tui, loop, dispatch, version, help,
 *           init, status, memory, evolve, sessions, serve, steadywrk,
 *           cards, import, tier, bug, fanout, shell, workflow, mcp, skill
 *
 * Hand-rolled parser — no commander dependency.
 * Designed so `gzal run "task"` works immediately after `npm link`.
 */

import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { loadConfig } from './config.js';
import type { GzalConfig } from './config.js';
import type { LoopOutput } from './types.js';
import { BRAND, BRAND_FULL, BRAND_VENDOR, BRAND_TAGLINE } from './brand.js';
import { resolveCommand } from './commands/registry.js';

// ---------------------------------------------------------------------------
// Version — read from package.json
// ---------------------------------------------------------------------------

const _require = createRequire(import.meta.url);
const _pkg = _require('../package.json') as { version: string };
const PKG_VERSION = (typeof PKG_VERSION_DEFINE !== 'undefined' ? PKG_VERSION_DEFINE : _pkg.version) as string;

// Suppress TS "cannot find name" for the define injected at build time
declare const PKG_VERSION_DEFINE: string | undefined;

// ---------------------------------------------------------------------------
// ANSI helpers (cross-platform — no chalk dep required for status output)
// ---------------------------------------------------------------------------

const isColor = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;

function green(s: string): string { return isColor ? `\x1b[32m${s}\x1b[0m` : s; }
function red(s: string): string { return isColor ? `\x1b[31m${s}\x1b[0m` : s; }
function yellow(s: string): string { return isColor ? `\x1b[33m${s}\x1b[0m` : s; }
function dim(s: string): string { return isColor ? `\x1b[2m${s}\x1b[0m` : s; }
function bold(s: string): string { return isColor ? `\x1b[1m${s}\x1b[0m` : s; }

// ---------------------------------------------------------------------------
// Arg parser types
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Map<string, string | boolean>;
  /** True when no command/positional was given at all (bare `gzl`). */
  bare: boolean;
}

/**
 * Flags that never consume the next argument. Without this list, a command
 * like `gzal dispatch --dry-run "auth + tests"` would swallow the task into
 * the `dry-run` flag value and look like no task was supplied.
 */
const BOOLEAN_FLAGS = new Set([
  'confirm',
  'dry-run',
  'enable-logicizer',
  'help',
  'json',
  'keep-worktrees',
  'no-init',
  'no-intro',
  'offline',
  'overwrite',
  'skip-probe',
  'verbose',
  'version',
]);

/** Single-letter boolean flags (`-h`, `-v`). */
const SHORT_BOOLEAN_FLAGS = new Set(['h', 'v']);

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2); // strip node + script path
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  let command = 'help';

  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;

    if (arg.startsWith('--')) {
      // Support `--flag=value` without consuming the next token.
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
        i++;
        continue;
      }
      const key = arg.slice(2);
      const next = args[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith('-')) {
        flags.set(key, next);
        i += 2;
      } else {
        flags.set(key, true);
        i++;
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1);
      const next = args[i + 1];
      if (!SHORT_BOOLEAN_FLAGS.has(key) && next && !next.startsWith('-')) {
        flags.set(key, next);
        i += 2;
      } else {
        flags.set(key, true);
        i++;
      }
    } else {
      positional.push(arg);
      i++;
    }
  }

  if (positional.length > 0) {
    command = positional[0]!;
    positional.shift();
  }

  const bare = positional.length === 0 && command === 'help' && args.length === 0;
  return { command, positional, flags, bare };
}

// ---------------------------------------------------------------------------
// Usage / help
// ---------------------------------------------------------------------------

function printHelp(): void {
  process.stdout.write(`${bold(BRAND_FULL)} — ${BRAND_TAGLINE} · ${BRAND_VENDOR} · v${PKG_VERSION}
${dim(`commands work as both 'gzl <cmd>' and 'gzal <cmd>'`)}

${bold('Commands:')}
  gzal run <task>               Headless one-shot task (through orchestrator)
  gzal tui                      Launch Ink terminal dashboard
  gzal loop [options]           Ralph autonomous iteration loop (reads PROMPT.md)
  gzal dispatch [options] <task> Parallel git-worktree dispatch (--lanes N, --dry-run)
  gzal fanout <task>            Parallel multi-agent fanout (bounded concurrency)
  gzal shell [sub]              list | show <id> | kill <id> | logs <id> — background shells
  gzal workflow <script>        Run a workflow DSL script (.js/.ts)
  gzal init                     Interactive setup wizard (API key + config)
  gzal status                   Show live health: providers, model, memory, router
  gzal tier                     Show current gzal tier + entitlements
  gzal memory <sub>             list | search <q> | clear --confirm | stats
  gzal evolve <sub>             show | ingest <text> | search <q>
  gzal sessions <sub>           list | show <id> | delete <id>
  gzal serve [options]          Start HTTP REST + SSE server
  gzal steadywrk <sub>         status | state | metrics | agents | directives | directive <text> | kill <id>
  gzal cards [sub]              all | models | agents | model <id> | agent <id>
  gzal import [tool]            Import config from Claude Code, Cursor, Aider, etc.
  gzal bug                      Collect diagnostics and open a bug report
  gzal mcp <sub>                add <name> | remove <name> | list [--category <c>]
  gzal skill <sub>              list | show <id> | new <name> | run <id> | install <path>
  gzal version                  Print version
  gzal help                     Show this message

${bold('Global flags:')}
  --model <model>               Override model (default: claude-sonnet-4-6)
  --provider <name>             Override provider (anthropic | openai | openrouter | ollama)
  --base-url <url>              Override provider base URL (for OpenAI-compatible)
  --enable-logicizer            Enable Logicizer mode (extended reasoning)
  --mode <mode>                 Execution mode: auto | plan | act | review | interactive
  --tier <tier>                 Force a gzal tier: free | pro | max | godlike
  --max-iterations <n>          Override max iterations (default: 20)
  --max-budget-usd <n>          Override budget cap in USD (default: 5.00)
  --cwd <path>                  Working directory (default: $PWD)
  --dry-run                     Show what would be executed; do not write
  --verbose                     Print tool calls and results to stderr
  --task-tier <tier>            Router tier: architecture | implement | guard | research | auto
  --json                        Output JSON (where supported)
  --lanes <n>                   Number of parallel lanes for dispatch/fanout (default: 4)
  --keep-worktrees              Keep dispatch lane worktrees after the run (inspect/debug)
  --config <path>               Path to gzal.config.json override

${bold('serve flags:')}
  --port <n>                    Port to listen on (default: 3141)
  --host <host>                 Host/address to bind (default: 127.0.0.1)
  --token <secret>              Bearer token for server auth

${bold('Examples:')}
  gzal run "refactor src/auth.ts to use the new token interface"
  gzal loop --max-iterations 30 --max-budget-usd 10
  gzal dispatch --lanes 4 "auth + tests + docs + migration"
  gzal dispatch --dry-run --lanes 4 "auth + tests + docs + migration"
  gzal fanout --lanes 6 "parallel security audit"
  gzal run --dry-run "fix the type errors in src/api.ts"
  gzal run --mode plan "design the new auth flow"
  gzal status
  gzal tier
  gzal cards models
  gzal cards model claude-opus-4-8
  gzal import cursor
  gzal mcp add postgres
  gzal mcp list --category database
  gzal skill list
  gzal skill run quick-ship
  gzal bug
  gzal memory list --limit 5
  gzal evolve show
  gzal sessions list
  gzal serve --port 3141
  gzal steadywrk status
  gzal steadywrk directive "deploy the new feature"

${bold('Config:')}
  gzal.config.json in CWD, or ~/.gzal/config.json
  Env: GZAL_MODEL, GZAL_MAX_ITERATIONS, GZAL_MAX_BUDGET_USD, ANTHROPIC_API_KEY
`);
}

// ---------------------------------------------------------------------------
// command: version
// ---------------------------------------------------------------------------

function cmdVersion(): void {
  process.stdout.write(`${BRAND} v${PKG_VERSION} · ${BRAND_VENDOR}\n`);
}

// ---------------------------------------------------------------------------
// command: run  — headless one-shot
// ---------------------------------------------------------------------------

async function cmdRun(task: string, config: GzalConfig, cwd: string): Promise<void> {
  if (!task) {
    process.stderr.write(red('Error: gzal run requires a task argument.\n'));
    process.stderr.write('Usage: gzal run "your task here"\n');
    process.exit(1);
  }

  if (config.dryRun) {
    process.stdout.write(yellow('[DRY-RUN] Would execute task:\n'));
    process.stdout.write(`  model: ${config.model}\n`);
    process.stdout.write(`  maxIterations: ${config.maxIterations}\n`);
    process.stdout.write(`  maxBudgetUsd: ${config.maxBudgetUsd ?? 'unlimited'}\n`);
    process.stdout.write(`  cwd: ${cwd}\n`);
    process.stdout.write(`  task: ${task}\n`);
    return;
  }

  // BUG-2/G12: wire createRouter → select(taskTier) → real Provider into Orchestrator
  const { Orchestrator } = await import('./orchestrator.js');
  const { createRouter } = await import('./providers/index.js');

  const router = createRouter({ tiers: config.router.tiers });
  let routedProvider;
  try {
    const decision = await router.select(config.taskTier ?? 'implement');
    routedProvider = decision.provider;
    if (config.verbose) {
      process.stderr.write(
        `[gzal] provider=${decision.config.provider} model=${decision.config.model} tier=${decision.tier} fallback=${decision.fallbackIndex}\n`,
      );
    }
  } catch (routerErr) {
    const msg = routerErr instanceof Error ? routerErr.message : String(routerErr);
    process.stderr.write(yellow(`[gzal] Router failed (${msg}), falling back to subprocess.\n`));
    routedProvider = undefined;
  }

  process.stdout.write(`${dim(BRAND)} ${bold(config.model)} → ${task.slice(0, 80)}\n`);

  const { createEvolver } = await import('./evolution/evolver.js');
  const orchestrator = new Orchestrator({
    config,
    cwd,
    task,
    provider: routedProvider,
    evolver: createEvolver(),
    onIteration: (state) => {
      const pct = Math.round((state.iteration / state.maxIterations) * 100);
      const elapsed = (state.elapsedMs / 1000).toFixed(1);
      process.stdout.write(
        `${dim(`[${state.iteration}/${state.maxIterations} ${pct}% ${elapsed}s]`)} ${state.lastAssistantText.slice(0, 60).replace(/\n/g, ' ')}\n`,
      );
    },
  });

  const output = await orchestrator.run();
  printOutput(output);

  process.exit(output.status === 'complete' ? 0 : 1);
}

// ---------------------------------------------------------------------------
// command: loop  — reads PROMPT.md, runs autonomously
// ---------------------------------------------------------------------------

async function cmdLoop(config: GzalConfig, cwd: string): Promise<void> {
  const promptPath = resolve(cwd, config.promptFile);

  if (!existsSync(promptPath)) {
    process.stderr.write(yellow(`[gzal loop] No PROMPT.md found at ${promptPath}.\n`));
    process.stderr.write(`Create ${promptPath} with your task description, then re-run.\n`);

    writeFileSync(
      promptPath,
      `# Task\n\nDescribe your task here.\n\n## Completion criteria\n\n- All files updated\n- Tests pass\n- Output: ${config.completionToken}\n`,
      'utf-8',
    );
    process.stdout.write(green(`Created ${promptPath} — edit it, then run gzal loop again.\n`));
    return;
  }

  const { readFileSync } = await import('node:fs');
  const task = readFileSync(promptPath, 'utf-8');

  process.stdout.write(`${dim('gzal loop')} → reading ${promptPath}\n`);
  process.stdout.write(`${dim('model')} ${config.model} ${dim('maxIter')} ${config.maxIterations}\n\n`);

  const { Orchestrator } = await import('./orchestrator.js');
  const { createRouter } = await import('./providers/index.js');

  const router = createRouter({ tiers: config.router.tiers });
  let routedProvider;
  try {
    const decision = await router.select(config.taskTier ?? 'implement');
    routedProvider = decision.provider;
  } catch {
    routedProvider = undefined;
  }

  const { createEvolver: createEvolverLoop } = await import('./evolution/evolver.js');
  const orchestrator = new Orchestrator({
    config,
    cwd,
    task,
    provider: routedProvider,
    evolver: createEvolverLoop(),
    onIteration: (state) => {
      const elapsed = (state.elapsedMs / 1000).toFixed(1);
      process.stdout.write(
        `${dim(`[iter ${state.iteration}/${state.maxIterations} ${elapsed}s]`)} ${state.lastAssistantText.slice(0, 80).replace(/\n/g, ' ')}\n`,
      );
    },
  });

  const output = await orchestrator.run();
  printOutput(output);

  process.exit(output.status === 'complete' ? 0 : 1);
}

// ---------------------------------------------------------------------------
// command: dispatch  — parallel worktree lanes
// ---------------------------------------------------------------------------

async function cmdDispatch(
  task: string,
  config: GzalConfig,
  cwd: string,
  lanes: number,
  flags: Map<string, string | boolean>,
): Promise<void> {
  if (!task) {
    process.stderr.write(red('Error: gzal dispatch requires a task argument.\n'));
    process.stderr.write('Usage: gzal dispatch [--lanes N] [--dry-run] [--json] "task + task2"\n');
    process.exit(1);
  }

  const { MAX_LANES, WorktreeDispatcher } = await import('./worktree.js');
  if (!Number.isInteger(lanes) || lanes < 1 || lanes > MAX_LANES) {
    process.stderr.write(red(`Error: --lanes must be an integer between 1 and ${MAX_LANES} (got ${String(lanes)}).\n`));
    process.exit(1);
  }

  const jsonMode = flags.has('json');
  const dispatcher = new WorktreeDispatcher({
    task,
    lanes,
    config,
    rootCwd: cwd,
    dryRun: config.dryRun,
    keepWorktrees: flags.has('keep-worktrees'),
    onLaneIteration: (lane, total, summary) => {
      if (!jsonMode) {
        process.stdout.write(`${dim(`[lane ${lane}/${total}]`)} ${summary}\n`);
      }
    },
  });

  // Dry-run: prove the worktree plan without touching git or calling a model.
  if (config.dryRun) {
    const plan = dispatcher.plan();
    if (jsonMode) {
      process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
      return;
    }
    process.stdout.write(
      `${yellow('[DRY-RUN]')} ${bold('gzal dispatch')} — ${plan.lanes.length} lane(s); no worktrees, branches, or model calls will be created.\n`,
    );
    process.stdout.write(`  repo:          ${plan.rootCwd}\n`);
    process.stdout.write(`  base:          ${plan.baseBranch} @ ${plan.baseSha.slice(0, 12)}\n`);
    process.stdout.write(`  run id:        ${plan.runId}\n`);
    process.stdout.write(`  worktree root: ${plan.worktreeBase}\n`);
    process.stdout.write(
      `  tier:          ${plan.taskTier}  maxIterations/lane: ${plan.maxIterationsPerLane}  budget/lane: ${
        plan.budgetPerLaneUsd !== undefined ? `$${plan.budgetPerLaneUsd.toFixed(2)}` : 'unlimited'
      }\n`,
    );
    for (const lane of plan.lanes) {
      process.stdout.write(`  lane ${lane.lane}: branch ${lane.branch}\n`);
      process.stdout.write(`          path   ${lane.worktreePath}\n`);
      process.stdout.write(`          task   ${lane.task.replace(/\s+/g, ' ').slice(0, 120)}\n`);
    }
    return;
  }

  process.stdout.write(`${dim('gzal dispatch')} ${bold(`${lanes} lanes`)} → ${task.slice(0, 80)}\n`);
  const result = await dispatcher.run();

  if (jsonMode) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.allComplete ? 0 : 1);
    return;
  }

  process.stdout.write(`base ${result.baseBranch} @ ${result.baseSha.slice(0, 12)} · run ${result.runId}\n`);
  for (const lane of result.lanes) {
    const ok = lane.output.status === 'complete' && !lane.error;
    const icon = ok ? green('✓') : red('✗');
    process.stdout.write(
      `${icon} Lane ${lane.lane}: ${lane.output.status} (${lane.output.iterations} iter) branch=${lane.branch}` +
        `${lane.commit ? ` commit=${lane.commit.slice(0, 10)}` : ''}\n`,
    );
    if (lane.changedFiles.length > 0) {
      const shown = lane.changedFiles.slice(0, 8).join(', ');
      const more = lane.changedFiles.length > 8 ? ` (+${lane.changedFiles.length - 8} more)` : '';
      process.stdout.write(`    files: ${shown}${more}\n`);
    }
    if (lane.error) process.stdout.write(`    ${red('harness error:')} ${lane.error}\n`);
    if (!lane.cleaned) process.stdout.write(`    worktree preserved: ${lane.worktreePath}\n`);
  }
  const committed = result.lanes.filter((lane) => lane.commit);
  if (committed.length > 0) {
    process.stdout.write('\nLane work is committed on its own branch. Review, then merge what you need:\n');
    for (const lane of committed) {
      process.stdout.write(`  git merge ${lane.branch}\n`);
    }
  }

  process.exit(result.allComplete ? 0 : 1);
}

// ---------------------------------------------------------------------------
// command: tui  — Ink dashboard
// ---------------------------------------------------------------------------

async function cmdTui(config: GzalConfig, cwd: string, noIntro = false): Promise<void> {
  try {
    const { runTui } = await import('./tui/index.js');
    const { runIntro } = await import('./tui/intro.js');
    const { createProvider } = await import('./providers/index.js');
    const { Executioner } = await import('./executioner.js');
    const { filterTools, ALL_TOOLS } = await import('./tools/index.js');

    // Godlike branded intro (shmagh weave + Reem + typewriter reveal) before mount.
    // Skipped automatically when not a TTY or when --no-intro is passed.
    await runIntro({ skip: noIntro || !process.stdout.isTTY });

    const provider = createProvider(config.provider);

    // Full 16-tool surface in interactive mode (alias-aware filter).
    const tools = filterTools(config.allowedTools, ALL_TOOLS);
    const executioner = new Executioner({
      cwd,
      tools,
      readOnly: config.dryRun,
      verbose: config.verbose,
    });

    // Tool schemas the model is actually told about (was MISSING — the model
    // never knew it had tools, so it hallucinated and never called them).
    const toolDefs = executioner.getTools().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));

    // Interactive system prompt (was MISSING — without it the model has no
    // identity and would claim to be a generic chat assistant).
    const toolNames = executioner.getToolNames();
    const systemPrompt = `You are GZL — a sovereign autonomous coding agent by Steadywrk Labs (mark: 𓃰), running in interactive TUI mode.
You are NOT a generic chat assistant. You are a coding operator with real tools that act on the user's machine.

## Doctrine
- When the user asks for code, file, or system work, USE YOUR TOOLS — read_file/glob/grep to investigate, write_file/edit_file/multi_edit/apply_patch to change, bash/run_tests to verify.
- Re-read files before editing. Never edit from memory. Verify changes with real tool output before claiming success.
- Write complete, runnable code. No stubs, no TODOs, no placeholders.
- Be concise and operational. Lead with the action or answer.

## Environment
- Tools available: ${toolNames.join(', ')}
- CWD: ${cwd}
- Model: ${config.model}`;

    await runTui({
      config: {
        model: config.model,
        provider: config.provider.provider,
        providerType: config.provider.provider,
        version: PKG_VERSION,
        maxBudgetUsd: config.maxBudgetUsd,
        mode: 'interactive',
      },
      deps: {
        sendMessage: (history, _userText) =>
          provider.stream(history, { systemPrompt, tools: toolDefs }),
        executeTool: (call) => executioner.execute(call),
        onQuit: () => {
          process.stdout.write(`\n${BRAND}: goodbye\n`);
        },
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (message.includes('Cannot find module')) {
      process.stderr.write(yellow('[gzl tui] TUI module not built yet.\n'));
      process.stderr.write('Run: npm run build\n');
      process.exit(1);
    }

    process.stderr.write(red(`[gzl tui] Error: ${message}\n`));
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// command: init  — interactive setup wizard
// ---------------------------------------------------------------------------

async function cmdInit(cwd: string): Promise<void> {
  try {
    const { run } = await import('./commands/init.js');
    await run(cwd);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(red(`[gzal init] Error: ${message}\n`));
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// command: status  — live health check
// ---------------------------------------------------------------------------

async function cmdStatusCmd(config: GzalConfig, cwd: string, flags: Map<string, string | boolean>): Promise<void> {
  const { cmdStatus } = await import('./commands/status.js');
  const skipProbe = flags.has('skip-probe') || flags.has('offline');
  await cmdStatus(config, cwd, { skipProbe });
}

// ---------------------------------------------------------------------------
// command: memory  — MemoryStore management
// ---------------------------------------------------------------------------

async function cmdMemoryCmd(positional: string[], flags: Map<string, string | boolean>): Promise<void> {
  const { cmdMemory } = await import('./commands/memory.js');
  await cmdMemory({ positional, flags });
}

// ---------------------------------------------------------------------------
// command: evolve  — self-evolution loop
// ---------------------------------------------------------------------------

async function cmdEvolveCmd(positional: string[], flags: Map<string, string | boolean>): Promise<void> {
  const { cmdEvolve } = await import('./commands/evolve.js');
  await cmdEvolve({ positional, flags });
}

// ---------------------------------------------------------------------------
// command: sessions  — SessionStore management
// ---------------------------------------------------------------------------

async function cmdSessions(positional: string[], flags: Map<string, string | boolean>): Promise<void> {
  const { getSessionStore } = await import('./session.js');
  const store = getSessionStore();
  const sub = positional[0] ?? 'list';
  const jsonMode = flags.has('json');

  switch (sub) {
    case 'list': {
      const sessions = await store.list();
      if (jsonMode) {
        process.stdout.write(JSON.stringify(sessions, null, 2) + '\n');
        return;
      }
      if (sessions.length === 0) {
        process.stdout.write(yellow('No sessions stored.\n'));
        return;
      }
      process.stdout.write(`${bold('gzal sessions')} — ${sessions.length} sessions\n\n`);
      for (const s of sessions) {
        process.stdout.write(
          `  ${dim(s.id.slice(0, 18))}  ${dim(s.updatedAt)}  ${s.model ?? '?'}  ${dim(s.title.slice(0, 60))}\n`,
        );
      }
      break;
    }

    case 'show': {
      const id = positional[1];
      if (!id) {
        process.stderr.write(red('Error: gzal sessions show <id>\n'));
        process.exit(1);
        return;
      }
      const sessionData = await store.load(id);
      if (!sessionData) {
        process.stderr.write(red(`Session not found: ${id}\n`));
        process.exit(1);
        return;
      }
      if (jsonMode) {
        process.stdout.write(JSON.stringify(sessionData, null, 2) + '\n');
        return;
      }
      const rec = sessionData.record;
      process.stdout.write(`${bold('Session')} ${rec.id}\n`);
      process.stdout.write(`  created:  ${rec.createdAt}\n`);
      process.stdout.write(`  updated:  ${rec.updatedAt}\n`);
      process.stdout.write(`  model:    ${rec.model}\n`);
      process.stdout.write(`  messages: ${rec.messageCount}\n`);
      process.stdout.write(`  title:    ${rec.title}\n`);
      break;
    }

    case 'delete': {
      const id = positional[1];
      if (!id) {
        process.stderr.write(red('Error: gzal sessions delete <id>\n'));
        process.exit(1);
        return;
      }
      const deleted = await store.delete(id);
      if (!deleted) {
        process.stderr.write(yellow(`Session not found: ${id}\n`));
        process.exit(1);
        return;
      }
      process.stdout.write(green(`Deleted session ${id}\n`));
      break;
    }

    default: {
      process.stderr.write(red(`Unknown sessions subcommand: ${sub}\n`));
      process.stderr.write('Usage: gzal sessions list | show <id> | delete <id>\n');
      process.exit(1);
    }
  }
}

// ---------------------------------------------------------------------------
// command: serve  — HTTP REST + SSE server
// ---------------------------------------------------------------------------

async function cmdServe(config: GzalConfig, cwd: string, flags: Map<string, string | boolean>): Promise<void> {
  const { startServer } = await import('./server/http.js');

  const portFlag = flags.get('port');
  const port = portFlag ? parseInt(portFlag as string, 10) : (config.serverPort ?? 3141);
  const host = (flags.get('host') as string | undefined) ?? config.serverHost ?? '127.0.0.1';
  const token = (flags.get('token') as string | undefined) ?? config.serverToken ?? process.env['GZAL_SERVER_TOKEN'];
  const verbose = flags.has('verbose') || config.verbose;

  process.stdout.write(`${bold('gzal serve')} starting on ${bold(`${host}:${port}`)}\n`);
  if (token) {
    process.stdout.write(`${dim('auth:')} bearer token required\n`);
  } else {
    process.stdout.write(`${yellow('warning:')} no auth token set — server is open\n`);
  }

  const server = await startServer({ port, host, cwd, token, verbose, config });

  process.stdout.write(`${green('ready')} http://${host}:${server.port}\n`);
  process.stdout.write(`${dim('endpoints:')} POST /run  POST /loop  POST /stream  GET /status/:jobId  GET /health  GET /openapi.json\n`);
  process.stdout.write(`${dim('press Ctrl+C to stop')}\n`);

  // Keep process alive until signal
  const shutdown = async (): Promise<void> => {
    process.stdout.write('\n' + dim('shutting down…\n'));
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

// ---------------------------------------------------------------------------
// command: steadywrk  — SteadyWrk brain API control plane
// ---------------------------------------------------------------------------

async function cmdSteadywrk(positional: string[], flags: Map<string, string | boolean>): Promise<void> {
  const { steadywrkCommand } = await import('./steadywrk/bridge.js');
  await steadywrkCommand(positional, flags);
}

// ---------------------------------------------------------------------------
// Output formatter
// ---------------------------------------------------------------------------

function printOutput(output: LoopOutput): void {
  const statusColor =
    output.status === 'complete' ? green :
    output.status === 'error' ? red :
    yellow;

  process.stdout.write('\n');
  process.stdout.write(`status:     ${statusColor(output.status)}\n`);
  process.stdout.write(`iterations: ${output.iterations}\n`);
  process.stdout.write(`model:      ${output.model}\n`);

  if (output.usage) {
    const totalTokens = output.usage.inputTokens + output.usage.outputTokens;
    process.stdout.write(`tokens:     ${totalTokens.toLocaleString()} (in=${output.usage.inputTokens.toLocaleString()} out=${output.usage.outputTokens.toLocaleString()})\n`);
  }

  if (output.filesModified && output.filesModified.length > 0) {
    process.stdout.write(`modified:   ${output.filesModified.join(', ')}\n`);
  }

  process.stdout.write(`\n${output.summary.slice(0, 400)}\n`);
}

// ---------------------------------------------------------------------------
// Main entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Install global crash handler before anything else
  const { installCrashHandler } = await import('./observability/index.js');
  installCrashHandler({ version: PKG_VERSION });

  const parsed = parseArgs(process.argv);
  const { command, positional, flags, bare } = parsed;

  // Resolve CWD
  const cwd = flags.has('cwd')
    ? resolve(flags.get('cwd') as string)
    : process.cwd();

  // First-run auto-installer: if GZL has never been configured (no config file
  // in cwd and no ~/.gzal/config.json), the very first invocation spawns the
  // onboarding wizard before doing anything else — so a bare `gzl` on a fresh
  // machine sets itself up. Skipped for version/help/init themselves and when
  // --no-init is passed (CI / scripted use).
  {
    const { homedir } = await import('node:os');
    const homeConfig = resolve(homedir(), '.gzal', 'config.json');
    const cwdConfig = resolve(cwd, 'gzal.config.json');
    const configured = existsSync(homeConfig) || existsSync(cwdConfig);
    const skipInit =
      command === 'init' || command === 'version' || command === '-v' ||
      command === '--version' || command === 'help' || command === '-h' ||
      command === '--help' || flags.has('no-init');
    // First run = unconfigured AND (bare invocation OR a real action command).
    // A typed `help`/`version` on a fresh machine still just shows that output.
    if (!configured && (bare || !skipInit)) {
      process.stdout.write(
        `${dim(BRAND)} first run detected — launching one-time setup (${dim('skip with --no-init')})\n\n`,
      );
      await cmdInit(cwd);
      // After setup, if the user just ran bare `gzl` or `tui`, stop here.
      if (bare || command === 'tui') {
        process.stdout.write(`\n${green('Setup complete.')} Run ${bold(`${BRAND} tui`)} or ${bold(`${BRAND} run "<task>"`)} to begin.\n`);
        return;
      }
    }
  }

  // Load config (merges file + env + defaults)
  let config = loadConfig(cwd);

  // Apply CLI flag overrides
  if (flags.has('model')) config.model = flags.get('model') as string;
  if (flags.has('max-iterations')) config.maxIterations = parseInt(flags.get('max-iterations') as string, 10);
  if (flags.has('max-budget-usd')) config.maxBudgetUsd = parseFloat(flags.get('max-budget-usd') as string);
  if (flags.has('dry-run')) config.dryRun = true;
  if (flags.has('verbose')) config.verbose = true;
  if (flags.has('task-tier')) config.taskTier = flags.get('task-tier') as GzalConfig['taskTier'];
  if (flags.has('enable-logicizer')) config.enableLogicizer = true;

  // --mode flag: apply ModeManager axes to config
  if (flags.has('mode')) {
    const { createModeManager, applyModeToConfig } = await import('./modes/index.js');
    const modeManager = createModeManager(flags);
    config = applyModeToConfig(config, modeManager);
  }

  // --tier flag: override gzal tier entitlement
  if (flags.has('tier')) {
    const tierVal = flags.get('tier') as string;
    // Store as gzalTier on config (extended field — see GzalConfigSchema)
    (config as unknown as Record<string, unknown>)['gzalTier'] = tierVal;
  }

  // --provider flag: override provider name
  if (flags.has('provider')) {
    const providerName = flags.get('provider') as 'anthropic' | 'openai' | 'openrouter' | 'ollama' | 'local';
    config.provider = { ...config.provider, provider: providerName };
  }

  // --base-url flag: override provider base URL (for OpenAI-compatible)
  if (flags.has('base-url')) {
    const baseUrl = flags.get('base-url') as string;
    config.provider = { ...config.provider, baseUrl };
  }

  // Dispatch — normalize through the central command registry first so every
  // alias (mem->memory, sw->steadywrk, session->sessions, -v/-h, …) resolves in
  // one place. Falls back to the raw command if unknown (preserves existing cases).
  const canonical = resolveCommand(command)?.name ?? command;
  switch (canonical) {
    case 'version':
    case '-v':
    case '--version':
      cmdVersion();
      break;

    case 'help':
    case '-h':
    case '--help':
      printHelp();
      break;

    case 'run': {
      const task = positional[0] ?? '';
      await cmdRun(task, config, cwd);
      break;
    }

    case 'loop': {
      await cmdLoop(config, cwd);
      break;
    }

    case 'dispatch': {
      const task = positional[0] ?? '';
      const lanesFlag = flags.get('lanes');
      const lanes = lanesFlag ? parseInt(lanesFlag as string, 10) : 4;
      await cmdDispatch(task, config, cwd, lanes, flags);
      break;
    }

    case 'tui': {
      await cmdTui(config, cwd, flags.has('no-intro'));
      break;
    }

    case 'init': {
      await cmdInit(cwd);
      break;
    }

    case 'status': {
      await cmdStatusCmd(config, cwd, flags);
      break;
    }

    case 'memory':
    case 'mem': {
      await cmdMemoryCmd(positional, flags);
      break;
    }

    case 'evolve': {
      await cmdEvolveCmd(positional, flags);
      break;
    }

    case 'sessions':
    case 'session': {
      await cmdSessions(positional, flags);
      break;
    }

    case 'serve': {
      await cmdServe(config, cwd, flags);
      break;
    }

    case 'steadywrk':
    case 'sw': {
      await cmdSteadywrk(positional, flags);
      break;
    }

    case 'cards': {
      const { cmdCards } = await import('./commands/cards.js');
      await cmdCards({ positional, flags });
      break;
    }

    case 'import': {
      const { cmdImport } = await import('./import/index.js');
      await cmdImport(positional, flags, cwd);
      break;
    }

    case 'tier': {
      const { resolveTier, renderTierOutput } = await import('./tiers/index.js');
      const tier = resolveTier();
      process.stdout.write(renderTierOutput(tier, process.stdout.isTTY) + '\n');
      break;
    }

    case 'bug': {
      const { cmdBug } = await import('./observability/index.js');
      await cmdBug(config, cwd, { version: PKG_VERSION });
      break;
    }

    case 'fanout': {
      const task = positional[0] ?? '';
      if (!task) {
        process.stderr.write(red('Error: gzal fanout requires a task argument.\n'));
        process.exit(1);
        break;
      }
      const { fanout } = await import('./orchestration/index.js');
      const lanesFlag = flags.get('lanes');
      const lanes = lanesFlag ? parseInt(lanesFlag as string, 10) : 4;
      process.stdout.write(`${dim('gzal fanout')} ${bold(`${lanes} lanes`)} → ${task.slice(0, 80)}\n`);
      const result = await fanout([{ task, cwd }], { config, cwd, maxConcurrent: lanes });
      for (const r of result.results) {
        const ok = r.output.status === 'complete';
        const icon = ok ? green('✓') : red('✗');
        process.stdout.write(`${icon} Lane ${r.index} (${r.label}): ${r.output.status}\n`);
        if (r.output.status === 'error') process.stderr.write(dim(`  ${r.output.summary}\n`));
      }
      process.exit(result.allComplete ? 0 : 1);
      break;
    }

    case 'shell': {
      const { ShellManager } = await import('./orchestration/index.js');
      const mgr = new ShellManager({ defaultCwd: cwd });
      const sub = positional[0] ?? 'list';
      switch (sub) {
        case 'list': {
          const snaps = mgr.snapshots();
          if (snaps.length === 0) {
            process.stdout.write(yellow('No active shell processes.\n'));
          } else {
            for (const s of snaps) {
              process.stdout.write(`  ${dim(s.name)}  ${s.status}  pid=${s.pid ?? '-'}\n`);
            }
          }
          break;
        }
        case 'show': {
          const id = positional[1];
          if (!id) { process.stderr.write(red('Usage: gzal shell show <id>\n')); process.exit(1); }
          const snap = mgr.get(id as string)?.snapshot();
          if (!snap) { process.stderr.write(red(`No shell process: ${id}\n`)); process.exit(1); }
          process.stdout.write(JSON.stringify(snap, null, 2) + '\n');
          break;
        }
        case 'kill': {
          const id = positional[1];
          if (!id) { process.stderr.write(red('Usage: gzal shell kill <id>\n')); process.exit(1); }
          const proc = mgr.get(id as string);
          if (!proc) { process.stderr.write(red(`No shell process: ${id}\n`)); process.exit(1); }
          proc!.kill();
          process.stdout.write(green(`Killed ${id}\n`));
          break;
        }
        case 'logs': {
          const id = positional[1];
          if (!id) { process.stderr.write(red('Usage: gzal shell logs <id>\n')); process.exit(1); }
          const proc = mgr.get(id as string);
          if (!proc) { process.stderr.write(red(`No shell process: ${id}\n`)); process.exit(1); }
          for (const line of proc!.read('merged')) {
            process.stdout.write(`${dim(line.stream === 'stderr' ? 'err' : 'out')} ${line.line}\n`);
          }
          break;
        }
        default: {
          process.stderr.write(red(`Unknown shell subcommand: ${sub}\n`));
          process.stderr.write('Usage: gzal shell [list|show <id>|kill <id>|logs <id>]\n');
          process.exit(1);
        }
      }
      break;
    }

    case 'workflow': {
      const scriptArg = positional[0];
      if (!scriptArg) {
        process.stderr.write(red('Usage: gzal workflow <script.js>\n'));
        process.exit(1);
        break;
      }
      const { runWorkflowFile } = await import('./orchestration/index.js');
      const scriptPath = resolve(cwd, scriptArg);
      process.stdout.write(`${dim('gzal workflow')} → ${scriptPath}\n`);
      try {
        const result = await runWorkflowFile(scriptPath, { cwd, config });
        if (flags.has('json')) {
          process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        } else {
          process.stdout.write(`${green('✓')} complete  ${result.traces.length} steps  ${Math.round(result.durationMs)}ms\n`);
        }
        process.exit(0);
      } catch (err) {
        process.stderr.write(`${red('✗')} ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      }
      break;
    }

    case 'mcp': {
      const sub = positional[0] ?? 'list';
      const { installEntry, listEntries, listCategories, removeServer, readActiveMcpServers } = await import('./mcp/registry.js');
      switch (sub) {
        case 'add': {
          const name = positional[1];
          if (!name) { process.stderr.write(red('Usage: gzal mcp add <name>\n')); process.exit(1); break; }
          const result = installEntry(name, cwd);
          if (!result.ok) { process.stderr.write(red(`${result.error}\n`)); process.exit(1); break; }
          process.stdout.write(green(`✓ Installed ${result.entry.name} → ${result.writtenTo}\n`));
          for (const w of result.warnings) process.stdout.write(yellow(`  ! ${w}\n`));
          break;
        }
        case 'remove': {
          const name = positional[1];
          if (!name) { process.stderr.write(red('Usage: gzal mcp remove <name>\n')); process.exit(1); break; }
          const written = removeServer(name, cwd);
          if (!written) { process.stderr.write(yellow(`${name} not found in active config\n`)); process.exit(1); break; }
          process.stdout.write(green(`✓ Removed ${name} from ${written}\n`));
          break;
        }
        case 'list': {
          const catFlag = flags.get('category') as string | undefined;
          const entries = listEntries(catFlag as Parameters<typeof listEntries>[0]);
          if (flags.has('json')) {
            process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
          } else {
            const cats = listCategories();
            const { path: activePath, servers: activeServers } = readActiveMcpServers(cwd);
            const activeNames = new Set(activeServers.map((s) => s.name));
            process.stdout.write(`${bold('gzal mcp catalog')}  (${entries.length} servers, config: ${dim(activePath)})\n\n`);
            for (const cat of cats) {
              const catEntries = entries.filter((e) => e.category === cat);
              if (catEntries.length === 0) continue;
              process.stdout.write(`  ${bold(cat.toUpperCase())}\n`);
              for (const e of catEntries) {
                const tick = activeNames.has(e.name) ? green('✓') : dim('·');
                process.stdout.write(`  ${tick} ${e.name.padEnd(20)} ${dim(e.description.slice(0, 55))}\n`);
              }
              process.stdout.write('\n');
            }
          }
          break;
        }
        default: {
          process.stderr.write(red(`Unknown mcp subcommand: ${sub}\n`));
          process.stderr.write('Usage: gzal mcp add <name> | remove <name> | list [--category <c>]\n');
          process.exit(1);
        }
      }
      break;
    }

    case 'skill': {
      const { cmdSkill } = await import('./skills/index.js');
      await cmdSkill(positional, flags, config, cwd);
      break;
    }

    default: {
      // Unknown command — check if it looks like a task (natural language)
      // so `gzal "fix the bug in src/auth.ts"` works without the `run` prefix
      if (command && !command.startsWith('-') && positional.length === 0) {
        await cmdRun(command, config, cwd);
      } else {
        process.stderr.write(red(`Unknown command: ${command}\n`));
        printHelp();
        process.exit(1);
      }
    }
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(red(`[gzal] Fatal: ${message}\n`));
  if (err instanceof Error && err.stack) {
    process.stderr.write(dim(err.stack) + '\n');
  }
  process.exit(1);
});

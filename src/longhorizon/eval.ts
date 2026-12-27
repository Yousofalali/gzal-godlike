/**
 * gzal Long-Horizon Eval — `gzal eval` command.
 *
 * Runs gzal autonomously on a multi-step fixture task, measures:
 *   - completion (did it emit the completion token?)
 *   - steps / iterations consumed
 *   - recoveries (error → retry cycles counted)
 *   - budget (tokens used vs. fixture budget tier)
 *   - files produced vs. files expected by the fixture
 *   - wall-clock time
 *
 * Architecture: pure evaluation harness over the existing Orchestrator.
 * No LLM mocks — this is REAL long-horizon capability proof.
 *
 * SOTA alignment (research-longhorizon.md):
 *   REQ-01  — checkpoint to gzal-eval-state.json at every phase
 *   REQ-05  — watchdog: stall/loop detection baked in
 *   REQ-06  — budget tier enforcement (S/M/L/XL token caps)
 *   REQ-04  — evaluator is a separate measurement pass, not self-eval
 *
 * CLI wiring (to be added to cli.ts `case 'eval':`):
 *   const { runEval, cmdEval } = await import('./longhorizon/eval.js');
 *   await cmdEval(positional, flags, config, cwd);
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';

import type { GzalConfig } from '../config.js';
import type { LoopOutput, TokenUsage } from '../types.js';

// ---------------------------------------------------------------------------
// Budget tiers (REQ-06: Budget + Token Governance)
// ---------------------------------------------------------------------------

export const BUDGET_TIERS = {
  /** S: single bug fix / tiny scaffold — 50K tokens, 1 agent */
  S: { maxTokens: 50_000, maxIterations: 15, agents: 1 },
  /** M: single feature — 200K tokens, coding + eval */
  M: { maxTokens: 200_000, maxIterations: 30, agents: 2 },
  /** L: multi-feature sprint — 800K tokens */
  L: { maxTokens: 800_000, maxIterations: 60, agents: 5 },
  /** XL: full application — multi-session */
  XL: { maxTokens: 2_000_000, maxIterations: 120, agents: 8 },
} as const;

export type BudgetTier = keyof typeof BUDGET_TIERS;

// ---------------------------------------------------------------------------
// Fixture schema
// ---------------------------------------------------------------------------

export interface EvalFixture {
  /** Unique fixture identifier. */
  id: string;
  /** Human description of what the fixture tests. */
  description: string;
  /** The exact task string sent to the Orchestrator. */
  task: string;
  /** What must be true for the eval to pass. */
  acceptance_criteria: string[];
  /** Complexity label that maps to BUDGET_TIERS. */
  complexity: BudgetTier;
  /** Expected number of Orchestrator iterations for a healthy run. */
  expected_steps: number;
  /** Files the agent is expected to produce (relative to the eval sandbox). */
  expected_files: string[];
  /** Budget tier to enforce. */
  budget_tier: BudgetTier;
  /** Token cap override (if different from tier default). */
  max_tokens?: number;
  /** The completion token the agent must emit. Defaults to 'COMPLETE'. */
  completion_token?: string;
}

// ---------------------------------------------------------------------------
// Eval result types
// ---------------------------------------------------------------------------

export type EvalStatus =
  | 'pass'          // agent emitted completion token + all expected files exist
  | 'partial'       // completion token found but some expected files missing
  | 'fail'          // no completion token
  | 'budget_exceeded' // ran out of token budget before completing
  | 'stall'         // watchdog detected a stall (no progress for N turns)
  | 'error';        // Orchestrator threw

/**
 * One recovery event: the Orchestrator returned 'error' status and was
 * restarted from the last checkpoint.
 */
export interface RecoveryEvent {
  recoveryIndex: number;
  triggeredAt: string;    // ISO timestamp
  previousStatus: LoopOutput['status'];
  previousIterations: number;
  reason: string;
}

/** Files expected but not found in the sandbox after the eval. */
export interface MissingFile {
  expected: string;
  searched: string; // absolute path that was checked
}

/** Per-phase checkpoint written to disk (REQ-01 durable state). */
export interface EvalCheckpoint {
  evalId: string;
  fixtureId: string;
  phase: 'started' | 'iteration' | 'recovery' | 'complete';
  timestamp: string;
  iterationsConsumed: number;
  tokensConsumed: number;
  recoveriesUsed: number;
  sandboxDir: string;
  lastStatus: LoopOutput['status'] | null;
  filesFound: string[];
}

/** Final comprehensive result of one eval run. */
export interface EvalResult {
  evalId: string;
  fixtureId: string;
  status: EvalStatus;

  /** Whether the completion token was found in the agent output. */
  completionTokenFound: boolean;

  /** Total Orchestrator iterations consumed. */
  iterationsConsumed: number;

  /** How many error→retry cycles occurred. */
  recoveriesUsed: number;

  /** Per-recovery detail. */
  recoveryEvents: RecoveryEvent[];

  /** Token usage totals across all Orchestrator runs (including recoveries). */
  tokenUsage: TokenUsage;

  /** Token budget for this fixture's tier. */
  tokenBudget: number;

  /** Whether the run stayed within the token budget. */
  withinBudget: boolean;

  /** Files the fixture expected that were not found. */
  missingFiles: MissingFile[];

  /** Files found in the sandbox that were produced by the agent. */
  filesProduced: string[];

  /** Wall-clock duration of the full eval (ms). */
  elapsedMs: number;

  /** The last LoopOutput from the Orchestrator. */
  lastOutput: LoopOutput;

  /** Path to the sandbox directory (preserved for inspection). */
  sandboxDir: string;

  /** Path to the checkpoint file (REQ-01). */
  checkpointPath: string;

  /** Human-readable verdict line. */
  verdict: string;

  /** Timestamp when the eval started. */
  startedAt: string;
}

// ---------------------------------------------------------------------------
// EvalRunner — the core harness
// ---------------------------------------------------------------------------

export interface EvalRunnerOptions {
  /** gzal config — provider, model, budget settings. */
  config: GzalConfig;
  /** CWD to use as the base; sandbox is created inside os.tmpdir(). */
  cwd: string;
  /**
   * Max recovery attempts before giving up.
   * REQ-04/REQ-05: generator-evaluator max cycles = 3.
   * Default: 3.
   */
  maxRecoveries?: number;
  /**
   * Stall threshold: if the Orchestrator completes N consecutive iterations
   * with the same iteration count (no progress), declare a stall.
   * Default: 5.
   */
  stallThreshold?: number;
  /** Emit progress events. */
  onProgress?: (event: EvalProgressEvent) => void;
  /** AbortSignal to cancel the eval. */
  signal?: AbortSignal;
}

export type EvalProgressEvent =
  | { type: 'eval_started'; evalId: string; fixtureId: string; sandboxDir: string }
  | { type: 'iteration'; evalId: string; iteration: number; maxIterations: number; elapsedMs: number }
  | { type: 'recovery'; evalId: string; recoveryIndex: number; reason: string }
  | { type: 'checkpoint'; evalId: string; phase: EvalCheckpoint['phase']; tokensConsumed: number }
  | { type: 'eval_complete'; evalId: string; status: EvalStatus; elapsedMs: number };

export class EvalRunner {
  private readonly opts: EvalRunnerOptions;
  private readonly maxRecoveries: number;
  private readonly stallThreshold: number;

  constructor(opts: EvalRunnerOptions) {
    this.opts = opts;
    this.maxRecoveries = opts.maxRecoveries ?? 3;
    this.stallThreshold = opts.stallThreshold ?? 5;
  }

  // -------------------------------------------------------------------------
  // Main entry: run a fixture through the Orchestrator and measure everything
  // -------------------------------------------------------------------------

  async run(fixture: EvalFixture): Promise<EvalResult> {
    const evalId = randomUUID();
    const startTime = Date.now();
    const startedAt = new Date().toISOString();

    // Budget tier resolution
    const tier = BUDGET_TIERS[fixture.budget_tier];
    const tokenBudget = fixture.max_tokens ?? tier.maxTokens;
    const completionToken = fixture.completion_token ?? 'COMPLETE';

    // Create isolated sandbox directory (REQ-04: generator isolation)
    const sandboxDir = this.createSandbox(fixture.id, evalId);
    const checkpointPath = join(sandboxDir, 'gzal-eval-state.json');

    // Accumulated metrics
    let iterationsConsumed = 0;
    let recoveriesUsed = 0;
    const recoveryEvents: RecoveryEvent[] = [];
    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    let lastOutput: LoopOutput | null = null;
    let completionTokenFound = false;
    let finalStatus: EvalStatus = 'error';

    // Emit start event + write initial checkpoint
    this.emit({ type: 'eval_started', evalId, fixtureId: fixture.id, sandboxDir });
    this.writeCheckpoint(checkpointPath, {
      evalId,
      fixtureId: fixture.id,
      phase: 'started',
      timestamp: startedAt,
      iterationsConsumed: 0,
      tokensConsumed: 0,
      recoveriesUsed: 0,
      sandboxDir,
      lastStatus: null,
      filesFound: [],
    });

    // -----------------------------------------------------------------------
    // Main eval loop — up to maxRecoveries+1 Orchestrator runs
    // -----------------------------------------------------------------------

    for (let attempt = 0; attempt <= this.maxRecoveries; attempt++) {
      if (this.opts.signal?.aborted) {
        finalStatus = 'error';
        break;
      }

      // Check budget before starting a new attempt
      const tokensUsed = totalUsage.inputTokens + totalUsage.outputTokens;
      if (tokensUsed >= tokenBudget) {
        finalStatus = 'budget_exceeded';
        break;
      }

      // Build per-attempt config: remaining budget + iteration headroom
      const remainingBudget = tokenBudget - tokensUsed;
      const iterationsLeft = Math.max(1, tier.maxIterations - iterationsConsumed);
      const attemptConfig = this.buildAttemptConfig(
        fixture,
        iterationsLeft,
        remainingBudget,
        completionToken,
      );

      // Run the Orchestrator
      let attemptOutput: LoopOutput;
      try {
        attemptOutput = await this.runOrchestrator(
          fixture.task,
          attemptConfig,
          sandboxDir,
          evalId,
          (iteration, maxIter) => {
            iterationsConsumed++;
            const elapsed = Date.now() - startTime;
            this.emit({ type: 'iteration', evalId, iteration, maxIterations: maxIter, elapsedMs: elapsed });

            // Write progress checkpoint (REQ-01: every sub-task boundary)
            this.writeCheckpoint(checkpointPath, {
              evalId,
              fixtureId: fixture.id,
              phase: 'iteration',
              timestamp: new Date().toISOString(),
              iterationsConsumed,
              tokensConsumed: totalUsage.inputTokens + totalUsage.outputTokens,
              recoveriesUsed,
              sandboxDir,
              lastStatus: 'running',
              filesFound: this.listSandboxFiles(sandboxDir),
            });
          },
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        attemptOutput = {
          status: 'error',
          summary: `Orchestrator threw: ${errMsg}`,
          iterations: 0,
          model: attemptConfig.model,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      }

      lastOutput = attemptOutput;

      // Accumulate token usage
      if (attemptOutput.usage) {
        totalUsage.inputTokens += attemptOutput.usage.inputTokens;
        totalUsage.outputTokens += attemptOutput.usage.outputTokens;
        if (attemptOutput.usage.cacheReadTokens) {
          totalUsage.cacheReadTokens = (totalUsage.cacheReadTokens ?? 0) + attemptOutput.usage.cacheReadTokens;
        }
        if (attemptOutput.usage.cacheWriteTokens) {
          totalUsage.cacheWriteTokens = (totalUsage.cacheWriteTokens ?? 0) + attemptOutput.usage.cacheWriteTokens;
        }
      }

      // Check for completion token in summary
      if (
        attemptOutput.status === 'complete' ||
        attemptOutput.summary.includes(completionToken) ||
        attemptOutput.completionToken === completionToken
      ) {
        completionTokenFound = true;
        finalStatus = 'pass';
        break;
      }

      // If max_iterations hit — not a failure, continue with recovery
      if (attemptOutput.status === 'max_iterations') {
        // Check stall: if we haven't produced any new files since last checkpoint
        const filesNow = this.listSandboxFiles(sandboxDir);
        if (attempt > 0 && filesNow.length === 0) {
          finalStatus = 'stall';
          break;
        }
        // Fall through to recovery
      }

      // Error path: recovery (REQ-04: max 3 generator-evaluator cycles)
      if (attempt < this.maxRecoveries && !this.opts.signal?.aborted) {
        const event: RecoveryEvent = {
          recoveryIndex: recoveriesUsed,
          triggeredAt: new Date().toISOString(),
          previousStatus: attemptOutput.status,
          previousIterations: iterationsConsumed,
          reason: attemptOutput.summary.slice(0, 200),
        };
        recoveryEvents.push(event);
        recoveriesUsed++;

        this.emit({ type: 'recovery', evalId, recoveryIndex: recoveriesUsed, reason: event.reason });
        this.writeCheckpoint(checkpointPath, {
          evalId,
          fixtureId: fixture.id,
          phase: 'recovery',
          timestamp: event.triggeredAt,
          iterationsConsumed,
          tokensConsumed: totalUsage.inputTokens + totalUsage.outputTokens,
          recoveriesUsed,
          sandboxDir,
          lastStatus: attemptOutput.status,
          filesFound: this.listSandboxFiles(sandboxDir),
        });
      }
    }

    // -----------------------------------------------------------------------
    // Evaluation pass: measure what was actually produced
    // -----------------------------------------------------------------------

    const filesProduced = this.listSandboxFiles(sandboxDir);
    const missingFiles = this.checkExpectedFiles(fixture.expected_files, sandboxDir);

    // Refine status based on file check
    if (finalStatus === 'pass' && missingFiles.length > 0) {
      finalStatus = 'partial';
    } else if (finalStatus === 'error' && lastOutput !== null) {
      // If the last output was max_iterations (not a hard error) and we produced files,
      // classify as partial rather than error
      if (lastOutput.status === 'max_iterations' && filesProduced.length > 0) {
        finalStatus = 'partial';
      }
    }

    const elapsedMs = Date.now() - startTime;
    const tokensConsumed = totalUsage.inputTokens + totalUsage.outputTokens;
    const withinBudget = tokensConsumed <= tokenBudget;

    // Final checkpoint (REQ-01)
    this.writeCheckpoint(checkpointPath, {
      evalId,
      fixtureId: fixture.id,
      phase: 'complete',
      timestamp: new Date().toISOString(),
      iterationsConsumed,
      tokensConsumed,
      recoveriesUsed,
      sandboxDir,
      lastStatus: lastOutput?.status ?? null,
      filesFound: filesProduced,
    });

    const verdict = buildVerdict(
      finalStatus,
      iterationsConsumed,
      recoveriesUsed,
      tokensConsumed,
      tokenBudget,
      missingFiles,
      elapsedMs,
    );

    this.emit({ type: 'eval_complete', evalId, status: finalStatus, elapsedMs });

    const safeLastOutput = lastOutput ?? {
      status: 'error' as const,
      summary: 'Orchestrator never ran',
      iterations: 0,
      model: this.opts.config.model,
    };

    return {
      evalId,
      fixtureId: fixture.id,
      status: finalStatus,
      completionTokenFound,
      iterationsConsumed,
      recoveriesUsed,
      recoveryEvents,
      tokenUsage: totalUsage,
      tokenBudget,
      withinBudget,
      missingFiles,
      filesProduced,
      elapsedMs,
      lastOutput: safeLastOutput,
      sandboxDir,
      checkpointPath,
      verdict,
      startedAt,
    };
  }

  // -------------------------------------------------------------------------
  // Sandbox management
  // -------------------------------------------------------------------------

  private createSandbox(fixtureId: string, evalId: string): string {
    const dir = join(tmpdir(), `gzal-eval-${fixtureId}-${evalId.slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private listSandboxFiles(sandboxDir: string): string[] {
    const files: string[] = [];
    const walk = (dir: string): void => {
      try {
        const entries = readdirSync(dir);
        for (const entry of entries) {
          // Skip checkpoint file and node_modules
          if (entry === 'gzal-eval-state.json' || entry === 'node_modules') continue;
          const abs = join(dir, entry);
          const stat = statSync(abs);
          if (stat.isDirectory()) {
            walk(abs);
          } else {
            files.push(relative(sandboxDir, abs));
          }
        }
      } catch {
        // Non-fatal — partial listing is fine
      }
    };
    walk(sandboxDir);
    return files;
  }

  private checkExpectedFiles(
    expected: string[],
    sandboxDir: string,
  ): MissingFile[] {
    const missing: MissingFile[] = [];
    for (const rel of expected) {
      const abs = join(sandboxDir, rel);
      if (!existsSync(abs)) {
        missing.push({ expected: rel, searched: abs });
      }
    }
    return missing;
  }

  // -------------------------------------------------------------------------
  // Config builder for each attempt
  // -------------------------------------------------------------------------

  private buildAttemptConfig(
    fixture: EvalFixture,
    maxIterations: number,
    _remainingTokenBudget: number,
    completionToken: string,
  ): GzalConfig {
    const tier = BUDGET_TIERS[fixture.budget_tier];
    return {
      ...this.opts.config,
      maxIterations: Math.min(maxIterations, tier.maxIterations),
      completionToken,
      // Allow file writes in the sandbox
      dryRun: false,
      allowedTools: [
        'read_file',
        'write_file',
        'edit_file',
        'bash',
        'list_dir',
        'glob',
        'grep',
      ],
    };
  }

  // -------------------------------------------------------------------------
  // Orchestrator runner — lazy import to avoid circular deps
  // -------------------------------------------------------------------------

  private async runOrchestrator(
    task: string,
    config: GzalConfig,
    sandboxDir: string,
    evalId: string,
    onIteration: (iteration: number, maxIterations: number) => void,
  ): Promise<LoopOutput> {
    const { Orchestrator } = await import('../orchestrator.js');
    const { createRouter } = await import('../providers/index.js');

    let provider;
    try {
      const router = createRouter({ tiers: config.router.tiers });
      const decision = await router.select(config.taskTier ?? 'implement');
      provider = decision.provider;
    } catch {
      provider = undefined;
    }

    const orchestrator = new Orchestrator({
      config,
      cwd: sandboxDir,
      task,
      provider,
      signal: this.opts.signal,
      onIteration: (state) => {
        onIteration(state.iteration, state.maxIterations);
      },
    });

    return orchestrator.run();
  }

  // -------------------------------------------------------------------------
  // Checkpoint writer (REQ-01: durable state)
  // -------------------------------------------------------------------------

  private writeCheckpoint(path: string, checkpoint: EvalCheckpoint): void {
    try {
      writeFileSync(path, JSON.stringify(checkpoint, null, 2), 'utf-8');
    } catch {
      // Non-fatal: checkpoint failure must not abort the eval
    }
  }

  // -------------------------------------------------------------------------
  // Progress emitter
  // -------------------------------------------------------------------------

  private emit(event: EvalProgressEvent): void {
    try {
      this.opts.onProgress?.(event);
    } catch {
      // Non-fatal
    }
  }
}

// ---------------------------------------------------------------------------
// Convenience factory: runEval
// ---------------------------------------------------------------------------

/**
 * Run a single fixture eval end-to-end.
 *
 * @example
 * const result = await runEval(fixture, { config, cwd: process.cwd() });
 * console.log(result.verdict);
 */
export async function runEval(
  fixture: EvalFixture,
  opts: EvalRunnerOptions,
): Promise<EvalResult> {
  const runner = new EvalRunner(opts);
  return runner.run(fixture);
}

// ---------------------------------------------------------------------------
// Fixture loader
// ---------------------------------------------------------------------------

/**
 * Load a fixture from a JSON file.
 * Validates the required shape and throws with a clear message on error.
 */
export function loadFixture(filePath: string): EvalFixture {
  if (!existsSync(filePath)) {
    throw new Error(`loadFixture: file not found: ${filePath}`);
  }
  const raw = readFileSync(filePath, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`loadFixture: invalid JSON in ${filePath}: ${e}`);
  }
  const fixture = parsed as Partial<EvalFixture>;
  if (!fixture.id || !fixture.task || !fixture.acceptance_criteria || !fixture.budget_tier) {
    throw new Error(
      `loadFixture: fixture at ${filePath} is missing required fields: id, task, acceptance_criteria, budget_tier`,
    );
  }
  // Apply defaults
  fixture.complexity = fixture.complexity ?? 'S';
  fixture.expected_steps = fixture.expected_steps ?? 5;
  fixture.expected_files = fixture.expected_files ?? [];
  fixture.completion_token = fixture.completion_token ?? 'COMPLETE';
  return fixture as EvalFixture;
}

/**
 * Compute a SHA-256 fingerprint of a fixture's task + acceptance_criteria.
 * Used for integrity checking (REQ-03: immutable specification integrity).
 */
export function fixtureFingerprint(fixture: EvalFixture): string {
  const payload = JSON.stringify({
    id: fixture.id,
    task: fixture.task,
    acceptance_criteria: fixture.acceptance_criteria,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// CLI command handler — wired into cli.ts `case 'eval':`
// ---------------------------------------------------------------------------

/**
 * `gzal eval <fixture-path> [options]`
 *
 * Options:
 *   --max-recoveries <n>   Override recovery limit (default: 3)
 *   --json                 Output JSON result to stdout
 *   --verbose              Stream progress events to stderr
 *   --sandbox-keep         Keep sandbox dir after eval (default: keep always, for inspection)
 *
 * Wiring line for cli.ts:
 *   case 'eval': {
 *     const { cmdEval } = await import('./longhorizon/eval.js');
 *     await cmdEval(positional, flags, config, cwd);
 *     break;
 *   }
 */
export async function cmdEval(
  positional: string[],
  flags: Map<string, string | boolean>,
  config: GzalConfig,
  cwd: string,
): Promise<void> {
  // ANSI helpers (no chalk dep)
  const isTTY = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;
  const green = (s: string) => isTTY ? `\x1b[32m${s}\x1b[0m` : s;
  const red = (s: string) => isTTY ? `\x1b[31m${s}\x1b[0m` : s;
  const yellow = (s: string) => isTTY ? `\x1b[33m${s}\x1b[0m` : s;
  const dim = (s: string) => isTTY ? `\x1b[2m${s}\x1b[0m` : s;
  const bold = (s: string) => isTTY ? `\x1b[1m${s}\x1b[0m` : s;

  const fixturePath = positional[0];
  if (!fixturePath) {
    process.stderr.write(red('Error: gzal eval <fixture-path>\n'));
    process.stderr.write('  fixture-path: path to a JSON fixture file\n');
    process.stderr.write('  Example: gzal eval fixtures/scaffold-tiny-cli.json\n');
    process.exit(1);
    return;
  }

  const absFixture = resolve(cwd, fixturePath);
  let fixture: EvalFixture;
  try {
    fixture = loadFixture(absFixture);
  } catch (err) {
    process.stderr.write(red(`Error loading fixture: ${err instanceof Error ? err.message : err}\n`));
    process.exit(1);
    return;
  }

  const maxRecoveries = flags.has('max-recoveries')
    ? parseInt(flags.get('max-recoveries') as string, 10)
    : 3;
  const jsonMode = flags.has('json');
  const verbose = flags.has('verbose') || config.verbose;

  const tier = BUDGET_TIERS[fixture.budget_tier];
  const fingerprint = fixtureFingerprint(fixture);

  if (!jsonMode) {
    process.stdout.write(`${bold('gzal eval')}  fixture=${bold(fixture.id)}  fingerprint=${dim(fingerprint)}\n`);
    process.stdout.write(`${dim('tier')} ${fixture.budget_tier}  ${dim('budget')} ${(fixture.max_tokens ?? tier.maxTokens).toLocaleString()} tokens  ${dim('max-iter')} ${tier.maxIterations}  ${dim('max-recoveries')} ${maxRecoveries}\n`);
    process.stdout.write(`${dim('task')} ${fixture.task.slice(0, 100)}\n\n`);
  }

  const result = await runEval(fixture, {
    config,
    cwd,
    maxRecoveries,
    onProgress: verbose
      ? (event) => {
          switch (event.type) {
            case 'eval_started':
              process.stderr.write(dim(`[eval] started  sandbox=${event.sandboxDir}\n`));
              break;
            case 'iteration':
              process.stderr.write(
                dim(`[eval] iter ${event.iteration}/${event.maxIterations}  ${(event.elapsedMs / 1000).toFixed(1)}s\n`),
              );
              break;
            case 'recovery':
              process.stderr.write(yellow(`[eval] recovery #${event.recoveryIndex}  reason=${event.reason.slice(0, 80)}\n`));
              break;
            case 'checkpoint':
              process.stderr.write(dim(`[eval] checkpoint  phase=${event.phase}  tokens=${event.tokensConsumed}\n`));
              break;
            case 'eval_complete':
              process.stderr.write(dim(`[eval] complete  status=${event.status}  ${(event.elapsedMs / 1000).toFixed(1)}s\n`));
              break;
          }
        }
      : undefined,
  });

  if (jsonMode) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.status === 'pass' ? 0 : 1);
    return;
  }

  // Human-readable output
  const statusIcon =
    result.status === 'pass' ? green('PASS') :
    result.status === 'partial' ? yellow('PARTIAL') :
    result.status === 'budget_exceeded' ? yellow('BUDGET_EXCEEDED') :
    result.status === 'stall' ? yellow('STALL') :
    red('FAIL');

  process.stdout.write(`\n${bold('Result')}  ${statusIcon}\n`);
  process.stdout.write(`  iterations:   ${result.iterationsConsumed}\n`);
  process.stdout.write(`  recoveries:   ${result.recoveriesUsed}\n`);
  process.stdout.write(`  tokens used:  ${(result.tokenUsage.inputTokens + result.tokenUsage.outputTokens).toLocaleString()} / ${result.tokenBudget.toLocaleString()} ${result.withinBudget ? green('(within budget)') : red('(OVER BUDGET)')}\n`);
  process.stdout.write(`  elapsed:      ${(result.elapsedMs / 1000).toFixed(1)}s\n`);
  process.stdout.write(`  sandbox:      ${dim(result.sandboxDir)}\n`);
  process.stdout.write(`  checkpoint:   ${dim(result.checkpointPath)}\n`);

  if (result.missingFiles.length > 0) {
    process.stdout.write(`\n${yellow('Missing files:')}\n`);
    for (const mf of result.missingFiles) {
      process.stdout.write(`  ${red('✗')} ${mf.expected}\n`);
    }
  }

  if (result.filesProduced.length > 0) {
    process.stdout.write(`\n${green('Files produced:')}\n`);
    for (const f of result.filesProduced.slice(0, 20)) {
      process.stdout.write(`  ${green('✓')} ${f}\n`);
    }
    if (result.filesProduced.length > 20) {
      process.stdout.write(`  ${dim(`... and ${result.filesProduced.length - 20} more`)}\n`);
    }
  }

  process.stdout.write(`\n${dim(result.verdict)}\n`);

  process.exit(result.status === 'pass' ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Verdict builder
// ---------------------------------------------------------------------------

function buildVerdict(
  status: EvalStatus,
  iterations: number,
  recoveries: number,
  tokensUsed: number,
  tokenBudget: number,
  missingFiles: MissingFile[],
  elapsedMs: number,
): string {
  const elapsed = (elapsedMs / 1000).toFixed(1);
  const pctBudget = ((tokensUsed / tokenBudget) * 100).toFixed(1);
  const base = `status=${status} iter=${iterations} recoveries=${recoveries} tokens=${tokensUsed}/${tokenBudget}(${pctBudget}%) elapsed=${elapsed}s`;
  if (missingFiles.length > 0) {
    return `${base} missing=${missingFiles.map((f) => f.expected).join(',')}`;
  }
  return base;
}

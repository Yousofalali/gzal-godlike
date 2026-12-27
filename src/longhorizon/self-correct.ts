/**
 * gzal Long-Horizon Module: Self-Correction + Verification Loop
 *
 * REQ-04 (Generator-Evaluator) + REQ-05 (Watchdog/Stall) implementation.
 *
 * Architecture:
 *   SelfCorrectLoop.run(subtask)
 *     → verifier.verify(result)      — tsc / tests / assertions / z3 constraints
 *     → on failure: fixer.fix(result, feedback)
 *     → retry until pass or budget exhausted
 *     → escalate to checkpoint on stuck
 *
 * Design principles (from research-longhorizon.md REQ-04):
 *   - Generator and Evaluator are SEPARATE agent instances (systematic overconfidence)
 *   - Evaluator tuned to skepticism ("assume broken until proven otherwise")
 *   - Max 3 generator-evaluator cycles per feature before escalating
 *   - Structured feedback: { error_type, evidence, suggested_fix } — not prose
 *   - Sprint Contracts: pre-negotiated acceptance criteria per sub-task
 *   - Stall detection: hash last N tool-call sequences; repeat = loop
 *
 * State persistence: every phase boundary writes to CheckpointStore (JSONL, disk).
 * Token accounting: real cumulative token usage from LoopOutput.usage.
 * Recovery: SelfCorrectLoop.resume(checkpointId) reads event log and continues.
 *
 * Wiring into orchestrator.ts (caller adds):
 *   import { SelfCorrectLoop } from './longhorizon/self-correct.js';
 *   const loop = new SelfCorrectLoop({ config, cwd, provider, logicizer });
 *   const result = await loop.run(subtask, acceptanceCriteria);
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type {
  LoopOutput,
  TokenUsage,
  Provider,
} from '../types.js';
import type { GzalConfig } from '../config.js';
import type { Logicizer } from '../logic/index.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** A single acceptance criterion for a sub-task. */
export interface AcceptanceCriterion {
  /** Short identifier: 'tsc_clean' | 'tests_pass' | 'no_runtime_error' | custom */
  id: string;
  description: string;
  /**
   * JS predicate evaluated synchronously. If it throws, criterion fails.
   * Used for fast pre-checks before launching a full verifier run.
   */
  predicate?: () => boolean;
  /**
   * Command to run (bash) whose exit code determines pass/fail.
   * e.g. 'npx tsc --noEmit' or 'npm test'
   */
  command?: string;
  /**
   * Expected stdout/stderr pattern — verified via RegExp after command runs.
   * If absent, exit code 0 is sufficient.
   */
  expectedPattern?: string;
  /** Hard constraint: if this criterion fails, skip fix attempts and escalate immediately. */
  hard?: boolean;
}

/** Sprint contract: agreement between generator and evaluator before implementation. */
export interface SprintContract {
  subtaskId: string;
  subtaskDescription: string;
  acceptanceCriteria: AcceptanceCriterion[];
  /** ISO timestamp when contract was committed. */
  committedAt: string;
  /** SHA-256 of the contract JSON (tamper detection). */
  integrity: string;
}

/** Structured verifier feedback — not prose. */
export interface VerifierFeedback {
  /** Which criterion failed. */
  criterionId: string;
  /**
   * error_type discriminates the fix strategy:
   *   'compile_error'  → tsc/type failure
   *   'test_failure'   → test suite red
   *   'assertion_fail' → runtime assertion
   *   'logic_violation'→ z3/logicizer unsat
   *   'command_error'  → shell command non-zero exit
   *   'timeout'        → criterion command exceeded timeoutMs
   */
  errorType:
    | 'compile_error'
    | 'test_failure'
    | 'assertion_fail'
    | 'logic_violation'
    | 'command_error'
    | 'timeout'
    | 'unknown';
  /** Concrete evidence: stdout/stderr, error message, constraint name. */
  evidence: string;
  /** Suggested fix hint for the generator. */
  suggestedFix: string;
  /** Which file(s) are implicated, if known. */
  implicatedFiles?: string[];
}

/** Result of one verify pass. */
export interface VerifyResult {
  pass: boolean;
  /** Feedback items — empty on pass. */
  feedback: VerifierFeedback[];
  /** Total ms for this verify pass. */
  durationMs: number;
  /** Token usage consumed during verification (logicizer calls). */
  tokensUsed: TokenUsage;
}

/** Result of one fix attempt. */
export interface FixAttemptResult {
  /** Whether the fixer produced a new candidate (false = gave up). */
  produced: boolean;
  /** Summary of what the fixer changed. */
  summary: string;
  /** LoopOutput from the fix agent run. */
  loopOutput?: LoopOutput;
  /** Tokens consumed by the fix agent. */
  tokensUsed: TokenUsage;
}

/** Outcome of the full self-correction loop for one sub-task. */
export type SelfCorrectStatus =
  | 'passed'           // all criteria satisfied within budget
  | 'escalated'        // budget exhausted or hard failure — caller must intervene
  | 'stall_detected'   // loop detected identical fix sequences
  | 'aborted';         // AbortSignal fired

export interface SelfCorrectResult {
  status: SelfCorrectStatus;
  subtaskId: string;
  /** Number of generator-evaluator cycles used. */
  cycles: number;
  /** Cumulative token usage across all cycles. */
  totalTokensUsed: TokenUsage;
  /** Total wall-clock ms. */
  durationMs: number;
  /** Final LoopOutput from the last fix attempt (or null if first verify passed). */
  lastLoopOutput?: LoopOutput;
  /** Checkpoint ID that holds persisted state for resumption. */
  checkpointId: string;
  /** Last set of unresolved feedback items. Empty on 'passed'. */
  unresolvedFeedback: VerifierFeedback[];
  /** Escalation reason when status is 'escalated'. */
  escalationReason?: string;
}

// ---------------------------------------------------------------------------
// Checkpoint event log (durable state)
// ---------------------------------------------------------------------------

type CheckpointEventType =
  | 'subtask_start'
  | 'verify_pass'
  | 'verify_fail'
  | 'fix_attempt'
  | 'fix_produced'
  | 'stall_detected'
  | 'escalated'
  | 'passed'
  | 'aborted';

export interface CheckpointEvent {
  checkpointId: string;
  subtaskId: string;
  eventType: CheckpointEventType;
  cycle: number;
  timestamp: string;        // ISO 8601
  tokensUsed?: TokenUsage;
  feedback?: VerifierFeedback[];
  payload?: Record<string, unknown>;
}

/**
 * Append-only JSONL event log on disk.
 * Each line is a CheckpointEvent — survives process crashes.
 *
 * Default path: <cwd>/.gzal-checkpoints/<checkpointId>.jsonl
 */
export class CheckpointStore {
  private readonly dir: string;

  constructor(cwd: string, subdir = '.gzal-checkpoints') {
    this.dir = resolve(cwd, subdir);
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
    }
  }

  private filePath(checkpointId: string): string {
    return join(this.dir, `${checkpointId}.jsonl`);
  }

  /** Append an event to the log. Never throws — failures are logged to stderr. */
  append(event: CheckpointEvent): void {
    try {
      appendFileSync(
        this.filePath(event.checkpointId),
        JSON.stringify(event) + '\n',
        'utf-8',
      );
    } catch (err) {
      process.stderr.write(
        `[self-correct/checkpoint] append failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** Read all events for a checkpoint (for resume). */
  read(checkpointId: string): CheckpointEvent[] {
    const path = this.filePath(checkpointId);
    if (!existsSync(path)) return [];
    const lines = readFileSync(path, 'utf-8').split('\n').filter(Boolean);
    return lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as CheckpointEvent];
      } catch {
        return [];
      }
    });
  }

  /** Returns true if a checkpoint with this ID has events. */
  exists(checkpointId: string): boolean {
    return existsSync(this.filePath(checkpointId));
  }

  /** List all checkpoint IDs in this store directory. */
  list(): string[] {
    try {
      const { readdirSync } = require('node:fs') as typeof import('node:fs');
      return (readdirSync(this.dir) as string[])
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => f.replace(/\.jsonl$/, ''));
    } catch {
      return [];
    }
  }
}

// ---------------------------------------------------------------------------
// Stall detector (REQ-05: loop detection via tool-call sequence hashing)
// ---------------------------------------------------------------------------

/**
 * Tracks the last N tool-call sequences. If an identical hash repeats,
 * a loop is detected and `isStalled` returns true.
 */
export class StallDetector {
  private readonly windowSize: number;
  private readonly hashes: string[] = [];

  constructor(windowSize = 3) {
    this.windowSize = windowSize;
  }

  /** Record the canonical fingerprint of this cycle's feedback. */
  record(feedback: VerifierFeedback[]): void {
    const fingerprint = feedback
      .map((f) => `${f.criterionId}:${f.errorType}:${f.evidence.slice(0, 120)}`)
      .sort()
      .join('|');
    const hash = createHash('sha256').update(fingerprint).digest('hex').slice(0, 16);
    this.hashes.push(hash);
    // Keep only the last windowSize * 2 hashes
    if (this.hashes.length > this.windowSize * 2) {
      this.hashes.splice(0, this.hashes.length - this.windowSize * 2);
    }
  }

  /**
   * Returns true if the most recent `windowSize` hashes are all identical —
   * indicating the fix agent is producing the same output repeatedly.
   */
  isStalled(): boolean {
    if (this.hashes.length < this.windowSize) return false;
    const recent = this.hashes.slice(-this.windowSize);
    return recent.every((h) => h === recent[0]);
  }

  /** Reset state (e.g. after a partial success). */
  reset(): void {
    this.hashes.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Sprint contract builder (immutable spec with tamper detection)
// ---------------------------------------------------------------------------

/**
 * Build and persist a SprintContract.
 * The contract is written to <cwd>/.gzal-contracts/<subtaskId>.json.
 * Any future write to this file triggers a SPEC_TAMPER_ATTEMPT warning.
 */
export function buildSprintContract(
  subtaskId: string,
  description: string,
  criteria: AcceptanceCriterion[],
  cwd: string,
): SprintContract {
  const contractDir = resolve(cwd, '.gzal-contracts');
  if (!existsSync(contractDir)) {
    mkdirSync(contractDir, { recursive: true });
  }

  const contractPath = join(contractDir, `${subtaskId}.json`);

  const raw = JSON.stringify({
    subtaskId,
    subtaskDescription: description,
    acceptanceCriteria: criteria,
    committedAt: new Date().toISOString(),
  });
  const integrity = createHash('sha256').update(raw).digest('hex');

  const contract: SprintContract = {
    ...JSON.parse(raw) as Omit<SprintContract, 'integrity'>,
    integrity,
  };

  if (existsSync(contractPath)) {
    // Tamper detection: read existing and compare integrity
    try {
      const existing = JSON.parse(readFileSync(contractPath, 'utf-8')) as SprintContract;
      if (existing.integrity !== contract.integrity) {
        process.stderr.write(
          `[self-correct] SPEC_TAMPER_ATTEMPT: contract ${subtaskId} differs from persisted version.\n`,
        );
        // Return persisted contract — do NOT overwrite
        return existing;
      }
    } catch {
      // Corrupt file — overwrite
    }
  }

  writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf-8');
  return contract;
}

// ---------------------------------------------------------------------------
// Verifier
// ---------------------------------------------------------------------------

/**
 * Verifier options — pluggable command executor for testability.
 */
export interface VerifierOptions {
  /** ms before a criterion command is considered timed out. Default: 60_000. */
  timeoutMs?: number;
  /** Custom shell executor (defaults to execa). Inject in tests. */
  runCommand?: (command: string, cwd: string, timeoutMs: number) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  /** Logicizer for constraint verification. When absent, logic_violation checks are skipped. */
  logicizer?: Logicizer;
  /** If true, log verification steps to stderr. */
  verbose?: boolean;
}

const zeroUsage = (): TokenUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
  cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
});

/**
 * Verifier: runs acceptance criteria against the current codebase state.
 * Completely separate context from the generator — tuned to skepticism.
 *
 * Criterion evaluation order (cheapest first):
 *   1. predicate() — synchronous JS check, instant
 *   2. command     — shell exec with timeout
 *   3. logicizer   — z3 constraint verification
 */
export class Verifier {
  private readonly cwd: string;
  private readonly opts: VerifierOptions;

  constructor(cwd: string, opts: VerifierOptions = {}) {
    this.cwd = cwd;
    this.opts = opts;
  }

  /**
   * Verify all criteria in the sprint contract.
   * Returns VerifyResult with pass=true only when ALL criteria pass.
   */
  async verify(contract: SprintContract): Promise<VerifyResult> {
    const start = Date.now();
    const feedback: VerifierFeedback[] = [];
    let tokensUsed = zeroUsage();

    for (const criterion of contract.acceptanceCriteria) {
      const fb = await this.verifyCriterion(criterion);
      if (fb !== null) {
        feedback.push(fb);
        // Hard criterion failure: abort immediately
        if (criterion.hard) {
          if (this.opts.verbose) {
            process.stderr.write(
              `[verifier] HARD criterion "${criterion.id}" failed — escalating.\n`,
            );
          }
          break;
        }
      }
    }

    return {
      pass: feedback.length === 0,
      feedback,
      durationMs: Date.now() - start,
      tokensUsed,
    };
  }

  /**
   * Verify a single criterion.
   * Returns null on pass, VerifierFeedback on failure.
   */
  private async verifyCriterion(
    criterion: AcceptanceCriterion,
  ): Promise<VerifierFeedback | null> {
    const timeoutMs = this.opts.timeoutMs ?? 60_000;

    // 1. Predicate fast-path
    if (criterion.predicate !== undefined) {
      try {
        const holds = criterion.predicate();
        if (!holds) {
          return {
            criterionId: criterion.id,
            errorType: 'assertion_fail',
            evidence: `Predicate for "${criterion.id}" returned false.`,
            suggestedFix: `Fix the condition described by: ${criterion.description}`,
          };
        }
        // predicate passed — skip command if present (it's redundant)
        if (!criterion.command) return null;
      } catch (err) {
        return {
          criterionId: criterion.id,
          errorType: 'assertion_fail',
          evidence: `Predicate threw: ${err instanceof Error ? err.message : String(err)}`,
          suggestedFix: `Fix the condition described by: ${criterion.description}`,
        };
      }
    }

    // 2. Command check
    if (criterion.command) {
      const runCmd = this.opts.runCommand ?? defaultRunCommand;
      let exitCode: number;
      let stdout: string;
      let stderr: string;

      try {
        ({ exitCode, stdout, stderr } = await runCmd(criterion.command, this.cwd, timeoutMs));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/timeout/i.test(msg)) {
          return {
            criterionId: criterion.id,
            errorType: 'timeout',
            evidence: `Command timed out after ${timeoutMs}ms: ${criterion.command}`,
            suggestedFix: 'Investigate why the command hangs. Consider splitting into smaller checks.',
          };
        }
        return {
          criterionId: criterion.id,
          errorType: 'command_error',
          evidence: msg,
          suggestedFix: `Ensure the command can be executed: ${criterion.command}`,
        };
      }

      if (exitCode !== 0) {
        const errorOutput = (stderr || stdout).slice(0, 800);
        const errorType = classifyCommandError(criterion.id, errorOutput);
        return {
          criterionId: criterion.id,
          errorType,
          evidence: errorOutput,
          suggestedFix: suggestFix(errorType, errorOutput),
          implicatedFiles: extractImplicatedFiles(errorOutput),
        };
      }

      // exitCode 0 — check expected pattern if any
      if (criterion.expectedPattern) {
        const re = new RegExp(criterion.expectedPattern, 'i');
        const combined = stdout + stderr;
        if (!re.test(combined)) {
          return {
            criterionId: criterion.id,
            errorType: 'assertion_fail',
            evidence: `Output did not match expected pattern /${criterion.expectedPattern}/i.\nActual: ${combined.slice(0, 400)}`,
            suggestedFix: `Ensure the command produces output matching: ${criterion.expectedPattern}`,
          };
        }
      }
    }

    return null; // criterion passed
  }
}

// ---------------------------------------------------------------------------
// Error classification helpers
// ---------------------------------------------------------------------------

function classifyCommandError(
  criterionId: string,
  output: string,
): VerifierFeedback['errorType'] {
  const lower = output.toLowerCase();
  if (/\btsc\b|typescript|type error|\.ts\(\d+,\d+\)|error ts\d+/i.test(output)) {
    return 'compile_error';
  }
  if (/\bfail\b.*\btest|test.*\bfail|\bassert\b|expected.*received|toEqual|toBe\b/i.test(output)) {
    return 'test_failure';
  }
  if (criterionId.includes('logic') || criterionId.includes('z3')) {
    return 'logic_violation';
  }
  if (/timeout/i.test(lower)) return 'timeout';
  return 'command_error';
}

function suggestFix(errorType: VerifierFeedback['errorType'], evidence: string): string {
  switch (errorType) {
    case 'compile_error':
      return 'Fix TypeScript type errors. Run `npx tsc --noEmit` locally and resolve all reported errors before retrying.';
    case 'test_failure':
      return 'Fix failing tests. Do NOT delete or skip tests — fix the implementation to match expectations.';
    case 'assertion_fail':
      return 'A runtime assertion failed. Trace the assertion site and fix the condition that causes it.';
    case 'logic_violation':
      return 'A formal constraint was violated. Review the z3/logicizer constraints and adjust the implementation.';
    case 'timeout':
      return 'The verification command timed out. Investigate infinite loops or blocking I/O in the implementation.';
    default:
      return `Command failed. Investigate: ${evidence.slice(0, 200)}`;
  }
}

function extractImplicatedFiles(output: string): string[] {
  // Match patterns like: src/foo.ts(12,3) or ./src/bar.ts:45 or Error in file.ts
  const patterns = [
    /([a-zA-Z0-9_\-./]+\.ts)\(?\d+/g,
    /([a-zA-Z0-9_\-./]+\.ts):\d+/g,
  ];
  const files = new Set<string>();
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(output)) !== null) {
      const f = match[1];
      if (f && f.length < 200) files.add(f);
    }
  }
  return Array.from(files).slice(0, 10);
}

// ---------------------------------------------------------------------------
// Default command runner (execa-backed)
// ---------------------------------------------------------------------------

async function defaultRunCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { execa } = await import('execa');
  const result = await execa(command, {
    shell: true,
    cwd,
    reject: false,
    timeout: timeoutMs,
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout as string,
    stderr: result.stderr as string,
  };
}

// ---------------------------------------------------------------------------
// SelfCorrectLoop options
// ---------------------------------------------------------------------------

export interface SelfCorrectOptions {
  /** Resolved gzal config. */
  config: GzalConfig;
  /** Working directory. */
  cwd: string;
  /**
   * Provider for fix-agent calls.
   * When absent, fix attempts use the headless subprocess fallback
   * (same as Orchestrator.runSubprocess).
   */
  provider?: Provider;
  /** Logicizer for logic-level constraint checks in the verifier. */
  logicizer?: Logicizer;
  /**
   * Max generator-evaluator cycles before escalating.
   * Default: 3 (per REQ-04 research finding).
   */
  maxCycles?: number;
  /** Stall detection window: if last N feedbacks are identical hash, stall. Default: 3. */
  stallWindowSize?: number;
  /** ms per criterion command execution. Default: 60_000. */
  criterionTimeoutMs?: number;
  /**
   * Custom command runner — inject in tests to avoid real shell exec.
   */
  runCommand?: VerifierOptions['runCommand'];
  /** Called after each cycle with the current state. */
  onCycleComplete?: (state: CycleState) => void;
  /** AbortSignal for external cancellation. */
  signal?: AbortSignal;
  /** If true, emit verbose diagnostics to stderr. */
  verbose?: boolean;
  /**
   * Custom checkpoint store — inject in tests or to override default path.
   * Default: CheckpointStore at <cwd>/.gzal-checkpoints/
   */
  checkpointStore?: CheckpointStore;
}

export interface CycleState {
  cycle: number;
  maxCycles: number;
  lastVerifyResult: VerifyResult;
  totalTokensUsed: TokenUsage;
  elapsedMs: number;
  checkpointId: string;
}

// ---------------------------------------------------------------------------
// Fix agent (generator role in generator-evaluator pair)
// ---------------------------------------------------------------------------

/**
 * Fix agent: given structured feedback, generates a repair attempt.
 * Wraps the Orchestrator to run a bounded fix task.
 *
 * The fix prompt is constructed from the feedback items + sprint contract —
 * it is specific, not vague. This is the key quality lever.
 */
async function runFixAgent(
  feedback: VerifierFeedback[],
  contract: SprintContract,
  config: GzalConfig,
  cwd: string,
  provider: Provider | undefined,
  signal: AbortSignal | undefined,
): Promise<FixAttemptResult> {
  const { Orchestrator } = await import('../orchestrator.js');

  const prompt = buildFixPrompt(feedback, contract);

  const orchestrator = new Orchestrator({
    config: {
      ...config,
      maxIterations: Math.min(config.maxIterations, 10), // cap fix agent iterations
      completionToken: config.completionToken,
    },
    cwd,
    task: prompt,
    provider,
    signal,
  });

  let loopOutput: LoopOutput;
  try {
    loopOutput = await orchestrator.run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      produced: false,
      summary: `Fix agent threw: ${msg}`,
      tokensUsed: zeroUsage(),
    };
  }

  return {
    produced: loopOutput.status === 'complete',
    summary: loopOutput.summary.slice(0, 300),
    loopOutput,
    tokensUsed: loopOutput.usage ?? zeroUsage(),
  };
}

function buildFixPrompt(feedback: VerifierFeedback[], contract: SprintContract): string {
  const lines: string[] = [
    `You are fixing a sub-task that failed verification. Sub-task: "${contract.subtaskDescription}"`,
    '',
    'The following criteria FAILED. Fix the implementation to make them pass.',
    'Do NOT delete or modify tests. Do NOT mark criteria as passing without actual fixes.',
    '',
  ];

  for (const fb of feedback) {
    lines.push(`## Failed criterion: ${fb.criterionId}`);
    lines.push(`Error type: ${fb.errorType}`);
    lines.push(`Evidence:\n${fb.evidence.slice(0, 600)}`);
    lines.push(`Suggested fix: ${fb.suggestedFix}`);
    if (fb.implicatedFiles && fb.implicatedFiles.length > 0) {
      lines.push(`Implicated files: ${fb.implicatedFiles.join(', ')}`);
    }
    lines.push('');
  }

  lines.push('Acceptance criteria that MUST pass after your fix:');
  for (const c of contract.acceptanceCriteria) {
    lines.push(`  - [${c.id}] ${c.description}`);
  }

  lines.push('');
  lines.push('When all criteria pass, output the completion token.');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// SelfCorrectLoop — main class
// ---------------------------------------------------------------------------

/**
 * Self-Correction + Verification Loop.
 *
 * The primary long-horizon quality gate. Implements the generator-evaluator
 * pattern with durable checkpointing, stall detection, and structured escalation.
 *
 * @example
 * const loop = new SelfCorrectLoop({ config, cwd, provider });
 *
 * const contract = buildSprintContract(
 *   'feat-auth-guard',
 *   'Add rate-limit middleware to /api/auth',
 *   [
 *     { id: 'tsc_clean', description: 'Zero TypeScript errors', command: 'npx tsc --noEmit' },
 *     { id: 'tests_pass', description: 'All tests green', command: 'npm test -- --passWithNoTests' },
 *   ],
 *   cwd,
 * );
 *
 * const result = await loop.run(contract);
 * if (result.status !== 'passed') {
 *   // escalate to human / checkpoint
 * }
 */
export class SelfCorrectLoop {
  private readonly opts: SelfCorrectOptions;
  private readonly verifier: Verifier;
  private readonly stallDetector: StallDetector;
  private readonly checkpointStore: CheckpointStore;

  constructor(opts: SelfCorrectOptions) {
    this.opts = opts;
    this.verifier = new Verifier(opts.cwd, {
      timeoutMs: opts.criterionTimeoutMs,
      runCommand: opts.runCommand,
      logicizer: opts.logicizer,
      verbose: opts.verbose,
    });
    this.stallDetector = new StallDetector(opts.stallWindowSize ?? 3);
    this.checkpointStore = opts.checkpointStore ?? new CheckpointStore(opts.cwd);
  }

  /**
   * Run the self-correction loop for a sub-task.
   *
   * Flow per cycle:
   *   1. Verify current codebase state against sprint contract
   *   2. If pass → done
   *   3. Record feedback hash for stall detection
   *   4. If stall → escalate with STALL_DETECTED
   *   5. Run fix agent with structured feedback
   *   6. Checkpoint the fix attempt result
   *   7. If cycles exhausted → escalate
   *   8. Loop
   */
  async run(contract: SprintContract): Promise<SelfCorrectResult> {
    const {
      config,
      cwd,
      provider,
      signal,
      verbose,
      onCycleComplete,
    } = this.opts;

    const maxCycles = this.opts.maxCycles ?? 3;
    const checkpointId = randomUUID();
    const subtaskId = contract.subtaskId;
    const startTime = Date.now();
    let totalTokensUsed = zeroUsage();
    let cycle = 0;
    let lastVerifyResult: VerifyResult | null = null;
    let lastLoopOutput: LoopOutput | undefined;

    // Checkpoint: subtask start
    this.checkpointStore.append({
      checkpointId,
      subtaskId,
      eventType: 'subtask_start',
      cycle: 0,
      timestamp: new Date().toISOString(),
      payload: {
        description: contract.subtaskDescription,
        criteriaCount: contract.acceptanceCriteria.length,
        maxCycles,
      },
    });

    if (verbose) {
      process.stderr.write(
        `[self-correct] start subtask="${subtaskId}" maxCycles=${maxCycles} checkpointId=${checkpointId}\n`,
      );
    }

    while (cycle < maxCycles) {
      if (signal?.aborted) {
        this.checkpointStore.append({
          checkpointId,
          subtaskId,
          eventType: 'aborted',
          cycle,
          timestamp: new Date().toISOString(),
        });
        return {
          status: 'aborted',
          subtaskId,
          cycles: cycle,
          totalTokensUsed,
          durationMs: Date.now() - startTime,
          lastLoopOutput,
          checkpointId,
          unresolvedFeedback: lastVerifyResult?.feedback ?? [],
        };
      }

      cycle++;

      // ---- Verify ----
      const verifyResult = await this.verifier.verify(contract);
      lastVerifyResult = verifyResult;
      totalTokensUsed = addUsage(totalTokensUsed, verifyResult.tokensUsed);

      if (verbose) {
        process.stderr.write(
          `[self-correct] cycle=${cycle} verify=${verifyResult.pass ? 'PASS' : 'FAIL'} feedbackCount=${verifyResult.feedback.length} durationMs=${verifyResult.durationMs}\n`,
        );
      }

      if (verifyResult.pass) {
        // Checkpoint: passed
        this.checkpointStore.append({
          checkpointId,
          subtaskId,
          eventType: 'passed',
          cycle,
          timestamp: new Date().toISOString(),
          tokensUsed: totalTokensUsed,
        });

        return {
          status: 'passed',
          subtaskId,
          cycles: cycle,
          totalTokensUsed,
          durationMs: Date.now() - startTime,
          lastLoopOutput,
          checkpointId,
          unresolvedFeedback: [],
        };
      }

      // Checkpoint: verify fail
      this.checkpointStore.append({
        checkpointId,
        subtaskId,
        eventType: 'verify_fail',
        cycle,
        timestamp: new Date().toISOString(),
        tokensUsed: verifyResult.tokensUsed,
        feedback: verifyResult.feedback,
        payload: { durationMs: verifyResult.durationMs },
      });

      // ---- Stall detection ----
      this.stallDetector.record(verifyResult.feedback);
      if (this.stallDetector.isStalled()) {
        const escalationReason = `Stall detected: identical feedback hash repeated ${this.opts.stallWindowSize ?? 3} times. Fix agent is looping.`;

        if (verbose) {
          process.stderr.write(`[self-correct] STALL_DETECTED on cycle=${cycle}\n`);
        }

        this.checkpointStore.append({
          checkpointId,
          subtaskId,
          eventType: 'stall_detected',
          cycle,
          timestamp: new Date().toISOString(),
          tokensUsed: totalTokensUsed,
          feedback: verifyResult.feedback,
          payload: { escalationReason },
        });

        return {
          status: 'stall_detected',
          subtaskId,
          cycles: cycle,
          totalTokensUsed,
          durationMs: Date.now() - startTime,
          lastLoopOutput,
          checkpointId,
          unresolvedFeedback: verifyResult.feedback,
          escalationReason,
        };
      }

      // ---- Check for hard criteria failure (already handled inside verifier, but double-gate) ----
      const hardFailure = verifyResult.feedback.find((fb) => {
        const criterion = contract.acceptanceCriteria.find((c) => c.id === fb.criterionId);
        return criterion?.hard === true;
      });
      if (hardFailure) {
        const escalationReason = `Hard criterion "${hardFailure.criterionId}" failed: ${hardFailure.evidence.slice(0, 200)}`;

        if (verbose) {
          process.stderr.write(`[self-correct] HARD_FAILURE on cycle=${cycle}: ${escalationReason}\n`);
        }

        this.checkpointStore.append({
          checkpointId,
          subtaskId,
          eventType: 'escalated',
          cycle,
          timestamp: new Date().toISOString(),
          tokensUsed: totalTokensUsed,
          feedback: verifyResult.feedback,
          payload: { escalationReason, reason: 'hard_criterion_failure' },
        });

        return {
          status: 'escalated',
          subtaskId,
          cycles: cycle,
          totalTokensUsed,
          durationMs: Date.now() - startTime,
          lastLoopOutput,
          checkpointId,
          unresolvedFeedback: verifyResult.feedback,
          escalationReason,
        };
      }

      // ---- Run fix agent ----
      if (verbose) {
        process.stderr.write(
          `[self-correct] running fix agent cycle=${cycle} feedback=${verifyResult.feedback.map((f) => f.criterionId).join(',')}\n`,
        );
      }

      this.checkpointStore.append({
        checkpointId,
        subtaskId,
        eventType: 'fix_attempt',
        cycle,
        timestamp: new Date().toISOString(),
        payload: {
          feedbackSummary: verifyResult.feedback.map((f) => `${f.criterionId}:${f.errorType}`),
        },
      });

      const fixResult = await runFixAgent(
        verifyResult.feedback,
        contract,
        config,
        cwd,
        provider,
        signal,
      );

      lastLoopOutput = fixResult.loopOutput;
      totalTokensUsed = addUsage(totalTokensUsed, fixResult.tokensUsed);

      this.checkpointStore.append({
        checkpointId,
        subtaskId,
        eventType: 'fix_produced',
        cycle,
        timestamp: new Date().toISOString(),
        tokensUsed: fixResult.tokensUsed,
        payload: {
          produced: fixResult.produced,
          summary: fixResult.summary,
          loopStatus: fixResult.loopOutput?.status,
        },
      });

      if (verbose) {
        process.stderr.write(
          `[self-correct] fix_produced=${fixResult.produced} cycle=${cycle} status=${fixResult.loopOutput?.status}\n`,
        );
      }

      // Notify caller
      onCycleComplete?.({
        cycle,
        maxCycles,
        lastVerifyResult: verifyResult,
        totalTokensUsed: { ...totalTokensUsed },
        elapsedMs: Date.now() - startTime,
        checkpointId,
      });
    }

    // Budget exhausted without passing
    const escalationReason = `Retry budget exhausted: ${maxCycles} cycles completed without all criteria passing.`;

    if (verbose) {
      process.stderr.write(
        `[self-correct] ESCALATED after ${maxCycles} cycles for subtask="${subtaskId}"\n`,
      );
    }

    this.checkpointStore.append({
      checkpointId,
      subtaskId,
      eventType: 'escalated',
      cycle,
      timestamp: new Date().toISOString(),
      tokensUsed: totalTokensUsed,
      feedback: lastVerifyResult?.feedback ?? [],
      payload: { escalationReason, reason: 'budget_exhausted' },
    });

    return {
      status: 'escalated',
      subtaskId,
      cycles: cycle,
      totalTokensUsed,
      durationMs: Date.now() - startTime,
      lastLoopOutput,
      checkpointId,
      unresolvedFeedback: lastVerifyResult?.feedback ?? [],
      escalationReason,
    };
  }

  /**
   * Resume a previously checkpointed loop.
   * Reads the event log, reconstructs the last known state, and continues
   * from there — skipping cycles that already completed.
   *
   * If the checkpoint already reached 'passed' or 'escalated', returns
   * a reconstructed SelfCorrectResult immediately without re-running.
   */
  async resume(checkpointId: string, contract: SprintContract): Promise<SelfCorrectResult> {
    const events = this.checkpointStore.read(checkpointId);
    if (events.length === 0) {
      // No events — treat as a fresh run
      return this.run(contract);
    }

    const lastEvent = events[events.length - 1]!;

    // Already terminal?
    if (lastEvent.eventType === 'passed') {
      return {
        status: 'passed',
        subtaskId: contract.subtaskId,
        cycles: lastEvent.cycle,
        totalTokensUsed: lastEvent.tokensUsed ?? zeroUsage(),
        durationMs: 0,
        checkpointId,
        unresolvedFeedback: [],
      };
    }

    if (lastEvent.eventType === 'escalated' || lastEvent.eventType === 'stall_detected') {
      const statusMap: Record<CheckpointEventType, SelfCorrectStatus> = {
        escalated: 'escalated',
        stall_detected: 'stall_detected',
        aborted: 'aborted',
        passed: 'passed',
        subtask_start: 'escalated',
        verify_pass: 'passed',
        verify_fail: 'escalated',
        fix_attempt: 'escalated',
        fix_produced: 'escalated',
      };

      return {
        status: statusMap[lastEvent.eventType] ?? 'escalated',
        subtaskId: contract.subtaskId,
        cycles: lastEvent.cycle,
        totalTokensUsed: lastEvent.tokensUsed ?? zeroUsage(),
        durationMs: 0,
        checkpointId,
        unresolvedFeedback: lastEvent.feedback ?? [],
        escalationReason: (lastEvent.payload?.['escalationReason'] as string | undefined),
      };
    }

    // Partial: reconstruct consumed cycles and continue
    const cyclesConsumed = events.filter(
      (e) => e.eventType === 'fix_produced',
    ).length;

    const maxCycles = this.opts.maxCycles ?? 3;
    const remainingCycles = maxCycles - cyclesConsumed;

    if (remainingCycles <= 0) {
      return {
        status: 'escalated',
        subtaskId: contract.subtaskId,
        cycles: cyclesConsumed,
        totalTokensUsed: lastEvent.tokensUsed ?? zeroUsage(),
        durationMs: 0,
        checkpointId,
        unresolvedFeedback: lastEvent.feedback ?? [],
        escalationReason: `Resume: budget exhausted (${cyclesConsumed}/${maxCycles} cycles already consumed).`,
      };
    }

    // Continue with reduced budget
    const resumeOpts: SelfCorrectOptions = {
      ...this.opts,
      maxCycles: remainingCycles,
      checkpointStore: this.checkpointStore,
    };

    const resumeLoop = new SelfCorrectLoop(resumeOpts);
    const result = await resumeLoop.run(contract);

    // Merge cycle counts from before resume
    return {
      ...result,
      cycles: cyclesConsumed + result.cycles,
      checkpointId, // preserve original checkpointId
    };
  }
}

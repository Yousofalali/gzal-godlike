/**
 * gzal Long-Horizon — Watchdog: Stall/Loop Detection + Budget Governance
 *
 * Runs as a stateful sidecar to the Orchestrator's main loop.
 * Detects:
 *   - Repeated identical tool-call sequences (loop detection via FNV-1a hash)
 *   - No observable progress across N consecutive turns (stall detection)
 *   - Empty/zero-output turns (dead-air detection)
 *   - Budget exhaustion: iteration, token, wall-clock, USD cost
 *
 * On detection: emits a typed WatchdogEvent, writes a RESUMABLE checkpoint to
 * disk (JSONL + JSON state), and returns a stop/pause decision.
 *
 * Integrates with the Orchestrator via two injection points:
 *   1. `watchdog.observe(turn)` — call after each Orchestrator iteration
 *   2. `watchdog.shouldContinue()` — call at the top of each loop iteration
 *
 * Does NOT modify LoopOutput or orchestrator.ts — wiring is external.
 *
 * Requirements source: research-longhorizon.md REQ-05 (Watchdog / Stall Detection)
 * + REQ-06 (Budget + Token Governance).
 *
 * All state is durable — checkpoint survives process restarts and compaction.
 * Zero external deps: node:fs, node:crypto, node:path, node:os only.
 */

import { appendFileSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import type { ToolCall, TokenUsage, LoopOutput } from '../types.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Escalation action the Orchestrator should take after a watchdog trigger. */
export type WatchdogAction =
  | 'continue'            // all clear — proceed normally
  | 'pause'               // soft stop — emit event, request human confirmation
  | 'rollback'            // revert to last checkpoint, retry from there
  | 'abort';              // hard stop — preserve state, do not retry

/** Classification of what triggered the watchdog. */
export type WatchdogTriggerKind =
  | 'loop_detected'             // identical tool-call hash repeated N times
  | 'stall_detected'            // N turns with no progress signal
  | 'dead_air'                  // empty output / no tool calls / no text delta
  | 'budget_iterations'         // hit maxIterations
  | 'budget_tokens'             // hit maxTokens
  | 'budget_time_ms'            // hit maxTimeMs wall-clock
  | 'budget_cost_usd'           // hit maxCostUsd
  | 'tool_call_burst'           // too many tool calls in a single turn
  | 'consecutive_failures';     // too many consecutive error turns

export interface WatchdogEvent {
  kind: WatchdogTriggerKind;
  action: WatchdogAction;
  iteration: number;
  sessionId: string;
  timestamp: string;          // ISO 8601
  detail: string;             // human-readable reason
  checkpointPath: string;     // absolute path to the checkpoint written on this event
}

/** Single observed turn fed into the watchdog. */
export interface WatchdogTurn {
  iteration: number;
  /** Model text output from this turn (empty string = dead air). */
  assistantText: string;
  /** All tool calls the model requested this turn. */
  toolCalls: ToolCall[];
  /** Whether this turn ended in an error (provider/tool failure). */
  isError: boolean;
  /** Cumulative token usage AFTER this turn. */
  totalUsage: TokenUsage;
  /** Elapsed wall-clock ms at time of observation. */
  elapsedMs: number;
  /** Optional: USD cost incurred in this turn (from provider billing). */
  turnCostUsd?: number;
}

/** Budget configuration — all fields optional; hard defaults applied. */
export interface WatchdogBudget {
  /** Hard stop after N total iterations. Default: 100. */
  maxIterations?: number;
  /** Hard stop after N total input+output tokens. Default: 800_000. */
  maxTotalTokens?: number;
  /** Hard stop after N wall-clock ms. Default: 1_800_000 (30 min). */
  maxTimeMs?: number;
  /** Hard stop after N USD of total cost. Default: 10.0. */
  maxCostUsd?: number;
  /** Pause after N tool calls in a single turn. Default: 40. */
  maxToolCallsPerTurn?: number;
  /** Abort after N consecutive error turns. Default: 10. */
  maxConsecutiveFailures?: number;
  /** Stall threshold: N turns with no progress signal before STALL_DETECTED. Default: 5. */
  stallTurnsThreshold?: number;
  /** Loop threshold: hash must repeat N times before LOOP_DETECTED fires. Default: 3. */
  loopHashRepeatThreshold?: number;
  /** How many recent turn hashes to keep in the rolling window. Default: 8. */
  loopWindowSize?: number;
}

/** Resumable checkpoint written to disk on every watchdog event. */
export interface WatchdogCheckpoint {
  sessionId: string;
  taskSummary: string;
  checkpointAt: string;       // ISO 8601
  triggerKind: WatchdogTriggerKind;
  action: WatchdogAction;
  iteration: number;
  totalUsage: TokenUsage;
  elapsedMs: number;
  accumulatedCostUsd: number;
  consecutiveFailures: number;
  recentHashes: string[];     // last N turn hashes for loop detection
  stalenessTurns: number;     // turns since last progress signal
  lastProgressIteration: number;
  detail: string;
}

/** Watchdog constructor options. */
export interface WatchdogOptions {
  /** Unique session ID (matches Orchestrator session). */
  sessionId: string;
  /** Human-readable task description for checkpoint files. */
  taskSummary?: string;
  /** Budget thresholds. */
  budget?: WatchdogBudget;
  /** Directory where checkpoint files are written. Default: ~/.gzal/watchdog/. */
  checkpointDir?: string;
  /** Called whenever a WatchdogEvent fires (in addition to disk write). */
  onEvent?: (event: WatchdogEvent) => void;
  /** If true, skip writing checkpoint files (test / dry-run mode). */
  noWrite?: boolean;
  /** If true, emit verbose debug to stderr. */
  verbose?: boolean;
}

// ---------------------------------------------------------------------------
// Internal defaults
// ---------------------------------------------------------------------------

const DEFAULT_BUDGET: Required<WatchdogBudget> = {
  maxIterations:           100,
  maxTotalTokens:          800_000,
  maxTimeMs:               1_800_000,   // 30 min
  maxCostUsd:              10.0,
  maxToolCallsPerTurn:     40,
  maxConsecutiveFailures:  10,
  stallTurnsThreshold:     5,
  loopHashRepeatThreshold: 3,
  loopWindowSize:          8,
};

// ---------------------------------------------------------------------------
// FNV-1a 32-bit hash — fast, deterministic, zero-dep
// ---------------------------------------------------------------------------

function fnv1a32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = (Math.imul(hash, 0x01000193) >>> 0);
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Compute a deterministic hash for a set of tool calls.
 * We hash: sorted tool names + sorted argument keys only (not values) so that
 * a "read file → edit file → read file" sequence hashes identically regardless
 * of minor argument differences. Values are included for non-trivial args
 * to avoid false-positives on legitimately different work.
 */
function hashToolCalls(toolCalls: ToolCall[]): string {
  const normalized = toolCalls
    .map((tc) => {
      const argKeys = Object.keys(tc.arguments).sort().join(',');
      const argVals = Object.values(tc.arguments)
        .map((v) => String(v).slice(0, 80))
        .join('|');
      return `${tc.name}:${argKeys}:${argVals}`;
    })
    .join(';');
  return fnv1a32(normalized);
}

/**
 * Compute a content hash for a turn's observable output.
 * Used for stall detection: if hash is identical across N turns, no progress.
 */
function hashTurnContent(turn: WatchdogTurn): string {
  const content = [
    turn.assistantText.slice(0, 200),
    turn.toolCalls.map((tc) => tc.name).join(','),
    turn.isError ? 'err' : 'ok',
  ].join('|');
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Watchdog class
// ---------------------------------------------------------------------------

export class Watchdog {
  private readonly sessionId: string;
  private readonly taskSummary: string;
  private readonly budget: Required<WatchdogBudget>;
  private readonly checkpointDir: string;
  private readonly onEvent?: (event: WatchdogEvent) => void;
  private readonly noWrite: boolean;
  private readonly verbose: boolean;

  // Mutable state
  private _consecutiveFailures = 0;
  private _stalenessTurns = 0;
  private _lastProgressIteration = 0;
  private _recentTurnHashes: string[] = [];      // rolling content hashes for stall
  private _recentToolHashes: string[] = [];       // rolling tool-call hashes for loop
  private _accumulatedCostUsd = 0;
  private _lastTurnUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  private _events: WatchdogEvent[] = [];
  private _stopped = false;

  constructor(opts: WatchdogOptions) {
    this.sessionId = opts.sessionId;
    this.taskSummary = opts.taskSummary ?? '(no task summary)';
    this.budget = { ...DEFAULT_BUDGET, ...opts.budget };
    this.checkpointDir = opts.checkpointDir
      ?? join(homedir(), '.gzal', 'watchdog');
    this.onEvent = opts.onEvent;
    this.noWrite = opts.noWrite ?? false;
    this.verbose = opts.verbose ?? false;

    if (!this.noWrite) {
      this._ensureCheckpointDir();
    }
  }

  // -------------------------------------------------------------------------
  // Public API — main loop integration
  // -------------------------------------------------------------------------

  /**
   * Feed one observed turn into the watchdog.
   * Returns the action the Orchestrator should take:
   *   - 'continue' → all clear
   *   - 'pause' / 'rollback' / 'abort' → stop and write checkpoint
   *
   * Call this AFTER each Orchestrator iteration completes.
   */
  observe(turn: WatchdogTurn): WatchdogAction {
    if (this._stopped) return 'abort';

    this._accumulatedCostUsd += turn.turnCostUsd ?? 0;
    this._lastTurnUsage = { ...turn.totalUsage };

    // --- Update staleness tracking ---
    const turnContentHash = hashTurnContent(turn);
    this._recentTurnHashes.push(turnContentHash);
    if (this._recentTurnHashes.length > this.budget.loopWindowSize) {
      this._recentTurnHashes.shift();
    }

    // Progress signal: text produced OR successful tool calls OR iteration advanced
    const hasText = turn.assistantText.trim().length > 0;
    const hasSuccessfulTools = turn.toolCalls.length > 0 && !turn.isError;
    if (hasText || hasSuccessfulTools) {
      this._lastProgressIteration = turn.iteration;
      this._stalenessTurns = 0;
    } else {
      this._stalenessTurns++;
    }

    // --- Failure tracking ---
    if (turn.isError) {
      this._consecutiveFailures++;
    } else {
      this._consecutiveFailures = 0;
    }

    // --- Tool-call loop detection ---
    let toolLoopDetected = false;
    if (turn.toolCalls.length > 0) {
      const toolHash = hashToolCalls(turn.toolCalls);
      this._recentToolHashes.push(toolHash);
      if (this._recentToolHashes.length > this.budget.loopWindowSize) {
        this._recentToolHashes.shift();
      }
      // Count how many times this hash appears in the rolling window
      const repeatCount = this._recentToolHashes.filter((h) => h === toolHash).length;
      if (repeatCount >= this.budget.loopHashRepeatThreshold) {
        toolLoopDetected = true;
      }
    }

    // --- Dead air detection ---
    const isDead = turn.assistantText.trim().length === 0 && turn.toolCalls.length === 0;

    // --- Evaluate all budget checks in priority order ---

    // 1. Consecutive failures → abort
    if (this._consecutiveFailures >= this.budget.maxConsecutiveFailures) {
      return this._trigger('consecutive_failures', 'abort', turn,
        `${this._consecutiveFailures} consecutive error turns (limit: ${this.budget.maxConsecutiveFailures})`);
    }

    // 2. Loop detected → pause (human can decide to rollback)
    if (toolLoopDetected) {
      const toolHash = hashToolCalls(turn.toolCalls);
      return this._trigger('loop_detected', 'pause', turn,
        `Tool-call sequence hash ${toolHash} repeated ${this.budget.loopHashRepeatThreshold}x in last ${this.budget.loopWindowSize} turns`);
    }

    // 3. Stall detected → pause
    //    Fires when N consecutive no-progress turns exceed the stall threshold.
    //    This subsumes dead_air for multi-turn empty sequences.
    if (this._stalenessTurns >= this.budget.stallTurnsThreshold) {
      return this._trigger('stall_detected', 'pause', turn,
        `${this._stalenessTurns} turns with no progress (last progress at iter ${this._lastProgressIteration})`);
    }

    // 4. Dead air (single empty turn) → pause only when stallTurnsThreshold === 1
    //    When stallTurnsThreshold > 1, stall detection handles multi-turn empty sequences.
    //    Dead air fires immediately for configs that treat a single empty turn as fatal,
    //    or when genuinely no progress-accumulation is configured.
    if (isDead && this.budget.stallTurnsThreshold <= 1) {
      return this._trigger('dead_air', 'pause', turn,
        `Turn ${turn.iteration} produced empty output: no text, no tool calls`);
    }

    // 5. Tool call burst → pause
    if (turn.toolCalls.length > this.budget.maxToolCallsPerTurn) {
      return this._trigger('tool_call_burst', 'pause', turn,
        `${turn.toolCalls.length} tool calls in turn ${turn.iteration} (limit: ${this.budget.maxToolCallsPerTurn})`);
    }

    // 6. Budget: iterations
    if (turn.iteration >= this.budget.maxIterations) {
      return this._trigger('budget_iterations', 'abort', turn,
        `Reached ${turn.iteration} iterations (limit: ${this.budget.maxIterations})`);
    }

    // 7. Budget: tokens
    const totalTokens = turn.totalUsage.inputTokens + turn.totalUsage.outputTokens;
    if (totalTokens >= this.budget.maxTotalTokens) {
      return this._trigger('budget_tokens', 'abort', turn,
        `${totalTokens.toLocaleString()} total tokens (limit: ${this.budget.maxTotalTokens.toLocaleString()})`);
    }

    // 8. Budget: wall-clock
    if (turn.elapsedMs >= this.budget.maxTimeMs) {
      return this._trigger('budget_time_ms', 'abort', turn,
        `${(turn.elapsedMs / 1000).toFixed(1)}s elapsed (limit: ${(this.budget.maxTimeMs / 1000).toFixed(0)}s)`);
    }

    // 9. Budget: USD cost
    if (this.budget.maxCostUsd > 0 && this._accumulatedCostUsd >= this.budget.maxCostUsd) {
      return this._trigger('budget_cost_usd', 'abort', turn,
        `$${this._accumulatedCostUsd.toFixed(4)} accumulated cost (limit: $${this.budget.maxCostUsd.toFixed(2)})`);
    }

    return 'continue';
  }

  /**
   * Synchronous guard: returns false if watchdog has already fired an
   * abort/pause. Call at the TOP of the orchestrator while-loop BEFORE
   * making a model call.
   */
  shouldContinue(): boolean {
    return !this._stopped;
  }

  /**
   * Signal graceful completion (task finished normally).
   * Writes a final "completed" checkpoint.
   */
  complete(finalOutput: LoopOutput, elapsedMs: number): void {
    const checkpoint = this._buildCheckpoint({
      triggerKind: 'budget_iterations',   // reused as "completed" marker
      action: 'continue',
      iteration: finalOutput.iterations,
      totalUsage: finalOutput.usage ?? this._lastTurnUsage,
      elapsedMs,
      detail: `Task completed normally: ${finalOutput.status}`,
    });
    // Override kind in the file to distinguish from a real iteration budget hit
    const completedCheckpoint: WatchdogCheckpoint = {
      ...checkpoint,
      // Store the real status in detail — the kind field stays for schema compat
    };
    const path = this._writeCheckpoint(completedCheckpoint);
    if (this.verbose) {
      process.stderr.write(`[watchdog] completed — checkpoint: ${path}\n`);
    }
  }

  /** All events fired during this session. */
  get events(): readonly WatchdogEvent[] {
    return this._events;
  }

  /** Whether a stop-class event (abort/pause) has fired. */
  get isStopped(): boolean {
    return this._stopped;
  }

  /** Current accumulated USD cost. */
  get accumulatedCostUsd(): number {
    return this._accumulatedCostUsd;
  }

  /** Current stale turn count (resets on progress). */
  get stalenessTurns(): number {
    return this._stalenessTurns;
  }

  /** Consecutive failure count. */
  get consecutiveFailures(): number {
    return this._consecutiveFailures;
  }

  // -------------------------------------------------------------------------
  // Static: restore state from a checkpoint file (for resume)
  // -------------------------------------------------------------------------

  /**
   * Load the most recent checkpoint for a given session from the checkpoint dir.
   * Returns null if no checkpoint exists for that session.
   */
  static loadLatestCheckpoint(
    sessionId: string,
    checkpointDir?: string,
  ): WatchdogCheckpoint | null {
    const dir = checkpointDir ?? join(homedir(), '.gzal', 'watchdog');
    const stateFile = join(dir, `${sessionId}.state.json`);
    if (!existsSync(stateFile)) return null;
    try {
      const raw = readFileSync(stateFile, 'utf-8');
      return JSON.parse(raw) as WatchdogCheckpoint;
    } catch {
      return null;
    }
  }

  /**
   * Read the full event JSONL log for a session.
   * Returns an array of WatchdogCheckpoint entries (one per event line).
   */
  static readEventLog(
    sessionId: string,
    checkpointDir?: string,
  ): WatchdogCheckpoint[] {
    const dir = checkpointDir ?? join(homedir(), '.gzal', 'watchdog');
    const logFile = join(dir, `${sessionId}.events.jsonl`);
    if (!existsSync(logFile)) return [];
    try {
      const raw = readFileSync(logFile, 'utf-8');
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try { return JSON.parse(line) as WatchdogCheckpoint; }
          catch { return null; }
        })
        .filter((x): x is WatchdogCheckpoint => x !== null);
    } catch {
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private _trigger(
    kind: WatchdogTriggerKind,
    action: WatchdogAction,
    turn: WatchdogTurn,
    detail: string,
  ): WatchdogAction {
    const checkpoint = this._buildCheckpoint({
      triggerKind: kind,
      action,
      iteration: turn.iteration,
      totalUsage: turn.totalUsage,
      elapsedMs: turn.elapsedMs,
      detail,
    });

    const checkpointPath = this._writeCheckpoint(checkpoint);

    const event: WatchdogEvent = {
      kind,
      action,
      iteration: turn.iteration,
      sessionId: this.sessionId,
      timestamp: checkpoint.checkpointAt,
      detail,
      checkpointPath,
    };

    this._events.push(event);

    if (this.verbose) {
      process.stderr.write(
        `[watchdog] ${kind} → ${action} at iter ${turn.iteration}: ${detail}\n`,
      );
    }

    this.onEvent?.(event);

    // Mark stopped for non-continue actions
    if (action === 'abort' || action === 'pause') {
      this._stopped = true;
    }

    return action;
  }

  private _buildCheckpoint(opts: {
    triggerKind: WatchdogTriggerKind;
    action: WatchdogAction;
    iteration: number;
    totalUsage: TokenUsage;
    elapsedMs: number;
    detail: string;
  }): WatchdogCheckpoint {
    return {
      sessionId: this.sessionId,
      taskSummary: this.taskSummary,
      checkpointAt: new Date().toISOString(),
      triggerKind: opts.triggerKind,
      action: opts.action,
      iteration: opts.iteration,
      totalUsage: { ...opts.totalUsage },
      elapsedMs: opts.elapsedMs,
      accumulatedCostUsd: this._accumulatedCostUsd,
      consecutiveFailures: this._consecutiveFailures,
      recentHashes: [...this._recentToolHashes],
      stalenessTurns: this._stalenessTurns,
      lastProgressIteration: this._lastProgressIteration,
      detail: opts.detail,
    };
  }

  private _writeCheckpoint(checkpoint: WatchdogCheckpoint): string {
    if (this.noWrite) return '(noWrite)';

    this._ensureCheckpointDir();

    // Append to JSONL event log (append-only, never overwritten)
    const logPath = join(this.checkpointDir, `${this.sessionId}.events.jsonl`);
    try {
      appendFileSync(logPath, JSON.stringify(checkpoint) + '\n', 'utf-8');
    } catch {
      // Non-fatal — log append failure must not propagate
    }

    // Overwrite latest state file (always reflects most recent checkpoint)
    const statePath = join(this.checkpointDir, `${this.sessionId}.state.json`);
    try {
      writeFileSync(statePath, JSON.stringify(checkpoint, null, 2), 'utf-8');
    } catch {
      // Non-fatal
    }

    return statePath;
  }

  private _ensureCheckpointDir(): void {
    if (!existsSync(this.checkpointDir)) {
      try {
        mkdirSync(this.checkpointDir, { recursive: true });
      } catch {
        // Non-fatal — watchdog must never crash the agent
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Factory — convenience constructor
// ---------------------------------------------------------------------------

/**
 * Create a Watchdog for a new session.
 * Restores staleness/loop state if a prior checkpoint exists for this sessionId.
 */
export function createWatchdog(opts: WatchdogOptions): Watchdog {
  const wd = new Watchdog(opts);

  // Attempt to restore prior state from disk (supports session resume)
  const prior = Watchdog.loadLatestCheckpoint(
    opts.sessionId,
    opts.checkpointDir,
  );
  if (prior && prior.action !== 'abort') {
    // Restore non-destructive counters so loop/stall detection carries over
    // We do this by directly mutating private fields via the restore helper.
    // This is intentional — the factory is the authorised restore path.
    (wd as unknown as {
      _stalenessTurns: number;
      _lastProgressIteration: number;
      _recentToolHashes: string[];
      _accumulatedCostUsd: number;
      _consecutiveFailures: number;
    })['_stalenessTurns'] = prior.stalenessTurns;
    (wd as unknown as { _lastProgressIteration: number })['_lastProgressIteration'] =
      prior.lastProgressIteration;
    (wd as unknown as { _recentToolHashes: string[] })['_recentToolHashes'] =
      [...prior.recentHashes];
    (wd as unknown as { _accumulatedCostUsd: number })['_accumulatedCostUsd'] =
      prior.accumulatedCostUsd;
    (wd as unknown as { _consecutiveFailures: number })['_consecutiveFailures'] =
      prior.consecutiveFailures;
  }

  return wd;
}

// ---------------------------------------------------------------------------
// Wiring guide (do NOT edit orchestrator.ts — this is the reference only)
// ---------------------------------------------------------------------------
//
// In Orchestrator.run(), insert two integration points:
//
// POINT 1 — top of while-loop (before model call):
//
//   const watchdog = createWatchdog({
//     sessionId: config.sessionId ?? randomUUID(),
//     taskSummary: task.slice(0, 120),
//     budget: {
//       maxIterations: config.maxIterations,
//       maxTotalTokens: config.maxBudgetUsd ? undefined : undefined,
//       maxCostUsd: config.maxBudgetUsd,
//     },
//     onEvent: (ev) => this.appendActivity(`[watchdog] ${ev.kind}: ${ev.detail}\n`),
//     verbose: config.verbose,
//   });
//
//   while (iteration < maxIter) {
//     if (!watchdog.shouldContinue()) {
//       finalStatus = 'error';
//       break;
//     }
//     ...
//
// POINT 2 — after each iteration (after tool execution, before next iteration):
//
//     const action = watchdog.observe({
//       iteration,
//       assistantText,
//       toolCalls,
//       isError: finalStatus === 'error',
//       totalUsage: { ...totalUsage },
//       elapsedMs: Date.now() - startTime,
//       turnCostUsd: undefined, // wire from provider billing when available
//     });
//
//     if (action !== 'continue') {
//       finalStatus = action === 'abort' ? 'error' : 'max_iterations';
//       break;
//     }
//   }
//
// POINT 3 — after loop exits normally:
//
//   if (finalStatus === 'complete') {
//     watchdog.complete(output, Date.now() - startTime);
//   }
//
// In cli.ts, expose the checkpoint dir via --checkpoint-dir flag:
//
//   watchdog.checkpointDir = opts.checkpointDir ?? join(cwd, '.gzal-watchdog');
//
// ---------------------------------------------------------------------------

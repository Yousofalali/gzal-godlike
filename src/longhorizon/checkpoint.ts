/**
 * gzal Long-Horizon — Durable Task Checkpointing + Resume
 *
 * REQ-01 (research-longhorizon.md): every sub-task boundary emits a checkpoint
 * before proceeding. Crash/disconnect/SIGINT leaves the task resumable.
 *
 * Storage: node:sqlite (Node 22.5+ built-in) with JSON fallback.
 * Location: ~/.gzal/checkpoints/<taskId>/
 *
 * Key design decisions:
 * - Append-only event log (never mutate past rows) — same model as Anthropic
 *   Managed Agents / Temporal durable execution.
 * - Full loop state persisted at every checkpoint: plan, completed steps,
 *   tool results, context summary, budget_spent, model.
 * - SIGINT + process.on('exit') hooks ensure the last in-flight state is
 *   flushed before the process dies.
 * - `gzal resume <taskId>` path: CheckpointManager.resume() reconstructs
 *   the last committed CheckpointState.
 *
 * CLI wiring (cli.ts):
 *   case 'resume': {
 *     const taskId = positional[0] ?? '';
 *     const { CheckpointManager } = await import('./longhorizon/checkpoint.js');
 *     const mgr = new CheckpointManager();
 *     await cmdResume(taskId, config, cwd, mgr);
 *     break;
 *   }
 *
 * Orchestrator wiring (orchestrator.ts):
 *   const checkpoint = new CheckpointManager();
 *   await checkpoint.init(taskId);
 *   checkpoint.attachSignalHandlers();
 *   // ... inside the iteration loop:
 *   await checkpoint.save({ plan, completedSteps, toolResults, contextSummary, budgetSpent, model, iteration });
 *   // on complete:
 *   await checkpoint.markDone(output);
 */

import { mkdir, readdir, readFile } from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import type { LoopOutput, TokenUsage } from '../types.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** One planned sub-task in the decomposed plan. */
export interface PlanStep {
  id: string;
  description: string;
  /** Acceptance criteria array — immutable once set. */
  acceptanceCriteria: string[];
  /** false = not yet validated by evaluator. */
  passes: boolean;
  /** IDs of steps that must complete before this one. */
  blockedBy: string[];
}

/** A recorded tool call result — trimmed to ≤2K chars to avoid context bloat. */
export interface ToolResultSnapshot {
  toolCallId: string;
  toolName: string;
  /** Truncated to 2000 chars. */
  contentSnippet: string;
  isError: boolean;
  timestamp: string;
}

/** The full loop state persisted at every checkpoint interval. */
export interface CheckpointState {
  /** Monotonically increasing iteration counter from the orchestrator. */
  iteration: number;
  /** Decomposed plan as JSON feature list (immutable spec per REQ-03). */
  plan: PlanStep[];
  /** Steps that have been completed and validated. */
  completedStepIds: string[];
  /** Most recent N tool results (capped at maxToolResults). */
  toolResults: ToolResultSnapshot[];
  /** Compacted prose summary of context — what to carry forward. */
  contextSummary: string;
  /** Cumulative token spend at this checkpoint. */
  budgetSpent: TokenUsage;
  /** Model that produced this state. */
  model: string;
  /** ISO 8601. */
  savedAt: string;
  /** Files modified since task start. */
  filesModified: string[];
  /** Any watchdog events emitted so far. */
  watchdogEvents: WatchdogEvent[];
}

/** Lightweight watchdog event embedded in checkpoint state. */
export interface WatchdogEvent {
  type:
    | 'WATCHDOG_PAUSE'
    | 'STALL_DETECTED'
    | 'LOOP_DETECTED'
    | 'BUDGET_EXHAUSTED'
    | 'SPEC_TAMPER_ATTEMPT'
    | 'ABORT';
  iteration: number;
  detail: string;
  timestamp: string;
}

/** Durable event log entry — append-only. */
export interface CheckpointEvent {
  id: string;
  taskId: string;
  eventType:
    | 'task_start'
    | 'checkpoint'
    | 'task_complete'
    | 'task_error'
    | 'watchdog';
  iteration: number;
  payload: CheckpointState | LoopOutput | WatchdogEvent;
  timestamp: string;
}

/** Metadata record for a task — summary for listing. */
export interface TaskRecord {
  taskId: string;
  taskDescription: string;
  status: 'running' | 'complete' | 'error' | 'aborted';
  createdAt: string;
  updatedAt: string;
  totalIterations: number;
  model: string;
  budgetSpent: TokenUsage;
  /** SHA-256 of last checkpoint for integrity verification. */
  checksum: string;
}

// ---------------------------------------------------------------------------
// Internal SQLite type alias (same pattern as session.ts / memory/store.ts)
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SQLiteDB = any;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_CHECKPOINT_EVERY_N = 5;
const MAX_TOOL_RESULTS_IN_CHECKPOINT = 20;
const MAX_CONTEXT_SUMMARY_CHARS = 4000;
const TOOL_RESULT_SNIPPET_CHARS = 2000;

// ---------------------------------------------------------------------------
// SQLite bootstrap — async, same pattern as session.ts / memory/store.ts
// ---------------------------------------------------------------------------

async function openSQLite(dbPath: string): Promise<SQLiteDB | null> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);

    db.exec(`
      CREATE TABLE IF NOT EXISTS task_records (
        task_id         TEXT PRIMARY KEY,
        description     TEXT NOT NULL DEFAULT '',
        status          TEXT NOT NULL DEFAULT 'running',
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        total_iterations INTEGER NOT NULL DEFAULT 0,
        model           TEXT NOT NULL DEFAULT '',
        budget_in       INTEGER NOT NULL DEFAULT 0,
        budget_out      INTEGER NOT NULL DEFAULT 0,
        budget_cache_r  INTEGER NOT NULL DEFAULT 0,
        budget_cache_w  INTEGER NOT NULL DEFAULT 0,
        checksum        TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_task_updated ON task_records(updated_at DESC);

      CREATE TABLE IF NOT EXISTS checkpoint_events (
        id          TEXT PRIMARY KEY,
        task_id     TEXT NOT NULL,
        event_type  TEXT NOT NULL,
        iteration   INTEGER NOT NULL DEFAULT 0,
        payload     TEXT NOT NULL,
        timestamp   TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES task_records(task_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_evt_task ON checkpoint_events(task_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_evt_type ON checkpoint_events(event_type);
    `);

    return db;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Checksum helper
// ---------------------------------------------------------------------------

function checksumState(state: CheckpointState): string {
  return createHash('sha256')
    .update(JSON.stringify(state))
    .digest('hex')
    .slice(0, 16);
}

// ---------------------------------------------------------------------------
// CheckpointManager
// ---------------------------------------------------------------------------

export interface CheckpointManagerOptions {
  /** Override base directory (default: ~/.gzal/checkpoints). */
  checkpointsDir?: string;
  /** Persist state every N iterations (default: 5). */
  checkpointEveryN?: number;
  /** Maximum tool results to keep in each checkpoint (default: 20). */
  maxToolResults?: number;
}

export class CheckpointManager {
  private readonly checkpointsDir: string;
  private readonly checkpointEveryN: number;
  private readonly maxToolResults: number;

  private taskId: string | null = null;
  private taskDir: string | null = null;
  private db: SQLiteDB | null = null;

  /** Current in-memory state — kept in sync on every save(). */
  private state: CheckpointState | null = null;

  /** Signal handler cleanup refs. */
  private _signalHandlers: Array<[NodeJS.Signals, () => void]> = [];

  constructor(opts: CheckpointManagerOptions = {}) {
    this.checkpointsDir =
      opts.checkpointsDir ?? join(homedir(), '.gzal', 'checkpoints');
    this.checkpointEveryN = opts.checkpointEveryN ?? DEFAULT_CHECKPOINT_EVERY_N;
    this.maxToolResults = opts.maxToolResults ?? MAX_TOOL_RESULTS_IN_CHECKPOINT;
  }

  // -------------------------------------------------------------------------
  // init — call before the first iteration
  // -------------------------------------------------------------------------

  /**
   * Initialize for a new task. Creates the task directory, opens SQLite,
   * writes a `task_start` event.
   *
   * @param taskId       Stable identifier — used for `gzal resume <taskId>`.
   * @param description  Human-readable task description.
   * @param model        Model being used.
   * @param plan         Initial decomposed plan (may be empty []).
   */
  async init(
    taskId: string,
    description: string,
    model: string,
    plan: PlanStep[] = [],
  ): Promise<void> {
    // Close any previously-open DB before reassigning (Windows file lock)
    this.close();

    this.taskId = taskId;
    this.taskDir = join(this.checkpointsDir, taskId);

    if (!existsSync(this.taskDir)) {
      mkdirSync(this.taskDir, { recursive: true });
    }

    const dbPath = join(this.taskDir, 'checkpoint.db');
    this.db = await openSQLite(dbPath);

    const now = new Date().toISOString();

    // Insert task record (idempotent — skip if already exists for resume)
    if (this.db) {
      const existing = this.db
        .prepare('SELECT task_id FROM task_records WHERE task_id = ?')
        .get(taskId) as { task_id: string } | undefined;

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO task_records
               (task_id, description, status, created_at, updated_at, total_iterations, model,
                budget_in, budget_out, budget_cache_r, budget_cache_w, checksum)
             VALUES (?, ?, 'running', ?, ?, 0, ?, 0, 0, 0, 0, '')`,
          )
          .run(taskId, description, now, now, model);
      }
    }

    // Initialize state
    this.state = {
      iteration: 0,
      plan,
      completedStepIds: [],
      toolResults: [],
      contextSummary: '',
      budgetSpent: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model,
      savedAt: now,
      filesModified: [],
      watchdogEvents: [],
    };

    // Emit task_start event
    await this._appendEvent({
      id: randomUUID(),
      taskId,
      eventType: 'task_start',
      iteration: 0,
      payload: this.state,
      timestamp: now,
    });
  }

  // -------------------------------------------------------------------------
  // save — persist current loop state
  // -------------------------------------------------------------------------

  /**
   * Persist the current loop state. Call at every iteration; the manager
   * decides whether to write based on `checkpointEveryN` OR always writes
   * if `force = true`.
   *
   * @param update  Partial state to merge into current checkpoint.
   * @param force   Always write, ignoring the N-iteration cadence.
   */
  async save(
    update: Partial<
      Omit<CheckpointState, 'savedAt' | 'iteration'>
    > & { iteration: number },
    force = false,
  ): Promise<void> {
    if (!this.taskId || !this.state) {
      throw new Error('CheckpointManager.save() called before init()');
    }

    // Merge update into current state
    const toolResults = update.toolResults ?? this.state.toolResults;
    const trimmedToolResults = toolResults
      .slice(-this.maxToolResults)
      .map((r) => ({
        ...r,
        contentSnippet: r.contentSnippet.slice(0, TOOL_RESULT_SNIPPET_CHARS),
      }));

    const contextSummary = (
      update.contextSummary ?? this.state.contextSummary
    ).slice(0, MAX_CONTEXT_SUMMARY_CHARS);

    this.state = {
      ...this.state,
      ...update,
      toolResults: trimmedToolResults,
      contextSummary,
      savedAt: new Date().toISOString(),
    };

    // Checkpoint on interval OR when forced (stop signal / SIGINT)
    const shouldWrite =
      force || this.state.iteration % this.checkpointEveryN === 0;

    if (!shouldWrite) return;

    const checksum = checksumState(this.state);

    await this._appendEvent({
      id: randomUUID(),
      taskId: this.taskId,
      eventType: 'checkpoint',
      iteration: this.state.iteration,
      payload: this.state,
      timestamp: this.state.savedAt,
    });

    // Update task_records summary
    if (this.db) {
      this.db
        .prepare(
          `UPDATE task_records
           SET status='running', updated_at=?, total_iterations=?, model=?,
               budget_in=?, budget_out=?, budget_cache_r=?, budget_cache_w=?, checksum=?
           WHERE task_id=?`,
        )
        .run(
          this.state.savedAt,
          this.state.iteration,
          this.state.model,
          this.state.budgetSpent.inputTokens,
          this.state.budgetSpent.outputTokens,
          this.state.budgetSpent.cacheReadTokens ?? 0,
          this.state.budgetSpent.cacheWriteTokens ?? 0,
          checksum,
          this.taskId,
        );
    }
  }

  // -------------------------------------------------------------------------
  // markDone — write final task_complete event
  // -------------------------------------------------------------------------

  async markDone(output: LoopOutput): Promise<void> {
    if (!this.taskId || !this.state) return;

    // Force-flush current state first
    await this.save({ iteration: this.state.iteration }, true);

    const now = new Date().toISOString();

    await this._appendEvent({
      id: randomUUID(),
      taskId: this.taskId,
      eventType: output.status === 'complete' ? 'task_complete' : 'task_error',
      iteration: this.state.iteration,
      payload: output,
      timestamp: now,
    });

    const finalStatus =
      output.status === 'complete' ? 'complete' : 'error';

    if (this.db) {
      this.db
        .prepare(
          `UPDATE task_records
           SET status=?, updated_at=?, total_iterations=?
           WHERE task_id=?`,
        )
        .run(finalStatus, now, output.iterations, this.taskId);
    }

    this._removeSignalHandlers();
  }

  // -------------------------------------------------------------------------
  // resume — reconstruct last committed CheckpointState
  // -------------------------------------------------------------------------

  /**
   * Load the last committed checkpoint for `taskId`.
   * Returns null if the task has no checkpoints (never ran or was deleted).
   *
   * CLI path:  `gzal resume <taskId>`
   * Orchestrator path: call resume() → pass returned state to init() as seed.
   */
  async resume(taskId: string): Promise<CheckpointState | null> {
    const taskDir = join(this.checkpointsDir, taskId);
    if (!existsSync(taskDir)) return null;

    // Open DB at the task's own path
    const dbPath = join(taskDir, 'checkpoint.db');
    const db = await openSQLite(dbPath);
    if (!db) return null;

    const row = db
      .prepare(
        `SELECT payload FROM checkpoint_events
         WHERE task_id = ? AND event_type = 'checkpoint'
         ORDER BY timestamp DESC LIMIT 1`,
      )
      .get(taskId) as { payload: string } | undefined;

    try {
      db.close();
    } catch { /* non-fatal */ }

    if (!row) return null;

    try {
      return JSON.parse(row.payload) as CheckpointState;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // getTaskRecord — current summary for a task
  // -------------------------------------------------------------------------

  async getTaskRecord(taskId: string): Promise<TaskRecord | null> {
    const taskDir = join(this.checkpointsDir, taskId);
    if (!existsSync(taskDir)) return null;

    const dbPath = join(taskDir, 'checkpoint.db');
    const db = await openSQLite(dbPath);
    if (!db) return null;

    const row = db
      .prepare('SELECT * FROM task_records WHERE task_id = ?')
      .get(taskId) as
      | {
          task_id: string;
          description: string;
          status: string;
          created_at: string;
          updated_at: string;
          total_iterations: number;
          model: string;
          budget_in: number;
          budget_out: number;
          budget_cache_r: number;
          budget_cache_w: number;
          checksum: string;
        }
      | undefined;

    try {
      db.close();
    } catch { /* non-fatal */ }

    if (!row) return null;

    return {
      taskId: row.task_id,
      taskDescription: row.description,
      status: row.status as TaskRecord['status'],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      totalIterations: row.total_iterations,
      model: row.model,
      budgetSpent: {
        inputTokens: row.budget_in,
        outputTokens: row.budget_out,
        cacheReadTokens: row.budget_cache_r,
        cacheWriteTokens: row.budget_cache_w,
      },
      checksum: row.checksum,
    };
  }

  // -------------------------------------------------------------------------
  // listTasks — enumerate all checkpointed tasks
  // -------------------------------------------------------------------------

  async listTasks(): Promise<TaskRecord[]> {
    if (!existsSync(this.checkpointsDir)) return [];

    const entries = await readdir(this.checkpointsDir, { withFileTypes: true });
    const records: TaskRecord[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rec = await this.getTaskRecord(entry.name);
      if (rec) records.push(rec);
    }

    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // -------------------------------------------------------------------------
  // getEvents — full event log for a task (for replay / audit)
  // -------------------------------------------------------------------------

  async getEvents(taskId: string): Promise<CheckpointEvent[]> {
    const taskDir = join(this.checkpointsDir, taskId);
    if (!existsSync(taskDir)) return [];

    const dbPath = join(taskDir, 'checkpoint.db');
    const db = await openSQLite(dbPath);
    if (!db) return [];

    const rows = db
      .prepare(
        `SELECT * FROM checkpoint_events WHERE task_id = ? ORDER BY timestamp ASC`,
      )
      .all(taskId) as Array<{
      id: string;
      task_id: string;
      event_type: string;
      iteration: number;
      payload: string;
      timestamp: string;
    }>;

    try {
      db.close();
    } catch { /* non-fatal */ }

    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      eventType: r.event_type as CheckpointEvent['eventType'],
      iteration: r.iteration,
      payload: JSON.parse(r.payload) as CheckpointState | LoopOutput | WatchdogEvent,
      timestamp: r.timestamp,
    }));
  }

  // -------------------------------------------------------------------------
  // emitWatchdog — record a watchdog event in-state + the event log
  // -------------------------------------------------------------------------

  async emitWatchdog(event: Omit<WatchdogEvent, 'timestamp'>): Promise<void> {
    if (!this.taskId || !this.state) return;

    const fullEvent: WatchdogEvent = {
      ...event,
      timestamp: new Date().toISOString(),
    };

    this.state.watchdogEvents = [...this.state.watchdogEvents, fullEvent];

    await this._appendEvent({
      id: randomUUID(),
      taskId: this.taskId,
      eventType: 'watchdog',
      iteration: event.iteration,
      payload: fullEvent,
      timestamp: fullEvent.timestamp,
    });
  }

  // -------------------------------------------------------------------------
  // deleteTask — remove all checkpoint data for a task
  // -------------------------------------------------------------------------

  async deleteTask(taskId: string): Promise<boolean> {
    const taskDir = join(this.checkpointsDir, taskId);
    if (!existsSync(taskDir)) return false;

    // Close DB connection if this is the current task (Windows file lock)
    if (this.taskId === taskId) {
      this.close();
      this.taskId = null;
      this.state = null;
      this.taskDir = null;
    }

    const { rm } = await import('node:fs/promises');
    await rm(taskDir, { recursive: true, force: true });
    return true;
  }

  // -------------------------------------------------------------------------
  // currentState — read-only snapshot of in-memory state
  // -------------------------------------------------------------------------

  get currentState(): CheckpointState | null {
    return this.state ? { ...this.state } : null;
  }

  get currentTaskId(): string | null {
    return this.taskId;
  }

  /**
   * Close the SQLite connection. Call when the manager is no longer needed
   * (e.g. in test teardown, or after markDone). Safe to call multiple times.
   */
  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Non-fatal
      }
      this.db = null;
    }
  }

  // -------------------------------------------------------------------------
  // attachSignalHandlers — flush on SIGINT / SIGTERM / process exit
  // -------------------------------------------------------------------------

  /**
   * Register signal handlers to force-flush the current state on crash/
   * disconnect/SIGINT. Call once after init(). Handlers are removed on
   * markDone().
   */
  attachSignalHandlers(): void {
    const flushSync = (): void => {
      if (!this.state || !this.taskId) return;
      // Best-effort sync flush — we're in a signal handler
      try {
        const now = new Date().toISOString();
        this.state.savedAt = now;
        const payload = JSON.stringify(this.state);
        if (this.db) {
          this.db
            .prepare(
              `INSERT INTO checkpoint_events (id, task_id, event_type, iteration, payload, timestamp)
               VALUES (?, ?, 'checkpoint', ?, ?, ?)`,
            )
            .run(randomUUID(), this.taskId, this.state.iteration, payload, now);

          this.db
            .prepare(
              `UPDATE task_records SET status='aborted', updated_at=? WHERE task_id=?`,
            )
            .run(now, this.taskId);
        }
      } catch {
        // Non-fatal in signal handler
      }
    };

    const sigintHandler = (): void => {
      flushSync();
      process.exit(130);
    };

    const sigtermHandler = (): void => {
      flushSync();
      process.exit(143);
    };

    const exitHandler = (): void => {
      flushSync();
    };

    process.on('SIGINT', sigintHandler);
    process.on('SIGTERM', sigtermHandler);
    process.on('exit', exitHandler);

    this._signalHandlers = [
      ['SIGINT', sigintHandler],
      ['SIGTERM', sigtermHandler],
    ];

    // Keep exit handler ref for removal
    (this as unknown as Record<string, unknown>)._exitHandler = exitHandler;
  }

  private _removeSignalHandlers(): void {
    for (const [sig, handler] of this._signalHandlers) {
      process.off(sig, handler);
    }
    this._signalHandlers = [];

    const exitHandler = (this as unknown as Record<string, unknown>)
      ._exitHandler as (() => void) | undefined;
    if (exitHandler) {
      process.off('exit', exitHandler);
    }
  }

  // -------------------------------------------------------------------------
  // Internal: _appendEvent
  // -------------------------------------------------------------------------

  private async _appendEvent(event: CheckpointEvent): Promise<void> {
    const payload = JSON.stringify(event.payload);

    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO checkpoint_events (id, task_id, event_type, iteration, payload, timestamp)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.id,
          event.taskId,
          event.eventType,
          event.iteration,
          payload,
          event.timestamp,
        );
      return;
    }

    // JSON fallback: write one event file per event
    if (this.taskDir) {
      const eventPath = join(
        this.taskDir,
        `event-${event.timestamp.replace(/[:.]/g, '-')}-${event.id.slice(0, 8)}.json`,
      );
      const { writeFile } = await import('node:fs/promises');
      await writeFile(eventPath, JSON.stringify(event, null, 2), 'utf-8');
    }
  }
}

// ---------------------------------------------------------------------------
// Static helpers — used by CLI resume command
// ---------------------------------------------------------------------------

/**
 * Resolve checkpoint directory for a given taskId.
 * Used by CLI to show the path before loading.
 */
export function checkpointDir(
  taskId: string,
  baseDir?: string,
): string {
  const base = baseDir ?? join(homedir(), '.gzal', 'checkpoints');
  return join(base, taskId);
}

/**
 * Quick existence check — does a checkpoint exist for this taskId?
 */
export function checkpointExists(taskId: string, baseDir?: string): boolean {
  return existsSync(checkpointDir(taskId, baseDir));
}

/**
 * Utility: generate a stable taskId from a task description + timestamp.
 * Format: <12-char desc slug>-<8-char uuid fragment>
 */
export function generateTaskId(description: string): string {
  const slug = description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 12);
  return `${slug}-${randomUUID().slice(0, 8)}`;
}

/**
 * Trim a tool result content to the safe snippet size.
 * Call before constructing a ToolResultSnapshot.
 */
export function snipToolResult(content: string): string {
  return content.slice(0, TOOL_RESULT_SNIPPET_CHARS);
}

// ---------------------------------------------------------------------------
// Module-level singleton for CLI convenience
// ---------------------------------------------------------------------------

let _manager: CheckpointManager | null = null;

/**
 * Get or create the module-level CheckpointManager singleton.
 * CLI + Orchestrator use this; tests instantiate directly.
 */
export function getCheckpointManager(
  opts?: CheckpointManagerOptions,
): CheckpointManager {
  if (!_manager) {
    _manager = new CheckpointManager(opts);
  }
  return _manager;
}

/**
 * Reset the singleton — for tests only.
 */
export function _resetCheckpointManagerSingleton(): void {
  _manager = null;
}

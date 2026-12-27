/**
 * gzal orchestration — parallel fanout.
 *
 * Launches N agent tasks concurrently via the ACP bus, collects their
 * LoopOutput results, and returns an aggregated FanoutResult.
 *
 * Wraps AgentBus.spawn() with:
 *   - bounded concurrency (maxConcurrent, default 8)
 *   - per-agent timeout (timeoutMs, default 5 min)
 *   - AbortSignal propagation
 *   - progress callback per-completion
 *   - aggregated result: allComplete, failCount, results[]
 *
 * CLI surface: `gzal fanout`
 *
 * Design note:
 *   For git-worktree-isolated fanout (each agent in its own CWD checkout),
 *   use WorktreeDispatcher from ../worktree.ts instead — it handles git
 *   worktree add/remove lifecycle.
 *
 *   FanoutDispatcher is for tasks that share the same CWD (e.g., non-git
 *   repos, read-only analysis, concurrent API calls, distributed coding tasks
 *   where file isolation is handled by the tasks themselves).
 */

import { EventEmitter } from 'node:events';
import type { GzalConfig } from '../config.js';
import type { LoopOutput } from '../types.js';
import { AgentBus } from '../acp/bus.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface FanoutTask {
  /** Task description sent to the child agent. */
  task: string;
  /** CWD override for this specific task. Defaults to the fanout rootCwd. */
  cwd?: string;
  /** Model override — defaults to config.model. */
  model?: string;
  /** Max iterations for this task — defaults to config.maxIterations. */
  maxIterations?: number;
  /** Optional human-readable label for progress reporting. */
  label?: string;
}

export interface FanoutTaskResult {
  index: number;
  label: string;
  task: string;
  output: LoopOutput;
  durationMs: number;
}

export interface FanoutResult {
  results: FanoutTaskResult[];
  allComplete: boolean;
  failCount: number;
  totalIterations: number;
  totalDurationMs: number;
}

export interface FanoutDispatcherOptions {
  /** Loaded gzal config. */
  config: GzalConfig;
  /** Default CWD for child agents. */
  cwd: string;
  /** Maximum simultaneous running agents. Default: 8. */
  maxConcurrent?: number;
  /** Per-agent timeout in ms. Default: 300_000 (5 min). */
  timeoutMs?: number;
  /** Called each time an agent completes. */
  onTaskComplete?: (result: FanoutTaskResult, completed: number, total: number) => void;
  /** Called when an agent starts. */
  onTaskStart?: (index: number, label: string, total: number) => void;
  /** AbortSignal — cancels pending tasks (in-flight tasks still run to completion). */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// FanoutDispatcher
// ---------------------------------------------------------------------------

/**
 * Dispatches a list of tasks to child agents in parallel with bounded concurrency.
 *
 * @example
 * const dispatcher = new FanoutDispatcher({ config, cwd, maxConcurrent: 4 });
 * const result = await dispatcher.run([
 *   { task: 'analyze authentication module', label: 'auth-analysis' },
 *   { task: 'analyze database schema', label: 'db-analysis' },
 *   { task: 'analyze API surface', label: 'api-analysis' },
 * ]);
 */
export class FanoutDispatcher extends EventEmitter {
  private readonly opts: FanoutDispatcherOptions;
  private readonly bus: AgentBus;

  constructor(opts: FanoutDispatcherOptions) {
    super();
    this.opts = opts;
    this.bus = new AgentBus({
      config: opts.config,
      cwd: opts.cwd,
      maxConcurrent: opts.maxConcurrent ?? 8,
    });
  }

  /**
   * Run all tasks with bounded concurrency.
   * Returns only after ALL tasks have settled (complete or error).
   */
  async run(tasks: FanoutTask[]): Promise<FanoutResult> {
    if (tasks.length === 0) {
      return {
        results: [],
        allComplete: true,
        failCount: 0,
        totalIterations: 0,
        totalDurationMs: 0,
      };
    }

    const startTime = Date.now();
    const maxConcurrent = this.opts.maxConcurrent ?? 8;
    const timeoutMs = this.opts.timeoutMs ?? 300_000;
    const total = tasks.length;

    const results: FanoutTaskResult[] = new Array(total);
    let completedCount = 0;
    let index = 0;

    // Bounded worker pool: up to maxConcurrent workers, each pulling from
    // the task queue until empty
    const runNext = async (): Promise<void> => {
      while (index < total) {
        if (this.opts.signal?.aborted) break;

        const taskIndex = index++;
        const fanoutTask = tasks[taskIndex];
        if (!fanoutTask) continue;

        const label = fanoutTask.label ?? `task-${taskIndex + 1}`;
        const spawnCwd = fanoutTask.cwd ?? this.opts.cwd;

        this.opts.onTaskStart?.(taskIndex, label, total);
        this.emit('taskStart', { index: taskIndex, label, total });

        const taskStart = Date.now();

        // Build timeout signal for this task
        const taskController = new AbortController();
        const timer = setTimeout(() => taskController.abort(), timeoutMs);

        // Merge parent signal with task timeout
        if (this.opts.signal) {
          this.opts.signal.addEventListener('abort', () => taskController.abort(), { once: true });
        }

        let output: LoopOutput;
        try {
          output = await this.bus.spawn({
            task: fanoutTask.task,
            cwd: spawnCwd,
            config: {
              ...(fanoutTask.model ? { model: fanoutTask.model } : {}),
              ...(fanoutTask.maxIterations !== undefined
                ? { maxIterations: fanoutTask.maxIterations }
                : {}),
            },
            signal: taskController.signal,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          output = {
            status: 'error',
            summary: `Fanout task threw: ${msg}`,
            iterations: 0,
            model: this.opts.config.model,
          };
        } finally {
          clearTimeout(timer);
        }

        const result: FanoutTaskResult = {
          index: taskIndex,
          label,
          task: fanoutTask.task,
          output,
          durationMs: Date.now() - taskStart,
        };

        results[taskIndex] = result;
        completedCount++;

        this.opts.onTaskComplete?.(result, completedCount, total);
        this.emit('taskComplete', { result, completed: completedCount, total });
      }
    };

    const workers = Array.from(
      { length: Math.min(maxConcurrent, total) },
      () => runNext(),
    );

    await Promise.all(workers);

    const defined = results.filter(Boolean) as FanoutTaskResult[];
    const allComplete = defined.every((r) => r.output.status === 'complete');
    const failCount = defined.filter((r) => r.output.status === 'error').length;
    const totalIterations = defined.reduce((s, r) => s + r.output.iterations, 0);

    return {
      results: defined,
      allComplete,
      failCount,
      totalIterations,
      totalDurationMs: Date.now() - startTime,
    };
  }

  /** Access the underlying AgentBus for direct message subscriptions. */
  get agentBus(): AgentBus {
    return this.bus;
  }
}

// ---------------------------------------------------------------------------
// Convenience factory
// ---------------------------------------------------------------------------

/**
 * Dispatch a list of tasks concurrently and return aggregated results.
 *
 * @example
 * const result = await fanout(tasks, { config, cwd, maxConcurrent: 4 });
 */
export async function fanout(
  tasks: FanoutTask[],
  opts: FanoutDispatcherOptions,
): Promise<FanoutResult> {
  const d = new FanoutDispatcher(opts);
  return d.run(tasks);
}

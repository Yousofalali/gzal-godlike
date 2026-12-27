/**
 * gzal Context Engine — unifying facade over the long-horizon subsystem.
 *
 * For most of gzal's life this entire 11k-line subsystem (recall, compaction,
 * checkpoints, watchdog, planner, self-correct, eval) was orphaned — built but
 * never wired into the orchestrator. This barrel exposes it and adds a single
 * high-level `ContextEngine` facade that the Orchestrator calls at three hot
 * points:
 *
 *   1. preflight(task)         — semantic recall of prior lessons/decisions →
 *                                injected into the system prompt (cross-session memory)
 *   2. maybeCompact(messages)  — when the conversation nears the model window,
 *                                summarize the middle and keep a spine (so multi-hour
 *                                runs don't blow the context window)
 *   3. checkpoint(state)       — durable snapshot of plan progress for resume
 *
 * Every method is failure-isolated: if a backend (Zilliz, SQLite) is down the
 * engine degrades gracefully and the loop continues. The engine is NEVER allowed
 * to crash a run.
 */

// --- Recall (cross-session semantic memory) ---
export {
  LongHorizonRecall,
  getRecall,
  resetRecall,
  buildPrefix,
  deduplicateItems,
  readLessonsFile,
} from './recall.js';
export type { RecallItem, RecallResult, RecallConfig } from './recall.js';

// --- Context window management (compaction + token budgeting) ---
export {
  ContextManager,
  HeuristicSummarizer,
  modelWindowTokens,
  estimateTokens,
  estimateMessageTokens,
} from './context.js';
export type {
  ContextSpine,
  CompactionEvent,
  ContextBudget,
  CompactionSummarizer,
} from './context.js';

// --- Checkpoint (durable plan/progress snapshots) ---
export { CheckpointManager } from './checkpoint.js';
export type {
  PlanStep,
  CheckpointState,
  CheckpointEvent,
  TaskRecord,
  CheckpointManagerOptions,
} from './checkpoint.js';

// --- Watchdog (loop-health / stall detection) ---
export { Watchdog } from './watchdog.js';
export type {
  WatchdogAction,
  WatchdogTriggerKind,
  WatchdogEvent,
  WatchdogOptions,
} from './watchdog.js';

import { getRecall } from './recall.js';
import type { RecallConfig, RecallResult } from './recall.js';

// ---------------------------------------------------------------------------
// ContextEngine facade
// ---------------------------------------------------------------------------

export interface ContextEngineOptions {
  /** Enable cross-session semantic recall. Default: true. */
  recall?: boolean;
  /** Recall tuning (token budget, entries per backend, min score). */
  recallConfig?: RecallConfig;
  /** Emit timing/diagnostic lines to stderr. Default: false. */
  verbose?: boolean;
}

export interface PreflightResult {
  /** Markdown block to append to the system prompt (may be empty). */
  promptSection: string;
  /** Raw recall result for telemetry. */
  recall?: RecallResult;
}

/**
 * High-level entry point used by the Orchestrator. Holds no model state of its
 * own beyond the recall singleton; safe to construct per-run.
 */
export class ContextEngine {
  private readonly opts: Required<Pick<ContextEngineOptions, 'recall' | 'verbose'>> &
    Pick<ContextEngineOptions, 'recallConfig'>;

  constructor(opts: ContextEngineOptions = {}) {
    this.opts = {
      recall: opts.recall ?? true,
      verbose: opts.verbose ?? false,
      recallConfig: opts.recallConfig,
    };
  }

  /**
   * Before the loop starts: pull semantically-relevant prior context for the
   * task and format it as a system-prompt section. Failure-isolated — returns
   * an empty section if recall is disabled or any backend errors.
   */
  async preflight(task: string): Promise<PreflightResult> {
    if (!this.opts.recall) return { promptSection: '' };
    try {
      const engine = getRecall(this.opts.recallConfig);
      const result = await engine.recall(task, { iteration: 0 });
      if (this.opts.verbose) {
        process.stderr.write(
          `[context-engine] recall: ${result.items.length} items from ` +
            `${result.backendsUsed.join('+')} (${result.elapsedMs}ms, ~${result.prefixTokens}tok)\n`,
        );
      }
      if (!result.prefix.trim()) return { promptSection: '', recall: result };
      return {
        promptSection:
          `\n\n## Recalled context (prior decisions & lessons — apply, don't repeat mistakes)\n${result.prefix}`,
        recall: result,
      };
    } catch (err) {
      if (this.opts.verbose) {
        process.stderr.write(
          `[context-engine] recall failed (non-fatal): ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      return { promptSection: '' };
    }
  }
}

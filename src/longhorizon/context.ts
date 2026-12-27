/**
 * gzal Long-Horizon Module: Context Window Manager
 *
 * REQ-02 (research-longhorizon.md): Context Window Management (Elastic Shaping + Compaction).
 * The biggest single lever for long-running agent sessions — without this, sessions
 * silently degrade past 200K tokens and fail mid-task with zero observability.
 *
 * Architecture follows the Claude Code 5-layer compaction pipeline (CC arXiv:2604.14228)
 * plus the LongSeeker Context-ReAct operators (arXiv:2605.05191).
 *
 * What survives compaction (Anthropic canonical):
 *   - Current task + phase + directive
 *   - Unresolved errors / open tool calls
 *   - Modified file list
 *   - Plan / feature list state
 *   - Learned lessons / corrections from this session
 *   - Last N tool results (configurable)
 *
 * What gets dropped:
 *   - Raw tool result bodies once their conclusion is extracted
 *   - Redundant intermediate assistant turns
 *   - Stale user turns older than keep_recent_turns
 *   - System turns other than the canonical system prompt
 *
 * Pluggable summarizer:
 *   The CompactionSummarizer interface decouples the "what to keep" logic from
 *   the "how to compress it" step. Wire in any Provider-backed summarizer, or use
 *   the built-in heuristic (no model call required — just truncates to spine).
 *
 * Token accounting:
 *   Uses Claude's published tokenization approximation: 1 token ≈ 4 chars of English
 *   text. This is NOT exact — only the provider's usage field is exact. We use the
 *   approximation for pre-call budget decisions where exact counts are not yet available.
 *   When usage data is available from a CompletionResponse it is always preferred.
 *
 * Hard cap: compaction fires when estimated context exceeds
 *   (modelWindowTokens * compactionThresholdPct / 100).
 *   Default: 80% of model window before compacting.
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { Message, TokenUsage } from '../types.js';

// ---------------------------------------------------------------------------
// Known model context windows (tokens).
// These are upper bounds — compaction fires at threshold% of this value.
// ---------------------------------------------------------------------------

const MODEL_WINDOWS: Record<string, number> = {
  'claude-opus-4-8': 200_000,
  'claude-sonnet-4-6': 200_000,
  'claude-haiku-4-5': 200_000,
  // OpenAI
  'gpt-4o': 128_000,
  'gpt-4o-mini': 128_000,
  'o1': 200_000,
  'o3': 200_000,
  // Groq / Cerebras / SambaNova fast-inference
  'llama-3.3-70b-versatile': 128_000,
  'llama3-70b-8192': 8_192,
  'llama-3.1-8b-instant': 131_072,
  // Default for unknown models
  _default: 128_000,
};

/** Return known context window for a model, or the default fallback. */
export function modelWindowTokens(model: string): number {
  return MODEL_WINDOWS[model] ?? MODEL_WINDOWS['_default'] ?? 128_000;
}

// ---------------------------------------------------------------------------
// Token approximation
// ---------------------------------------------------------------------------

const CHARS_PER_TOKEN = 4; // Claude / GPT English approximation

/**
 * Approximate token count for a string.
 * Use provider usage data when available — this is only for pre-call estimation.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Approximate token count for a Message array.
 * Counts all string content plus role prefixes.
 */
export function estimateMessageTokens(messages: Message[]): number {
  let total = 0;
  for (const msg of messages) {
    // Role token overhead (~4 tokens)
    total += 4;
    const content = msg.content;
    if (typeof content === 'string') {
      total += estimateTokens(content);
    } else {
      for (const part of content) {
        if (part.text) total += estimateTokens(part.text);
        if (part.toolCall) {
          total += estimateTokens(JSON.stringify(part.toolCall));
        }
        if (part.toolResult) {
          total += estimateTokens(part.toolResult.content);
        }
      }
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Priority spine — what MUST survive compaction
// ---------------------------------------------------------------------------

/**
 * The priority spine is the load-bearing state that must be preserved across
 * every compaction event. It is stored separately from the conversation history
 * so it cannot be accidentally dropped.
 */
export interface ContextSpine {
  /** Current task / directive verbatim. */
  currentDirective: string;
  /** Current phase identifier (e.g. "phase-2", "feature-auth"). */
  currentPhase: string;
  /** Files modified so far in this session. */
  modifiedFiles: string[];
  /** Unresolved errors or open blockers. */
  openErrors: string[];
  /** Plan text (JSON feature list or markdown). */
  planText?: string;
  /** Lessons / corrections accumulated this session. */
  lessons: string[];
  /** Last N tool result conclusions (extracted, not raw). */
  recentConclusions: string[];
  /** ISO timestamp of last update. */
  updatedAt: string;
}

function emptySpine(directive = '', phase = ''): ContextSpine {
  return {
    currentDirective: directive,
    currentPhase: phase,
    modifiedFiles: [],
    openErrors: [],
    lessons: [],
    recentConclusions: [],
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Compaction event log
// ---------------------------------------------------------------------------

export interface CompactionEvent {
  timestamp: string;
  trigger: 'threshold' | 'manual' | 'error_recovery';
  tokensBefore: number;
  tokensAfter: number;
  messagesDropped: number;
  summarizerId: string;
}

// ---------------------------------------------------------------------------
// Budget tracker (written to disk as gzal-context-budget.json)
// ---------------------------------------------------------------------------

export interface ContextBudget {
  modelWindow: number;
  thresholdPct: number;
  thresholdTokens: number;
  /** Estimated tokens in current active context (messages array). */
  estimatedUsed: number;
  /** Exact tokens from provider (set when CompletionResponse usage is available). */
  exactUsed?: number;
  /** High-water mark across this session. */
  highWaterMark: number;
  compactionCount: number;
  compactionEvents: CompactionEvent[];
  sessionStartedAt: string;
  lastUpdatedAt: string;
}

// ---------------------------------------------------------------------------
// Summarizer interface — pluggable
// ---------------------------------------------------------------------------

/**
 * A summarizer receives the full conversation history + spine and returns a
 * compressed summary string that becomes the single injected user message after
 * compaction. The summarizer must NOT call back into the ContextManager to avoid
 * re-entrancy — it receives everything it needs as arguments.
 *
 * The built-in HeuristicSummarizer uses no model call; it extracts text from
 * the most recent N assistant turns and concatenates them with the spine.
 */
export interface CompactionSummarizer {
  /** Unique identifier — recorded in CompactionEvent.summarizerId. */
  readonly id: string;
  /**
   * Produce a compact summary.
   *
   * @param history - The full conversation history being compacted.
   * @param spine   - The priority spine that MUST be preserved verbatim.
   * @param keepRecentTurns - How many raw recent turns to retain after the summary.
   * @returns The summary text to inject as a system/user context message.
   */
  summarize(history: Message[], spine: ContextSpine, keepRecentTurns: number): Promise<string>;
}

// ---------------------------------------------------------------------------
// Built-in: HeuristicSummarizer (no LLM call)
// ---------------------------------------------------------------------------

/**
 * Heuristic summarizer: zero model calls, zero latency.
 *
 * Strategy:
 *   1. Emit the spine verbatim (task, phase, modified files, open errors, plan stub, lessons).
 *   2. Append the last N assistant text outputs (truncated to maxCharsPerTurn each).
 *   3. Keep the last `keepRecentTurns` raw turns as-is after the summary block.
 *
 * This produces a compact but information-rich context that fits within the
 * compaction target (typically 20-30% of model window).
 */
export class HeuristicSummarizer implements CompactionSummarizer {
  readonly id = 'heuristic-v1';
  private readonly maxCharsPerTurn: number;

  constructor(opts: { maxCharsPerTurn?: number } = {}) {
    this.maxCharsPerTurn = opts.maxCharsPerTurn ?? 1_200;
  }

  async summarize(
    history: Message[],
    spine: ContextSpine,
    _keepRecentTurns: number,
  ): Promise<string> {
    const lines: string[] = [
      '## CONTEXT COMPACT — PRIORITY SPINE',
      '',
      `**Directive:** ${spine.currentDirective.slice(0, 500)}`,
      `**Phase:** ${spine.currentPhase || '(unset)'}`,
      '',
    ];

    if (spine.modifiedFiles.length > 0) {
      lines.push('**Modified files:**');
      for (const f of spine.modifiedFiles) lines.push(`  - ${f}`);
      lines.push('');
    }

    if (spine.openErrors.length > 0) {
      lines.push('**Open errors / blockers:**');
      for (const e of spine.openErrors) lines.push(`  - ${e.slice(0, 200)}`);
      lines.push('');
    }

    if (spine.planText) {
      lines.push('**Plan (truncated):**');
      lines.push(spine.planText.slice(0, 1_500));
      lines.push('');
    }

    if (spine.lessons.length > 0) {
      lines.push('**Session lessons:**');
      for (const l of spine.lessons) lines.push(`  - ${l.slice(0, 200)}`);
      lines.push('');
    }

    if (spine.recentConclusions.length > 0) {
      lines.push('**Recent tool conclusions:**');
      for (const c of spine.recentConclusions) lines.push(`  - ${c.slice(0, 200)}`);
      lines.push('');
    }

    // Extract last few assistant turns as narrative context
    const assistantTurns = history
      .filter((m) => m.role === 'assistant')
      .slice(-5);

    if (assistantTurns.length > 0) {
      lines.push('## RECENT ASSISTANT REASONING');
      lines.push('');
      for (const msg of assistantTurns) {
        const text =
          typeof msg.content === 'string'
            ? msg.content
            : msg.content
                .filter((p) => p.type === 'text' && p.text)
                .map((p) => p.text ?? '')
                .join('\n');
        lines.push(text.slice(0, this.maxCharsPerTurn));
        lines.push('---');
      }
    }

    return lines.join('\n');
  }
}

// ---------------------------------------------------------------------------
// ContextManagerOptions
// ---------------------------------------------------------------------------

export interface ContextManagerOptions {
  /** Model identifier — used to look up window size. */
  model: string;
  /**
   * Compaction fires when estimated tokens exceed this percentage of the model window.
   * Default: 80.
   */
  compactionThresholdPct?: number;
  /**
   * After compaction, retain this many raw recent turns verbatim
   * (they are appended after the summary). Default: 6.
   */
  keepRecentTurns?: number;
  /**
   * Maximum number of tool result conclusions to retain in the spine.
   * Default: 10.
   */
  maxConclusionsInSpine?: number;
  /** Custom summarizer — defaults to HeuristicSummarizer if not provided. */
  summarizer?: CompactionSummarizer;
  /**
   * If provided, budget JSON is written here after every update.
   * Useful for external dashboards and the watchdog.
   */
  budgetFilePath?: string;
  /** Enable verbose stderr logging. Default: false. */
  verbose?: boolean;
}

// ---------------------------------------------------------------------------
// ContextManager — the main class
// ---------------------------------------------------------------------------

/**
 * ContextManager tracks the live token count for a conversation, fires compaction
 * when the threshold is crossed, and preserves the priority spine across compaction.
 *
 * Usage pattern (orchestrator integration):
 *
 *   const ctx = new ContextManager({ model: config.model, verbose: config.verbose });
 *   ctx.setDirective(task);
 *
 *   // Before each model call:
 *   messages = await ctx.maybeShrink(messages);
 *   const response = await provider.complete(messages, ...);
 *
 *   // After each model call:
 *   ctx.recordUsage(response.usage);
 *
 *   // When a file is modified:
 *   ctx.noteModifiedFile(filePath);
 *
 *   // When a tool result conclusion is ready:
 *   ctx.addConclusion('write_file path.ts — 0 tsc errors');
 *
 *   // When an error occurs:
 *   ctx.addOpenError(errorMessage);
 *   ctx.resolveError(errorMessage); // when fixed
 */
export class ContextManager {
  private readonly model: string;
  private readonly windowTokens: number;
  private readonly thresholdPct: number;
  private readonly thresholdTokens: number;
  private readonly keepRecentTurns: number;
  private readonly maxConclusionsInSpine: number;
  private readonly summarizer: CompactionSummarizer;
  private readonly budgetFilePath: string | undefined;
  private readonly verbose: boolean;

  private spine: ContextSpine;
  private budget: ContextBudget;

  constructor(opts: ContextManagerOptions) {
    this.model = opts.model;
    this.windowTokens = modelWindowTokens(opts.model);
    this.thresholdPct = opts.compactionThresholdPct ?? 80;
    this.thresholdTokens = Math.floor(this.windowTokens * this.thresholdPct / 100);
    this.keepRecentTurns = opts.keepRecentTurns ?? 6;
    this.maxConclusionsInSpine = opts.maxConclusionsInSpine ?? 10;
    this.summarizer = opts.summarizer ?? new HeuristicSummarizer();
    this.budgetFilePath = opts.budgetFilePath;
    this.verbose = opts.verbose ?? false;

    this.spine = emptySpine();
    this.budget = {
      modelWindow: this.windowTokens,
      thresholdPct: this.thresholdPct,
      thresholdTokens: this.thresholdTokens,
      estimatedUsed: 0,
      highWaterMark: 0,
      compactionCount: 0,
      compactionEvents: [],
      sessionStartedAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // Spine mutators
  // -------------------------------------------------------------------------

  /** Set or update the current directive (task text). */
  setDirective(directive: string): void {
    this.spine.currentDirective = directive;
    this.spine.updatedAt = new Date().toISOString();
  }

  /** Set or update the current phase label. */
  setPhase(phase: string): void {
    this.spine.currentPhase = phase;
    this.spine.updatedAt = new Date().toISOString();
  }

  /** Record a file as modified. Idempotent. */
  noteModifiedFile(filePath: string): void {
    if (!this.spine.modifiedFiles.includes(filePath)) {
      this.spine.modifiedFiles.push(filePath);
      this.spine.updatedAt = new Date().toISOString();
    }
  }

  /** Add an open error or blocker. */
  addOpenError(error: string): void {
    if (!this.spine.openErrors.includes(error)) {
      this.spine.openErrors.push(error);
      this.spine.updatedAt = new Date().toISOString();
    }
  }

  /** Mark an open error as resolved and remove it from the spine. */
  resolveError(error: string): void {
    this.spine.openErrors = this.spine.openErrors.filter((e) => e !== error);
    this.spine.updatedAt = new Date().toISOString();
  }

  /** Set the plan text. */
  setPlan(planText: string): void {
    this.spine.planText = planText;
    this.spine.updatedAt = new Date().toISOString();
  }

  /** Add a lesson / correction. Idempotent by exact text match. */
  addLesson(lesson: string): void {
    if (!this.spine.lessons.includes(lesson)) {
      this.spine.lessons.push(lesson);
      this.spine.updatedAt = new Date().toISOString();
    }
  }

  /**
   * Add a tool result conclusion.
   * Conclusions replace raw tool result bodies in the spine — they are the
   * extracted insight, not the full output.
   * Oldest conclusions are dropped when the cap is reached.
   */
  addConclusion(conclusion: string): void {
    this.spine.recentConclusions.push(conclusion);
    if (this.spine.recentConclusions.length > this.maxConclusionsInSpine) {
      this.spine.recentConclusions = this.spine.recentConclusions.slice(
        -this.maxConclusionsInSpine,
      );
    }
    this.spine.updatedAt = new Date().toISOString();
  }

  // -------------------------------------------------------------------------
  // Token accounting
  // -------------------------------------------------------------------------

  /**
   * Update exact token usage from a provider CompletionResponse.
   * Preferred over estimation — call this after every model response.
   */
  recordUsage(usage: TokenUsage): void {
    const total =
      usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0);
    this.budget.exactUsed = total;
    this.budget.estimatedUsed = total; // exact wins over estimate
    if (total > this.budget.highWaterMark) {
      this.budget.highWaterMark = total;
    }
    this.budget.lastUpdatedAt = new Date().toISOString();
    this._flushBudget();
  }

  /**
   * Estimate token usage from the messages array and update the budget.
   * Called automatically by maybeShrink before every model call.
   */
  estimateFromMessages(messages: Message[]): number {
    const est = estimateMessageTokens(messages);
    // Only update estimated if we don't have exact data, or exact is older
    if (!this.budget.exactUsed || est > this.budget.estimatedUsed) {
      this.budget.estimatedUsed = est;
    }
    if (est > this.budget.highWaterMark) {
      this.budget.highWaterMark = est;
    }
    this.budget.lastUpdatedAt = new Date().toISOString();
    return est;
  }

  /** Read-only snapshot of the current budget state. */
  getBudget(): Readonly<ContextBudget> {
    return { ...this.budget, compactionEvents: [...this.budget.compactionEvents] };
  }

  /** Read-only snapshot of the spine. */
  getSpine(): Readonly<ContextSpine> {
    return { ...this.spine };
  }

  /** True when the estimated/exact token count exceeds the compaction threshold. */
  isOverThreshold(messages: Message[]): boolean {
    const est = this.estimateFromMessages(messages);
    const used = this.budget.exactUsed ?? est;
    return used >= this.thresholdTokens;
  }

  // -------------------------------------------------------------------------
  // Core: maybeShrink
  // -------------------------------------------------------------------------

  /**
   * Main entry point — call before every model call in the orchestrator loop.
   *
   * If the estimated token count is below the threshold, returns the messages
   * array unchanged (zero overhead).
   *
   * If the threshold is crossed, runs the compaction pipeline:
   *   1. Extract spine from messages (supplements stored spine with any new data).
   *   2. Run the summarizer to produce a compact summary.
   *   3. Build a new history: [system?, summary_user, ...keepRecentTurns raw].
   *   4. Log the CompactionEvent.
   *   5. Return the compacted history.
   *
   * The caller replaces their messages array with the return value.
   */
  async maybeShrink(
    messages: Message[],
    trigger: CompactionEvent['trigger'] = 'threshold',
  ): Promise<Message[]> {
    const tokensBefore = this.budget.exactUsed ?? this.estimateFromMessages(messages);

    if (trigger !== 'manual' && tokensBefore < this.thresholdTokens) {
      return messages;
    }

    if (this.verbose) {
      process.stderr.write(
        `[context] compaction triggered: ${tokensBefore} tokens >= ${this.thresholdTokens} threshold (${this.thresholdPct}% of ${this.windowTokens})\n`,
      );
    }

    // Step 1: Augment spine with any facts from the current history.
    this._augmentSpineFromHistory(messages);

    // Step 2: Separate out the system message (if any) — it is always kept verbatim.
    const systemMessages = messages.filter((m) => m.role === 'system');
    const conversationMessages = messages.filter((m) => m.role !== 'system');

    // Step 3: Identify the tail we retain raw.
    const rawTail = conversationMessages.slice(-this.keepRecentTurns);

    // Step 4: Run summarizer on the portion being dropped.
    const summaryText = await this.summarizer.summarize(
      conversationMessages,
      this.spine,
      this.keepRecentTurns,
    );

    // Step 5: Build compacted history.
    //   [system, compact_context_user, ...rawTail]
    const compacted: Message[] = [
      ...systemMessages,
      {
        role: 'user',
        content: summaryText,
      },
      ...rawTail,
    ];

    // Step 6: Compute post-compaction size.
    const tokensAfter = estimateMessageTokens(compacted);
    const messagesDropped = conversationMessages.length - rawTail.length;

    // Reset exact token count — it's now stale post-compaction.
    this.budget.exactUsed = undefined;
    this.budget.estimatedUsed = tokensAfter;
    this.budget.compactionCount++;
    if (tokensAfter > this.budget.highWaterMark) {
      this.budget.highWaterMark = tokensAfter;
    }
    this.budget.lastUpdatedAt = new Date().toISOString();

    const event: CompactionEvent = {
      timestamp: new Date().toISOString(),
      trigger,
      tokensBefore,
      tokensAfter,
      messagesDropped,
      summarizerId: this.summarizer.id,
    };
    this.budget.compactionEvents.push(event);

    if (this.verbose) {
      process.stderr.write(
        `[context] compacted: ${tokensBefore} → ${tokensAfter} tokens, dropped ${messagesDropped} messages (run ${this.budget.compactionCount})\n`,
      );
    }

    this._flushBudget();
    return compacted;
  }

  // -------------------------------------------------------------------------
  // LongSeeker Context-ReAct operators (arXiv:2605.05191)
  // -------------------------------------------------------------------------

  /**
   * SKIP operator: remove a specific message from history by index.
   * Use for messages whose content was fully superseded by a later message.
   */
  skip(messages: Message[], index: number): Message[] {
    if (index < 0 || index >= messages.length) return messages;
    return [...messages.slice(0, index), ...messages.slice(index + 1)];
  }

  /**
   * COMPRESS operator: replace a range [start, end) of messages with a
   * single summary message. Cheaper than full compaction — targets a
   * specific sub-sequence (e.g., a long tool result chain).
   */
  async compress(messages: Message[], start: number, end: number): Promise<Message[]> {
    if (start < 0 || end > messages.length || start >= end) return messages;
    const slice = messages.slice(start, end);
    const summaryText = await this.summarizer.summarize(slice, this.spine, 0);
    const compressed: Message = { role: 'user', content: summaryText };
    return [...messages.slice(0, start), compressed, ...messages.slice(end)];
  }

  /**
   * SNIPPET operator: truncate a single message's content to maxTokens.
   * Useful for limiting oversized tool results before they enter the history.
   *
   * Returns a new message array with the message at index replaced by the
   * truncated version.
   */
  snippet(messages: Message[], index: number, maxTokens: number): Message[] {
    if (index < 0 || index >= messages.length) return messages;
    const msg = messages[index];
    if (!msg) return messages;

    const maxChars = maxTokens * CHARS_PER_TOKEN;
    let truncated: Message;

    if (typeof msg.content === 'string') {
      truncated = {
        ...msg,
        content:
          msg.content.length > maxChars
            ? msg.content.slice(0, maxChars) + '\n[TRUNCATED — context budget]'
            : msg.content,
      };
    } else {
      // Parts array — truncate each text part
      truncated = {
        ...msg,
        content: msg.content.map((part) => {
          if (part.type === 'text' && part.text && part.text.length > maxChars) {
            return { ...part, text: part.text.slice(0, maxChars) + '\n[TRUNCATED]' };
          }
          return part;
        }),
      };
    }

    return [...messages.slice(0, index), truncated, ...messages.slice(index + 1)];
  }

  /**
   * DELETE operator: remove all messages matching a predicate.
   * Use for bulk cleanup (e.g., clear all assistant turns containing no tool calls).
   */
  delete(messages: Message[], predicate: (msg: Message, index: number) => boolean): Message[] {
    return messages.filter((msg, i) => !predicate(msg, i));
  }

  // -------------------------------------------------------------------------
  // Budget persistence
  // -------------------------------------------------------------------------

  /**
   * Persist the budget JSON to disk asynchronously.
   * Non-fatal — budget file is advisory; agent continues if write fails.
   */
  private _flushBudget(): void {
    if (!this.budgetFilePath) return;
    const data = JSON.stringify(this.budget, null, 2);
    // Fire-and-forget with silent error swallow
    (async () => {
      try {
        const dir = this.budgetFilePath!.replace(/[/\\][^/\\]+$/, '');
        if (dir && !existsSync(dir)) {
          await mkdir(dir, { recursive: true });
        }
        await writeFile(this.budgetFilePath!, data, 'utf-8');
      } catch {
        // Non-fatal
      }
    })();
  }

  // -------------------------------------------------------------------------
  // Spine augmentation from history
  // -------------------------------------------------------------------------

  /**
   * Scan the conversation history for any tool results that contain file paths
   * (write_file / edit_file completions) and add them to the spine's modified
   * files list automatically.
   *
   * This is a heuristic extraction — it supplements explicit noteModifiedFile()
   * calls in the orchestrator loop.
   */
  private _augmentSpineFromHistory(messages: Message[]): void {
    const filePathRe = /(?:wrote|edited|created|modified)\s+file[:\s]+([^\s,\n"']+)/gi;
    for (const msg of messages) {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .filter((p) => p.type === 'text' && p.text)
            .map((p) => p.text ?? '')
            .join(' ');

      let match: RegExpExecArray | null;
      while ((match = filePathRe.exec(text)) !== null) {
        const candidate = match[1];
        if (candidate && candidate.length < 300) {
          this.noteModifiedFile(candidate);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

/**
 * Create a ContextManager with budget file written to ~/.gzal/context-budget.json
 * by default.
 */
export function createContextManager(
  opts: ContextManagerOptions & { gzalHome?: string },
): ContextManager {
  const gzalHome = opts.gzalHome ?? join(homedir(), '.gzal');
  const budgetFilePath = opts.budgetFilePath ?? join(gzalHome, 'context-budget.json');
  return new ContextManager({ ...opts, budgetFilePath });
}

// ---------------------------------------------------------------------------
// Module-level singleton (convenience for CLI / orchestrator wiring)
// ---------------------------------------------------------------------------

let _instance: ContextManager | null = null;

/**
 * Get or create the module-level ContextManager singleton.
 * First call sets the model; subsequent calls ignore opts unless reset is true.
 */
export function getContextManager(
  opts: ContextManagerOptions & { gzalHome?: string },
  reset = false,
): ContextManager {
  if (!_instance || reset) {
    _instance = createContextManager(opts);
  }
  return _instance;
}

/** Reset the singleton (for testing). */
export function _resetContextManagerSingleton(): void {
  _instance = null;
}

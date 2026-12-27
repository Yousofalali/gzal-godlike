/**
 * gzal v3 — Long-Horizon Semantic Memory Recall
 *
 * Ties a multi-hour autonomous run together so it does not forget earlier
 * decisions. On every orchestrator step, call recall() to retrieve
 * relevant prior context from:
 *   1. ZillizMemoryStore (vector semantic search — primary when configured)
 *   2. MemoryStore (SQLite/JSON keyword search — always-available fallback)
 *   3. ~/.claude/lessons.md (V's correction ledger — procedural memory)
 *
 * Returns a COMPACT recall prefix string budgeted to a configurable token
 * ceiling, ready to prepend to the orchestrator system prompt or inject
 * as a context block into the conversation.
 *
 * REQ-07 (research-longhorizon.md §3): Semantic Memory Recall (Cross-Session)
 * - Episodic + Semantic + Procedural memory taxonomy
 * - Causal-chain-aware retrieval (not pure vector similarity)
 * - Procedural memory from ReasoningBank / lessons.md
 * - Conflict resolution: newer wins, old retained
 * - Token budget enforced before returning
 *
 * Environment variables:
 *   ZILLIZ_URI, ZILLIZ_TOKEN   — activates vector path
 *   OPENAI_API_KEY             — real embeddings (falls back to deterministic)
 *   GZAL_RECALL_BUDGET_TOKENS  — override token ceiling (default: 2000)
 *   GZAL_RECALL_ENTRIES        — max entries fetched per source (default: 8)
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { MemoryStore } from '../memory/store.js';
import {
  ZillizMemoryStore,
  zillizConfigFromEnv,
} from '../memory/zilliz.js';
import type { EvolveMemoryEntry } from '../memory/store.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** A single recalled item with source attribution. */
export interface RecallItem {
  /** Distilled lesson or fact text. */
  lesson: string;
  /** ISO timestamp of when this was stored. */
  timestamp: string;
  /** Source backend. */
  source: 'zilliz' | 'sqlite' | 'lessons';
  /** Relevance score, 0–1 (higher = more relevant to query). */
  score: number;
  /** Original entry tags, if any. */
  tags: string[];
}

/** Structured output from a recall() call. */
export interface RecallResult {
  /** Items retrieved, sorted by score desc. */
  items: RecallItem[];
  /** The compact prefix string for injection into prompts. */
  prefix: string;
  /** Approximate token count of the prefix (chars / 4). */
  prefixTokens: number;
  /** Which backends were queried. */
  backendsUsed: Array<'zilliz' | 'sqlite' | 'lessons'>;
  /** Total entries considered across all backends before budget trim. */
  totalConsidered: number;
  /** Wall-clock time for the entire recall call, ms. */
  elapsedMs: number;
}

/** Configuration for LongHorizonRecall. */
export interface RecallConfig {
  /**
   * Max approximate tokens for the returned prefix.
   * Recall trims low-score entries until under budget.
   * Default: 2000 (≈ 8000 chars).
   */
  budgetTokens?: number;
  /**
   * Max entries to fetch from each backend before merging/deduplication.
   * Default: 8.
   */
  maxPerBackend?: number;
  /**
   * Minimum score threshold [0,1]. Entries below this are excluded.
   * Default: 0.0 (no minimum — include everything within budget).
   */
  minScore?: number;
  /**
   * Path to ~/.claude/lessons.md override. Defaults to the real path.
   * Useful in tests.
   */
  lessonsPath?: string;
  /**
   * Base directory for MemoryStore (JSON/SQLite). Defaults to ~/.gzal.
   */
  gzalHomePath?: string;
  /**
   * Injected ZillizMemoryStore for testing. When present, skips env-based
   * construction and uses this store directly (must already be connected).
   */
  _zillizStore?: ZillizMemoryStore;
  /**
   * Injected MemoryStore for testing.
   */
  _memoryStore?: MemoryStore;
  /**
   * Suppress all stderr output. Useful in tests.
   */
  silent?: boolean;
}

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

/**
 * Cheap token count approximation: 4 chars ≈ 1 token (OpenAI convention).
 * Accurate enough for budget enforcement without a real tokenizer dependency.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ---------------------------------------------------------------------------
// Lessons file reader
// ---------------------------------------------------------------------------

/**
 * Read ~/.claude/lessons.md and extract individual lesson lines.
 * Returns [] if the file is absent or empty.
 */
export function readLessonsFile(lessonsPath?: string): string[] {
  const path =
    lessonsPath ??
    join(
      process.env['HOME'] ?? process.env['USERPROFILE'] ?? homedir(),
      '.claude',
      'lessons.md',
    );

  if (!existsSync(path)) return [];

  try {
    const raw = readFileSync(path, 'utf-8');
    // Extract non-empty, non-heading lines as individual lessons
    return raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 10 && !l.startsWith('#'));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

/**
 * Remove near-duplicate entries using simple text similarity.
 * Two items are considered duplicates if their lessons share >70% of
 * significant words (Jaccard on word sets, case-insensitive).
 */
export function deduplicateItems(items: RecallItem[]): RecallItem[] {
  const seen: string[][] = [];
  const result: RecallItem[] = [];

  for (const item of items) {
    const words = new Set(
      item.lesson
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 3),
    );

    const isDuplicate = seen.some((priorWords) => {
      const priorSet = new Set(priorWords);
      const intersection = [...words].filter((w) => priorSet.has(w)).length;
      const union = new Set([...words, ...priorWords]).size;
      return union > 0 && intersection / union > 0.7;
    });

    if (!isDuplicate) {
      seen.push([...words]);
      result.push(item);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Score normalization
// ---------------------------------------------------------------------------

/**
 * Normalize a raw keyword-density score to [0, 1] for the SQLite/JSON path.
 * Zilliz cosine similarity is already in [-1, 1]; we clamp to [0, 1].
 */
function normalizeDensityScore(score: number, maxPossible: number): number {
  if (maxPossible <= 0) return 0;
  return Math.min(1, score / maxPossible);
}

// ---------------------------------------------------------------------------
// Prefix builder
// ---------------------------------------------------------------------------

const PREFIX_HEADER = '## Prior context (recall)\n';
const PREFIX_FOOTER = '\n---\n';

/**
 * Format recalled items into a compact prefix string.
 * Each item is a single line: `[source/tags] lesson (timestamp)`.
 * Items are trimmed to fit the budget.
 */
export function buildPrefix(
  items: RecallItem[],
  budgetTokens: number,
): { prefix: string; includedItems: RecallItem[]; tokens: number } {
  if (items.length === 0) {
    return { prefix: '', includedItems: [], tokens: 0 };
  }

  const lines: string[] = [];
  const included: RecallItem[] = [];
  let usedTokens = estimateTokens(PREFIX_HEADER + PREFIX_FOOTER);

  for (const item of items) {
    const tagStr = item.tags.length > 0 ? `[${item.tags.slice(0, 3).join('/')}]` : `[${item.source}]`;
    // Truncate long lessons to keep prefix compact
    const lesson = item.lesson.length > 200 ? item.lesson.slice(0, 197) + '...' : item.lesson;
    const dateStr = item.timestamp.slice(0, 10); // YYYY-MM-DD only
    const line = `- ${tagStr} ${lesson} (${dateStr})`;
    const lineTokens = estimateTokens(line + '\n');

    if (usedTokens + lineTokens > budgetTokens) break;

    lines.push(line);
    included.push(item);
    usedTokens += lineTokens;
  }

  if (lines.length === 0) {
    return { prefix: '', includedItems: [], tokens: 0 };
  }

  const prefix = PREFIX_HEADER + lines.join('\n') + PREFIX_FOOTER;
  return { prefix, includedItems: included, tokens: estimateTokens(prefix) };
}

// ---------------------------------------------------------------------------
// LongHorizonRecall class
// ---------------------------------------------------------------------------

/**
 * Semantic memory recall engine for long-horizon runs.
 *
 * Call `recall(query, stepContext)` at each orchestrator step to get
 * a compact prefix of relevant prior context from all memory backends.
 *
 * Lifecycle:
 *   const recaller = new LongHorizonRecall(config);
 *   // On each orchestrator step:
 *   const result = await recaller.recall(currentTask, { iteration, filesModified });
 *   systemPrompt = result.prefix + existingSystemPrompt;
 *
 * The instance is stateful: it caches the ZillizMemoryStore connection and
 * MemoryStore instance across calls to avoid re-opening on every step.
 */
export class LongHorizonRecall {
  private readonly config: Required<
    Pick<RecallConfig, 'budgetTokens' | 'maxPerBackend' | 'minScore' | 'silent'>
  > & Pick<RecallConfig, 'lessonsPath' | 'gzalHomePath' | '_zillizStore' | '_memoryStore'>;

  private zillizStore: ZillizMemoryStore | null = null;
  private memoryStore: MemoryStore | null = null;
  private zillizConnected = false;
  private zillizFailed = false;

  constructor(config: RecallConfig = {}) {
    this.config = {
      budgetTokens: config.budgetTokens ?? parseInt(process.env['GZAL_RECALL_BUDGET_TOKENS'] ?? '2000', 10),
      maxPerBackend: config.maxPerBackend ?? parseInt(process.env['GZAL_RECALL_ENTRIES'] ?? '8', 10),
      minScore: config.minScore ?? 0.0,
      silent: config.silent ?? false,
      lessonsPath: config.lessonsPath,
      gzalHomePath: config.gzalHomePath,
      _zillizStore: config._zillizStore,
      _memoryStore: config._memoryStore,
    };
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Retrieve relevant prior context for the given query.
   *
   * @param query       The current task or sub-task text. Used as the semantic
   *                    search query across all backends.
   * @param stepContext Optional enrichment: iteration number, files touched so
   *                    far, and step-specific keywords to weight recall results.
   */
  async recall(
    query: string,
    stepContext: {
      iteration?: number;
      filesModified?: string[];
      extraKeywords?: string[];
    } = {},
  ): Promise<RecallResult> {
    const start = Date.now();

    if (!query.trim()) {
      return this._emptyResult(start);
    }

    // Enrich query with file context and extra keywords
    const enrichedQuery = this._enrichQuery(query, stepContext);

    const backendsUsed: Array<'zilliz' | 'sqlite' | 'lessons'> = [];
    const allItems: RecallItem[] = [];

    // 1. Zilliz (vector semantic search) — primary path
    const zillizItems = await this._queryZilliz(enrichedQuery);
    if (zillizItems !== null) {
      allItems.push(...zillizItems);
      backendsUsed.push('zilliz');
    }

    // 2. MemoryStore (SQLite/JSON keyword) — always-available fallback
    const sqliteItems = await this._queryMemoryStore(enrichedQuery);
    allItems.push(...sqliteItems);
    backendsUsed.push('sqlite');

    // 3. Lessons file — procedural/correction memory
    const lessonItems = this._queryLessons(enrichedQuery);
    if (lessonItems.length > 0) {
      allItems.push(...lessonItems);
      backendsUsed.push('lessons');
    }

    const totalConsidered = allItems.length;

    // Deduplicate cross-backend (Zilliz and SQLite often hold the same entries)
    const deduped = deduplicateItems(allItems);

    // Filter by minimum score
    const filtered = deduped.filter((item) => item.score >= this.config.minScore);

    // Sort by score desc, then by recency for ties
    filtered.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.timestamp.localeCompare(a.timestamp);
    });

    // Build budget-constrained prefix
    const { prefix, includedItems, tokens } = buildPrefix(
      filtered,
      this.config.budgetTokens,
    );

    const elapsedMs = Date.now() - start;

    if (!this.config.silent) {
      process.stderr.write(
        `[recall] step query=${JSON.stringify(enrichedQuery.slice(0, 60))} ` +
        `backends=[${backendsUsed.join(',')}] ` +
        `considered=${totalConsidered} deduped=${deduped.length} ` +
        `included=${includedItems.length} tokens=${tokens} elapsed=${elapsedMs}ms\n`,
      );
    }

    return {
      items: includedItems,
      prefix,
      prefixTokens: tokens,
      backendsUsed,
      totalConsidered,
      elapsedMs,
    };
  }

  /**
   * Write a new memory entry to both backends (Zilliz when available + MemoryStore).
   * Call this at the end of each orchestrator iteration to persist decisions.
   *
   * @param lesson    Distilled lesson or decision text.
   * @param tags      Category tags (e.g. ['deploy', 'error', 'pattern']).
   * @param sessionId Optional session ID for causal chain tracking.
   */
  async store(
    lesson: string,
    tags: string[] = [],
    sessionId?: string,
  ): Promise<void> {
    const entry = {
      lesson,
      source: 'loop_output' as const,
      tags,
      keywords: [], // auto-extracted by MemoryStore
      sessionId,
    };

    // Write to MemoryStore (always)
    const ms = await this._getMemoryStore();
    await ms.add(entry);

    // Write to Zilliz when available
    const zs = await this._getZillizStore();
    if (zs) {
      try {
        await zs.add(entry);
      } catch (err) {
        if (!this.config.silent) {
          process.stderr.write(`[recall] zilliz store write failed: ${String(err)}\n`);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Private: backend accessors
  // ---------------------------------------------------------------------------

  private async _getMemoryStore(): Promise<MemoryStore> {
    if (this.config._memoryStore) return this.config._memoryStore;
    if (!this.memoryStore) {
      this.memoryStore = new MemoryStore(this.config.gzalHomePath);
      await this.memoryStore.load();
    }
    return this.memoryStore;
  }

  private async _getZillizStore(): Promise<ZillizMemoryStore | null> {
    if (this.config._zillizStore) return this.config._zillizStore;
    if (this.zillizFailed) return null;
    if (this.zillizConnected && this.zillizStore) return this.zillizStore;

    const cfg = zillizConfigFromEnv();
    if (!cfg) return null;

    try {
      this.zillizStore = new ZillizMemoryStore(cfg);
      await this.zillizStore.connect();
      this.zillizConnected = true;
      return this.zillizStore;
    } catch (err) {
      this.zillizFailed = true;
      if (!this.config.silent) {
        process.stderr.write(`[recall] zilliz connect failed (using sqlite fallback): ${String(err)}\n`);
      }
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Private: per-backend query
  // ---------------------------------------------------------------------------

  private async _queryZilliz(query: string): Promise<RecallItem[] | null> {
    const zs = await this._getZillizStore();
    if (!zs) return null;

    try {
      // semanticSearch generates embeddings internally (via generateEmbedding).
      // We call it directly — no need to pre-generate embeddings here.
      const hits = await zs.semanticSearch(query, this.config.maxPerBackend);

      // Cosine similarity from Zilliz is in [0,1] for COSINE metric.
      // We don't get the score back from the public API, so assign a base score
      // based on rank position: rank 0 = 1.0, rank N = ~0.5
      return hits.map((entry, idx) => ({
        lesson: entry.lesson,
        timestamp: entry.timestamp,
        source: 'zilliz' as const,
        score: Math.max(0.5, 1.0 - idx * (0.5 / Math.max(1, hits.length - 1))),
        tags: entry.tags,
      }));
    } catch (err) {
      if (!this.config.silent) {
        process.stderr.write(`[recall] zilliz query error: ${String(err)}\n`);
      }
      // Don't mark as permanently failed on query error (transient)
      return null;
    }
  }

  private async _queryMemoryStore(query: string): Promise<RecallItem[]> {
    try {
      const ms = await this._getMemoryStore();
      const entries = await ms.search(query, this.config.maxPerBackend);

      if (entries.length === 0) return [];

      // Score based on keyword overlap density. ms.search already ranks by
      // keyword density; we map rank position to [0.3, 0.9] range so Zilliz
      // results naturally outscore SQLite when both backends are available.
      const maxRank = entries.length - 1;
      return entries.map((entry, idx): RecallItem => ({
        lesson: entry.lesson,
        timestamp: entry.timestamp,
        source: 'sqlite' as const,
        score: maxRank === 0
          ? 0.75
          : 0.9 - (idx / maxRank) * 0.6,  // [0.3, 0.9]
        tags: entry.tags,
      }));
    } catch (err) {
      if (!this.config.silent) {
        process.stderr.write(`[recall] sqlite query error: ${String(err)}\n`);
      }
      return [];
    }
  }

  private _queryLessons(query: string): RecallItem[] {
    const lines = readLessonsFile(this.config.lessonsPath);
    if (lines.length === 0) return [];

    const queryTerms = new Set(
      query
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 3),
    );

    if (queryTerms.size === 0) return [];

    // Score each lesson by term overlap with query
    const scored = lines.map((line): { line: string; score: number } => {
      const lineWords = new Set(
        line
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length > 3),
      );
      const intersection = [...queryTerms].filter((w) => lineWords.has(w)).length;
      return { line, score: queryTerms.size > 0 ? intersection / queryTerms.size : 0 };
    });

    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, this.config.maxPerBackend)
      .map(
        (s): RecallItem => ({
          lesson: s.line,
          timestamp: new Date().toISOString(), // lessons have no timestamp
          source: 'lessons' as const,
          score: Math.min(0.7, s.score),  // cap at 0.7 — lessons are procedural context, not exact match
          tags: ['lessons'],
        }),
      );
  }

  // ---------------------------------------------------------------------------
  // Private: query enrichment
  // ---------------------------------------------------------------------------

  private _enrichQuery(
    query: string,
    stepContext: {
      iteration?: number;
      filesModified?: string[];
      extraKeywords?: string[];
    },
  ): string {
    const parts = [query.trim()];

    if (stepContext.filesModified && stepContext.filesModified.length > 0) {
      // Extract basenames only — full paths are noise for semantic search
      const basenames = stepContext.filesModified
        .map((f) => f.split('/').pop() ?? f)
        .slice(0, 5);
      parts.push(`files: ${basenames.join(' ')}`);
    }

    if (stepContext.extraKeywords && stepContext.extraKeywords.length > 0) {
      parts.push(stepContext.extraKeywords.slice(0, 10).join(' '));
    }

    return parts.join(' ');
  }

  private _emptyResult(start: number): RecallResult {
    return {
      items: [],
      prefix: '',
      prefixTokens: 0,
      backendsUsed: [],
      totalConsidered: 0,
      elapsedMs: Date.now() - start,
    };
  }
}

// ---------------------------------------------------------------------------
// Module-level singleton factory (for orchestrator hot-path convenience)
// ---------------------------------------------------------------------------

let _instance: LongHorizonRecall | null = null;

/**
 * Get or create the module-level LongHorizonRecall singleton.
 * The singleton is created once on first call and reused — keeps Zilliz
 * connection alive across orchestrator iterations.
 *
 * Pass `config` only on first call; subsequent calls ignore it.
 * Call `resetRecall()` in tests to get a fresh instance.
 */
export function getRecall(config?: RecallConfig): LongHorizonRecall {
  if (!_instance) {
    _instance = new LongHorizonRecall(config);
  }
  return _instance;
}

/**
 * Reset the singleton — used in tests to isolate state.
 */
export function resetRecall(): void {
  _instance = null;
}

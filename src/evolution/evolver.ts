/**
 * evolver.ts — Main orchestrator for the evolution engine.
 *
 * Contains:
 *   - Evolver (existing): lesson-distillation self-evolution loop
 *   - GeneticEvolver (new): visual/genetic evolution with parallel candidates
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { appendFile, readFile, mkdir, access } from 'node:fs/promises';
import type { LoopOutput } from '../types.js';
import { MemoryStore, type EvolveMemoryEntry, extractKeywords } from '../memory/store.js';

import type { Genome, EvolutionTargetKind } from './genome.js';
import { renderGenome, contactSheet, type RenderOptions } from './renderer.js';
import { RubricEvaluator, MultiTargetEvaluator, type FitnessScore } from './vision.js';
import { pickWinner, promoteToSkin, backupSkin, rollback, type PromotionResult } from './promoter.js';
import { logLineage, recordMutation, recordPromotion, readLineageTail, lineageStats } from './lineage.js';

// ---------------------------------------------------------------------------
// Existing: Lesson-distillation Evolver
// ---------------------------------------------------------------------------

export interface EvolverConfig {
  maxLessonsInPrefix: number;
  lessonRetentionDays: number;
  syncToClaudeLessons: boolean;
  globalLessonsPath: string;
  minSeverityToStore: 'all' | 'error_only';
}

const DEFAULT_CONFIG: EvolverConfig = {
  maxLessonsInPrefix: 5,
  lessonRetentionDays: 30,
  syncToClaudeLessons: true,
  globalLessonsPath: join(homedir(), '.claude', 'lessons.md'),
  minSeverityToStore: 'all',
};

interface DistilledLesson {
  lesson: string;
  tags: string[];
  severity: 'error' | 'warning' | 'info';
}

const BLOCKED_PATTERN = /BLOCKED:\s*(.+)/;
const FATAL_PATTERN = /FATAL iteration \d+:\s*(.+)/;
const FAILED_PATTERN = /Iteration \d+ FAILED.*:\s*(.+)/i;
const TOOL_ERROR_PATTERN = /Tool error:\s*(.+)/i;

function distillLesson(output: LoopOutput, feedback?: string): DistilledLesson | null {
  if (feedback && feedback.trim()) {
    return {
      lesson: feedback.trim(),
      tags: ['user_feedback'],
      severity: 'warning',
    };
  }

  const summary = output.summary ?? '';

  switch (output.status) {
    case 'error': {
      const blockedMatch = BLOCKED_PATTERN.exec(summary);
      const fatalMatch = FATAL_PATTERN.exec(summary);
      const failedMatch = FAILED_PATTERN.exec(summary);
      const toolMatch = TOOL_ERROR_PATTERN.exec(summary);

      let extracted =
        blockedMatch?.[1] ??
        fatalMatch?.[1] ??
        failedMatch?.[1] ??
        toolMatch?.[1] ??
        summary.slice(0, 200);

      if (!extracted.trim()) {
        extracted = 'loop failed without a clear summary';
      }

      return {
        lesson: `Loop error after ${output.iterations} iterations: ${extracted}`,
        tags: ['error', 'loop_failure'],
        severity: 'error',
      };
    }

    case 'max_iterations': {
      const hint = summary.slice(0, 150).trim();
      return {
        lesson: `Loop hit max iterations (${output.iterations}): ${hint || 'no summary captured'}`,
        tags: ['max_iterations', 'loop_incomplete'],
        severity: 'warning',
      };
    }

    case 'complete': {
      const filesModified = output.filesModified ?? [];
      if (filesModified.length === 0) {
        if (summary.length > 10) {
          return {
            lesson: `Completed in ${output.iterations} iters (${output.model}): ${summary.slice(0, 120)}`,
            tags: ['complete', 'no_files_modified'],
            severity: 'info',
          };
        }
        return null;
      }

      const extensions = [
        ...new Set(filesModified.map((f) => f.split('.').pop() ?? 'unknown')),
      ];
      const topDirs = [
        ...new Set(filesModified.map((f) => f.split('/').slice(-2, -1)[0] ?? 'root')),
      ];

      const lesson =
        `Completed in ${output.iterations} iters: modified ${filesModified.length} files` +
        ` (${extensions.join(', ')}) in ${topDirs.join(', ')}`;

      return {
        lesson,
        tags: ['complete', ...extensions.map((e) => `ext:${e}`)],
        severity: 'info',
      };
    }

    case 'running':
      return null;

    default:
      return null;
  }
}

async function appendToGlobalLessons(
  lesson: string,
  lessonsPath: string,
  sessionId?: string,
): Promise<void> {
  const date = new Date().toISOString().split('T')[0];
  const source = sessionId ? `gzal session ${sessionId.slice(0, 8)}` : 'gzal';
  const line = `- [${date}] ${source}: ${lesson}\n`;

  const dir = join(lessonsPath, '..');
  try {
    await access(dir);
  } catch {
    await mkdir(dir, { recursive: true });
  }

  await appendFile(lessonsPath, line, 'utf-8');
}

export class Evolver {
  private readonly store: MemoryStore;
  private readonly config: EvolverConfig;
  private currentSessionId?: string;

  constructor(store: MemoryStore, config?: Partial<EvolverConfig>) {
    this.store = store;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  setSessionId(sessionId: string): void {
    this.currentSessionId = sessionId;
  }

  async ingest(result: LoopOutput, feedback?: string): Promise<EvolveMemoryEntry | null> {
    if (
      this.config.minSeverityToStore === 'error_only' &&
      result.status !== 'error' &&
      result.status !== 'max_iterations' &&
      !feedback
    ) {
      return null;
    }

    const distilled = distillLesson(result, feedback);
    if (!distilled) return null;

    const entry = await this.store.add({
      lesson: distilled.lesson,
      source: feedback ? 'user_feedback' : 'loop_output',
      tags: distilled.tags,
      keywords: extractKeywords(distilled.lesson),
      sessionId: this.currentSessionId,
      loopStatus: result.status,
    });

    if (this.config.syncToClaudeLessons) {
      try {
        await appendToGlobalLessons(
          distilled.lesson,
          this.config.globalLessonsPath,
          this.currentSessionId,
        );
      } catch {
        // Non-fatal
      }
    }

    return entry;
  }

  async ingestCorrection(correction: string, context?: string): Promise<EvolveMemoryEntry> {
    const lesson = context ? `${correction} (context: ${context})` : correction;

    const entry = await this.store.add({
      lesson,
      source: 'correction',
      tags: ['correction', 'user_override'],
      keywords: extractKeywords(lesson),
      sessionId: this.currentSessionId,
    });

    if (this.config.syncToClaudeLessons) {
      try {
        await appendToGlobalLessons(
          `[CORRECTION] ${lesson}`,
          this.config.globalLessonsPath,
          this.currentSessionId,
        );
      } catch {
        // Non-fatal
      }
    }

    return entry;
  }

  getLessonsPrefix(maxLessons?: number): string {
    return `[LESSONS_PENDING:${maxLessons ?? this.config.maxLessonsInPrefix}]`;
  }

  async buildLessonsPrefix(maxLessons?: number): Promise<string> {
    const n = maxLessons ?? this.config.maxLessonsInPrefix;
    const lessons = await this.getRecentLessons(n);

    if (lessons.length === 0) {
      return '';
    }

    const now = Date.now();
    const retentionMs = this.config.lessonRetentionDays * 24 * 60 * 60 * 1000;
    const fresh = lessons.filter(
      (l) => now - new Date(l.timestamp).getTime() < retentionMs,
    );

    if (fresh.length === 0) return '';

    const lines = fresh.map((l) => {
      const date = l.timestamp.split('T')[0];
      const tag = l.tags[0] ?? 'general';
      return `- [${date}][${tag}] ${l.lesson}`;
    });

    return `## Recent lessons from past sessions\n${lines.join('\n')}\n\n`;
  }

  async getRecentLessons(n?: number): Promise<EvolveMemoryEntry[]> {
    return this.store.recent(n ?? this.config.maxLessonsInPrefix);
  }

  async searchLessons(keyword: string, limit?: number): Promise<EvolveMemoryEntry[]> {
    return this.store.search(keyword, limit ?? 10);
  }

  async readGlobalLessons(): Promise<string | null> {
    try {
      return await readFile(this.config.globalLessonsPath, 'utf-8');
    } catch {
      return null;
    }
  }

  async stats(): Promise<{
    total: number;
    bySource: Record<string, number>;
    lessonRetentionDays: number;
  }> {
    const total = await this.store.count();
    const bySource = await this.store.countBySource();
    return {
      total,
      bySource,
      lessonRetentionDays: this.config.lessonRetentionDays,
    };
  }
}

export function createEvolver(config?: Partial<EvolverConfig>): Evolver {
  const store = new MemoryStore();
  return new Evolver(store, config);
}

// ---------------------------------------------------------------------------
// New: Genetic Evolution Orchestrator
// ---------------------------------------------------------------------------

export interface EvolutionRunConfig {
  populationSize: number;
  target: EvolutionTargetKind;
  nCandidates?: number;
  renderScale?: number;
  parallel?: boolean;
  maxWorkers?: number;
  seed?: number;
  autoPromote?: boolean;
  rollbackOnFail?: boolean;
}

const DEFAULT_RUN_CONFIG: EvolutionRunConfig = {
  populationSize: 8,
  target: 'banner',
  nCandidates: 8,
  renderScale: 24,
  parallel: true,
  maxWorkers: 4,
  seed: undefined,
  autoPromote: false,
  rollbackOnFail: true,
};

export interface CandidateResult {
  genome: Genome;
  rendered: string[];
  score: FitnessScore;
  rank: number;
}

export interface EvolutionRunResult {
  generation: number;
  candidates: CandidateResult[];
  winner: CandidateResult | null;
  promoted: PromotionResult | null;
  contactSheet: string | null;
  elapsedMs: number;
}

export class GeneticEvolver {
  private evaluator: RubricEvaluator;
  private config: EvolutionRunConfig;
  private rng: () => number;

  constructor(config?: Partial<EvolutionRunConfig>) {
    this.config = { ...DEFAULT_RUN_CONFIG, ...config };
    this.evaluator = new RubricEvaluator();
    this.rng = config?.seed !== undefined ? this.seededRng(config.seed) : Math.random;
  }

  private seededRng(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return (s >>> 0) / 0xffffffff;
    };
  }

  /**
   * Mutate a base genome into N candidates with parallel rendering + scoring.
   */
  async run(baseGenome: Genome): Promise<EvolutionRunResult> {
    const start = performance.now();
    const n = this.config.nCandidates ?? this.config.populationSize;
    const candidates = this.spawnCandidates(baseGenome, n);

    // Parallel render + score
    const rendered = await this.renderAndScore(candidates);

    // Rank
    rendered.sort((a, b) => b.score.overall - a.score.overall);
    for (let i = 0; i < rendered.length; i++) {
      rendered[i].rank = i;
    }

    const winner = rendered[0] ?? null;

    // Contact sheet
    const paths = rendered.flatMap((c) => c.rendered);
    const sheetPath = join(
      homedir(),
      'AppData',
      'Local',
      'hermes',
      'ghazal',
      'evolution',
      'candidates',
      `gen${baseGenome.schema.generation ?? 0}_sheet.html`,
    );
    contactSheet(paths, sheetPath, this.config.renderScale ?? 4);

    // Promote
    let promoted: PromotionResult | null = null;
    if (winner && this.config.autoPromote) {
      backupSkin();
      try {
        promoted = promoteToSkin(winner.genome);
        if (promoted.promoted) {
          recordPromotion(winner.genome, winner.score);
        }
      } catch (err) {
        if (this.config.rollbackOnFail) {
          rollback();
        }
        promoted = { promoted: false, genome: winner.genome, reason: String(err) };
      }
    }

    // Lineage
    recordMutation(
      rendered.map((c) => c.genome),
      rendered.map((c) => c.score),
      this.config.target,
    );

    const elapsedMs = performance.now() - start;
    return {
      generation: baseGenome.schema.generation ?? 0,
      candidates: rendered,
      winner,
      promoted,
      contactSheet: sheetPath,
      elapsedMs,
    };
  }

  private spawnCandidates(base: Genome, n: number): Genome[] {
    const out: Genome[] = [];
    for (let i = 0; i < n; i++) {
      const g = {
        schema: {
          ...JSON.parse(JSON.stringify(base.schema)),
          generation: (base.schema.generation ?? 0) + 1,
          seed: Math.floor(this.rng() * 1e8),
        },
        meta: {
          ...base.meta,
          candidate: i,
          parents: [base.meta?.candidate ?? 'root'],
          mutated_at: new Date().toISOString(),
        },
      };
      out.push(g as Genome);
    }
    return out;
  }

  private async renderAndScore(candidates: Genome[]): Promise<CandidateResult[]> {
    const opts: RenderOptions = {
      scale: this.config.renderScale,
      outDir: join(homedir(), 'AppData', 'Local', 'hermes', 'ghazal', 'evolution', 'candidates'),
    };

    const results: CandidateResult[] = [];
    for (const c of candidates) {
      const rendered = renderGenome(c, opts);
      const score = await this.evaluator.evaluate(c, rendered.map((r) => r.path));
      results.push({ genome: c, rendered: rendered.map((r) => r.path), score, rank: -1 });
    }
    return results;
  }
}

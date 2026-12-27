/**
 * vision.ts — Vision analysis integration for fitness scoring.
 *
 * Provides multi-criteria fitness evaluation for evolved candidates.
 * Designed to be called by external vision tools (CLIP, aesthetic scorers,
 * custom rubrics) via file paths or inline data.
 */

import { Genome, type EvolutionTargetKind } from './genome.js';

export interface FitnessCriteria {
  name: string;
  weight: number;
}

export interface FitnessScore {
  overall: number;           // 0..1
  perCriterion: Record<string, number>;
  rationale?: string;
}

export interface VisionEvaluator {
  evaluate(genome: Genome, renderedPaths: string[]): Promise<FitnessScore>;
}

// ---------------------------------------------------------------------------
// Built-in rubric evaluator (deterministic, no model deps)
// ---------------------------------------------------------------------------

const DEFAULT_CRITERIA: FitnessCriteria[] = [
  { name: 'symmetry', weight: 0.25 },
  { name: 'contrast', weight: 0.25 },
  { name: 'density', weight: 0.20 },
  { name: 'variety', weight: 0.15 },
  { name: 'coherence', weight: 0.15 },
];

export class RubricEvaluator implements VisionEvaluator {
  constructor(private criteria = DEFAULT_CRITERIA) {}

  async evaluate(genome: Genome, _renderedPaths: string[]): Promise<FitnessScore> {
    const scores: Record<string, number> = {};
    const { emblem, palette, ascii } = genome.schema;

    const rows = emblem?.rows ?? ascii?.rows ?? [];
    const pal = palette ?? ascii?.palette ?? [];

    // symmetry: compare left/right halves
    scores.symmetry = this.symmetryScore(rows);

    // contrast: palette diversity + row length variance
    scores.contrast = Math.min(1, pal.length / 8) * (rows.length > 0 ? 1 : 0);

    // density: fraction of non-whitespace characters
    scores.density = this.densityScore(rows);

    // variety: unique character count vs total
    scores.variety = this.varietyScore(rows);

    // coherence: penalise empty rows, reward consistent structure
    scores.coherence = this.coherenceScore(rows);

    const weighted = this.criteria.reduce((sum, c) => sum + (scores[c.name] ?? 0) * c.weight, 0);
    return {
      overall: Math.max(0, Math.min(1, weighted)),
      perCriterion: scores,
      rationale: `rubric over ${this.criteria.map((c) => c.name).join(', ')}`,
    };
  }

  private symmetryScore(rows: string[]): number {
    if (!rows.length) return 0;
    let score = 0;
    for (const row of rows) {
      const half = Math.floor(row.length / 2);
      const left = row.slice(0, half);
      const right = row.slice(-half).split('').reverse().join('');
      score += left === right ? 1 : 0;
    }
    return score / rows.length;
  }

  private densityScore(rows: string[]): number {
    if (!rows.length) return 0;
    const total = rows.reduce((s, r) => s + r.length, 0);
    const nonSpace = rows.reduce((s, r) => s + [...r].filter((c) => c !== ' ' && c !== '\t').length, 0);
    return total > 0 ? nonSpace / total : 0;
  }

  private varietyScore(rows: string[]): number {
    if (!rows.length) return 0;
    const chars = new Set(rows.join('').replace(/\s/g, ''));
    const total = rows.join('').replace(/\s/g, '').length;
    return total > 0 ? Math.min(1, chars.size / Math.min(total, 32)) : 0;
  }

  private coherenceScore(rows: string[]): number {
    if (!rows.length) return 0;
    const empty = rows.filter((r) => r.trim().length === 0).length;
    return 1 - empty / rows.length;
  }
}

// ---------------------------------------------------------------------------
// Multi-target evaluator
// ---------------------------------------------------------------------------

export class MultiTargetEvaluator {
  constructor(
    private evaluators: Map<EvolutionTargetKind, VisionEvaluator>,
    private weights: Map<EvolutionTargetKind, number> = new Map(),
  ) {}

  async evaluate(genome: Genome, paths: string[]): Promise<FitnessScore> {
    const kind = genome.schema.kind;
    const evaluator = this.evaluators.get(kind);
    if (!evaluator) {
      return { overall: 0, perCriterion: {}, rationale: `no evaluator for ${kind}` };
    }
    const w = this.weights.get(kind) ?? 1;
    const score = await evaluator.evaluate(genome, paths);
    return {
      overall: Math.max(0, Math.min(1, score.overall * w)),
      perCriterion: score.perCriterion,
      rationale: score.rationale,
    };
  }
}

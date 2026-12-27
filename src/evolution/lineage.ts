/**
 * lineage.ts — Lineage tracking for evolution runs.
 *
 * Logs every mutation/promotion event so evolution is monotonic
 * (winners only) and auditable.
 */

import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

import { Genome, genomeId, type EvolutionTargetKind } from './genome.js';
import { type FitnessScore } from './vision.js';

const LINEAGE = join(homedir(), 'AppData', 'Local', 'hermes', 'ghazal', 'evolution', 'lineage.jsonl');

export interface LineageEntry {
  ts: string;
  event: 'mutate' | 'promote' | 'render' | 'rollback';
  generation: number;
  candidate?: number;
  genomeId?: string;
  seed?: number;
  marks?: Record<string, string>;
  fitness?: number;
  rationale?: string;
  target?: EvolutionTargetKind;
}

export function logLineage(entry: LineageEntry): void {
  ensureLineageDir();
  appendFileSync(LINEAGE, JSON.stringify(entry) + '\n', 'utf-8');
}

export function readLineageTail(n = 20): LineageEntry[] {
  if (!existsSync(LINEAGE)) return [];
  const raw = readFileSync(LINEAGE, 'utf-8').trim();
  if (!raw) return [];
  const lines = raw.split('\n');
  const tail = lines.slice(-n);
  return tail.map((l: string) => JSON.parse(l) as LineageEntry);
}

export function lineageStats(): { generations: number; events: number; lastTs?: string } {
  if (!existsSync(LINEAGE)) return { generations: 0, events: 0 };
  const raw = readFileSync(LINEAGE, 'utf-8').trim();
  if (!raw) return { generations: 0, events: 0 };
  const lines = raw.split('\n');
  let maxGen = 0;
  let lastTs: string | undefined;
  for (const l of lines) {
    const e = JSON.parse(l) as LineageEntry;
    if (e.generation > maxGen) maxGen = e.generation;
    if (!lastTs || e.ts > lastTs) lastTs = e.ts;
  }
  return { generations: maxGen, events: lines.length, lastTs };
}

function ensureLineageDir(): void {
  mkdirSync(dirname(LINEAGE), { recursive: true });
}

export function recordMutation(
  genomes: Genome[],
  scores: FitnessScore[],
  target: EvolutionTargetKind,
): void {
  for (let i = 0; i < genomes.length; i++) {
    logLineage({
      ts: new Date().toISOString(),
      event: 'mutate',
      generation: genomes[i].schema.generation ?? 0,
      candidate: i,
      genomeId: genomeId(genomes[i]),
      seed: genomes[i].schema.seed,
      marks: genomes[i].schema.marks,
      fitness: scores[i]?.overall,
      rationale: scores[i]?.rationale,
      target,
    });
  }
}

export function recordPromotion(genome: Genome, score: FitnessScore): void {
  logLineage({
    ts: new Date().toISOString(),
    event: 'promote',
    generation: genome.schema.generation ?? 0,
    genomeId: genomeId(genome),
    marks: genome.schema.marks,
    fitness: score.overall,
    rationale: score.rationale,
    target: genome.schema.kind,
  });
}

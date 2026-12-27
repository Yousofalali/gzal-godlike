/**
 * promoter.ts — Genome promotion to ghazal.yaml skin.
 *
 * Handles selection, fitness scoring, and writing the winning genome
 * into the live skin so the next session renders the evolved mark.
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

import { Genome, genomeId, type EvolutionTargetKind } from './genome.js';
import { type FitnessScore } from './vision.js';

const SKIN = join(homedir(), 'AppData', 'Local', 'hermes', 'skins', 'ghazal.yaml');

export interface PromotionResult {
  promoted: boolean;
  genome: Genome;
  reason: string;
}

export function scoreGenome(score: FitnessScore): number {
  return Math.max(0, Math.min(1, score.overall));
}

export function pickWinner(
  genomes: Genome[],
  scores: FitnessScore[],
): { genome: Genome; score: FitnessScore; index: number } {
  if (!genomes.length || genomes.length !== scores.length) {
    throw new Error('genomes and scores must be same length');
  }
  let best = 0;
  for (let i = 1; i < scores.length; i++) {
    if (scores[i].overall > scores[best].overall) best = i;
  }
  return { genome: genomes[best], score: scores[best], index: best };
}

export function promoteToSkin(genome: Genome): PromotionResult {
  const gid = genomeId(genome);
  const kind = genome.schema.kind;

  if (kind !== 'banner') {
    return { promoted: false, genome, reason: `promotion for ${kind} not yet implemented` };
  }

  // Load existing skin
  let skin: Record<string, string> = {};
  if (existsSync(SKIN)) {
    try {
      const raw = readFileSync(SKIN, 'utf-8');
      for (const line of raw.split('\n')) {
        const m = line.match(/^(\w+):\s*(.*)$/);
        if (m) skin[m[1]] = m[2].trim();
      }
    } catch {
      // ignore parse errors; we'll overwrite
    }
  }

  // Build banner_hero markup from emblem rows + palette
  const rows = genome.schema.emblem?.rows ?? [];
  const pal = genome.schema.palette ?? [];
  const hero = rows
    .map((r, i) => `[${pal[i % pal.length]}]${r}[/]`)
    .join('\n');

  skin['banner_hero'] = hero;
  skin['banner_generation'] = String(genome.schema.generation ?? 0);
  skin['banner_genome_id'] = gid;

  // Write back
  ensureSkinDir();
  const lines = Object.entries(skin)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  writeFileSync(SKIN, lines + '\n', 'utf-8');

  return { promoted: true, genome, reason: `wrote ${gid} to ghazal.yaml banner_hero` };
}

function ensureSkinDir(): void {
  mkdirSync(dirname(SKIN), { recursive: true });
}

export function rollback(skinPath = SKIN): void {
  const backup = `${skinPath}.bak`;
  if (existsSync(backup)) {
    writeFileSync(skinPath, readFileSync(backup, 'utf-8'), 'utf-8');
  }
}

export function backupSkin(skinPath = SKIN): void {
  if (existsSync(skinPath)) {
    writeFileSync(`${skinPath}.bak`, readFileSync(skinPath, 'utf-8'), 'utf-8');
  }
}

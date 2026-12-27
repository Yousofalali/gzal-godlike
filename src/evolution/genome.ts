/**
 * genome.ts — Genetic representation for visual evolution targets.
 *
 * Supports multiple evolution targets:
 *   - banner    (emblem rows + amber palette + marks)
 *   - tui_theme (color pairs, style hints)
 *   - ascii_art (character grids with palette)
 *   - sound_palette (note sequences + timbres)
 */

export type EvolutionTargetKind = 'banner' | 'tui_theme' | 'ascii_art' | 'sound_palette';

export interface GenomeSchema {
  kind: EvolutionTargetKind;
  generation: number;
  seed?: number;
  fitness?: number;
  marks?: Record<string, string>;
  palette?: string[];
  emblem?: { rows: string[] };
  theme?: Record<string, unknown>;
  ascii?: { rows: string[]; palette: string[] };
  sound?: { notes: number[]; timbre: string };
}

export interface GenomeMeta {
  candidate?: number;
  parents?: string[];
  mutated_at?: string;
}

export interface Genome {
  schema: GenomeSchema;
  meta: GenomeMeta;
}

export function isGenome(obj: unknown): obj is Genome {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'schema' in obj &&
    'meta' in obj &&
    typeof (obj as Genome).schema === 'object' &&
    (obj as Genome).schema !== null &&
    'kind' in (obj as Genome).schema
  );
}

export function cloneGenome(g: Genome): Genome {
  return {
    schema: JSON.parse(JSON.stringify(g.schema)),
    meta: { ...g.meta },
  };
}

export function genomeId(g: Genome): string {
  const raw = JSON.stringify(g.schema);
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    hash = ((hash << 5) - hash + c) | 0;
  }
  return `g${Math.abs(hash).toString(36).padStart(8, '0')}`;
}

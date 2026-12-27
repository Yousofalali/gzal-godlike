/**
 * renderer.ts — Genome → PNG/SVG rendering with Cascadia Code font.
 *
 * Renders banner, TUI theme previews, ASCII art, and sound-palette
 * spectrograms to SVG (rasterisable downstream) for vision inspection.
 */

import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';

import { Genome, type EvolutionTargetKind } from './genome.js';

const FONT = join(homedir(), 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'CascadiaCode.ttf');
const FONT_FALLBACK = join('C:', 'Windows', 'Fonts', 'CascadiaCode.ttf');

let _fontPath: string = '';
function resolveFont(): string {
  if (_fontPath) return _fontPath;
  _fontPath = existsSync(FONT) ? FONT : existsSync(FONT_FALLBACK) ? FONT_FALLBACK : '';
  return _fontPath;
}

export interface RenderOptions {
  scale?: number;
  outDir?: string;
  cols?: number;        // contact-sheet columns
}

export interface RenderResult {
  path: string;
  width: number;
  height: number;
  target: EvolutionTargetKind;
}

function ensureDir(p: string): void {
  mkdirSync(p, { recursive: true });
}

// ---------------------------------------------------------------------------
// Banner renderer
// ---------------------------------------------------------------------------

export function renderBanner(genome: Genome, outPath: string, scale = 24): string {
  const { emblem, palette } = genome.schema;
  if (!emblem?.rows?.length) throw new Error('genome has no emblem rows');

  const rows = emblem.rows;
  const pal = palette ?? ['#E58A0F'];
  const w = Math.max(...rows.map((r) => r.length));
  const imgW = w * (scale / 2 + 2) + 40;
  const imgH = rows.length * (scale + 6) + 40;

  const svg = buildBannerSVG(rows, pal, imgW, imgH, scale);
  ensureDir(dirname(outPath));
  writeFileSync(outPath, svg, 'utf-8');
  return outPath;
}

function buildBannerSVG(rows: string[], pal: string[], w: number, h: number, scale: number): string {
  const cw = scale / 2 + 2;
  const lines: string[] = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`);
  lines.push(`<rect width="100%" height="100%" fill="#0A0A0A"/>`);
  lines.push(`<style>text { font-family: "Cascadia Code", "Fira Code", monospace; font-size: ${scale}px; }</style>`);

  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    const color = pal[ri % pal.length].replace(/^bold /, '');
    const y = 20 + ri * (scale + 6);
    for (let ci = 0; ci < row.length; ci++) {
      const ch = row[ci];
      const x = 20 + ci * cw;
      lines.push(`<text x="${x}" y="${y}" fill="${color}">${escapeXml(ch)}</text>`);
    }
  }
  lines.push('</svg>');
  return lines.join('\n');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------------
// Contact sheet
// ---------------------------------------------------------------------------

export function contactSheet(paths: string[], outPath: string, cols = 4): string {
  const cells = paths
    .map((p, i) => {
      const name = dirname(p).split(/[\\/]/).pop() ?? 'candidate';
      return `<div class="cell">
        <div class="label">[${i}] ${escapeXml(name)}</div>
        <div class="preview"><img src="${escapeXml(p)}" alt="candidate ${i}"/></div>
      </div>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<title>Evolution Contact Sheet</title>
<style>
  body { background:#050505; color:#E58A0F; font-family: "Cascadia Code", monospace; }
  .grid { display:grid; grid-template-columns: repeat(${cols}, 1fr); gap:16px; padding:16px; }
  .cell { background:#0A0A0A; border:1px solid #333; padding:8px; }
  .label { font-size:12px; margin-bottom:4px; }
  .preview img { max-width:100%; height:auto; display:block; }
</style></head><body>
<h2>Evolution Candidates</h2>
<div class="grid">${cells}</div>
</body></html>`;

  ensureDir(dirname(outPath));
  writeFileSync(outPath, html, 'utf-8');
  return outPath;
}

// ---------------------------------------------------------------------------
// Generic render dispatcher
// ---------------------------------------------------------------------------

export function renderGenome(genome: Genome, opts: RenderOptions = {}): RenderResult[] {
  const {
    scale = 24,
    outDir = join(homedir(), 'AppData', 'Local', 'hermes', 'ghazal', 'evolution', 'candidates'),
  } = opts;
  ensureDir(outDir);

  const kind = genome.schema.kind;
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const base = join(outDir, `${kind}_${id}`);

  switch (kind) {
    case 'banner': {
      const p = `${base}.svg`;
      renderBanner(genome, p, scale);
      return [{ path: p, width: 0, height: 0, target: kind }];
    }
    case 'ascii_art': {
      const p = `${base}.svg`;
      const rows = genome.schema.ascii?.rows ?? [];
      const pal = genome.schema.ascii?.palette ?? ['#E58A0F'];
      const svg = buildBannerSVG(rows, pal, 800, 600, scale);
      writeFileSync(p, svg, 'utf-8');
      return [{ path: p, width: 800, height: 600, target: kind }];
    }
    default:
      throw new Error(`Unsupported render target: ${kind}`);
  }
}

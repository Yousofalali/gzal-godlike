/**
 * GZL by Steadywrk Labs — Reem ريم
 * Godlike ASCII intro: shmagh-weave gazelle silhouette + banner + text reveal.
 * Runs ~700ms before the Ink TUI mounts. Pure stdout, no React.
 *
 * Exported:
 *   runIntro(opts?)  — awaitable animated intro (weave + typewriter reveal)
 *   INTRO_ART        — static ASCII art string (for tests / headless)
 *   BANNER_LINES     — banner string array (for header re-use)
 */

import { COLORS, SPINNER_FRAMES, shmaghLine, ANIM_TIMING } from './theme.js';

// ---------------------------------------------------------------------------
// ANSI helpers — inline to avoid importing chalk (no dep)
// ---------------------------------------------------------------------------

const isTTY = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;

function ansi(code: string, s: string): string {
  return isTTY ? `\x1b[${code}m${s}\x1b[0m` : s;
}

/** Amber #E58A0F  → 256-color closest = 214 */
function amber(s: string): string { return ansi('38;5;214', s); }
/** Dim amber #9A5C0A → 256-color closest = 130 */
function dimAmber(s: string): string { return ansi('38;5;130', s); }
/** Bright amber #FFB340 → 256-color closest = 220 */
function brightAmber(s: string): string { return ansi('38;5;220', s); }
/** Near-black text */
function dim(s: string): string { return ansi('2', s); }
/** Bold */
function bold(s: string): string { return ansi('1', s); }
/** Italic */
function italic(s: string): string { return ansi('3', s); }
/** Erase current line, carriage return */
const CR_ERASE = isTTY ? '\r\x1b[2K' : '\r';

// ---------------------------------------------------------------------------
// Gazelle ASCII art — godlike detail, shmagh-weave containment, corner ornaments
// 78 cols wide, 22 rows tall
// ---------------------------------------------------------------------------

export const INTRO_ART: string = [
  '',
  '  ' + amber('╔' + '═'.repeat(74) + '╗'),
  '  ' + amber('║') + dimAmber('◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇') + amber('║'),
  '  ' + amber('║') + '                                                              ' + amber('║'),
  '  ' + amber('║') + '          ' + brightAmber('         /\\    _,,,---,,_           ') + '          ' + amber('║'),
  '  ' + amber('║') + '          ' + brightAmber("  /  \\  /  \\  ,'Reem rim         `") + '          ' + amber('║'),
  '  ' + amber('║') + '          ' + brightAmber(' /    \\/    \\/   sovereign   \\') + '          ' + amber('║'),
  '  ' + amber('║') + '          ' + brightAmber('|   ◈  ◈  ◈  |   agent       |') + '          ' + amber('║'),
  '  ' + amber('║') + '          ' + brightAmber('|   |\\_/|\\_/| |   Aqaba      |') + '          ' + amber('║'),
  '  ' + amber('║') + '          ' + brightAmber(' \\  / \\ / \\  |              |') + '          ' + amber('║'),
  '  ' + amber('║') + '          ' + brightAmber("  '=  v  =  /`\\___       _,/") + '          ' + amber('║'),
  '  ' + amber('\xe2\x95\x91') + '          ' + brightAmber("      |      \\\\_/~~'------\\'") + '          ' + amber('\xe2\x95\x91'),
  '  ' + amber('║') + '          ' + brightAmber('     / \\                  ') + '          ' + amber('║'),
  '  ' + amber('║') + '                                                              ' + amber('║'),
  '  ' + amber('║') + '          ' + bold('G Z A L') + '  ·  sovereign coding agent  ·  Aqaba  ' + amber('║'),
  '  ' + amber('║') + '                                                              ' + amber('║'),
  '  ' + amber('║') + dimAmber('◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇─◈─◇') + amber('║'),
  '  ' + amber('╚' + '═'.repeat(74) + '╝'),
  '',
].join('\n');

export const BANNER_LINES: string[] = [
  brightAmber('𓃰') + '  ' + bold('G Z A L') + '  ·  sovereign coding agent  ·  Aqaba',
  dim('amber discipline · Reem rim · shmagh-weave precision'),
];

// ---------------------------------------------------------------------------
// Frame sequence — shmagh-weave "loading" animation with gazelle gallop
// 16 frames, each ~35ms → ~560ms total, then hold 40ms = ~600ms
// ---------------------------------------------------------------------------

/** Each frame is one line of shmagh weave growing right, then contracting. */
function buildWeaveFrames(width: number): string[] {
  const unit = '◇─◈─';
  const frames: string[] = [];

  // Grow phase: 6 steps from empty to full width
  for (let i = 1; i <= 6; i++) {
    const len = Math.floor((width * i) / 6);
    const bar = (unit.repeat(Math.ceil(len / unit.length)) + '◇').slice(0, len);
    frames.push(dimAmber(bar));
  }

  // Pulse phase: alternate bright/dim at full width 6×
  const full = (unit.repeat(Math.ceil(width / unit.length)) + '◇').slice(0, width);
  for (let i = 0; i < 6; i++) {
    frames.push(i % 2 === 0 ? amber(full) : dimAmber(full));
  }

  // Gazelle gallop frames — 4 frames of motion
  const gallop = [
    brightAmber('𓃰 · · '),
    brightAmber('· 𓃰 · '),
    brightAmber('· · 𓃰'),
    brightAmber('· 𓃰 · '),
  ];
  for (const g of gallop) {
    frames.push(g + dim(' initializing…'));
  }

  return frames;
}

// ---------------------------------------------------------------------------
// sleep helper
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

// ---------------------------------------------------------------------------
// runIntro
// ---------------------------------------------------------------------------

export interface IntroOptions {
  /**
   * Terminal width for the weave bar.
   * Defaults to stdout.columns ?? 78.
   */
  width?: number;
  /**
   * Total duration in ms. Default 600.
   * The animation will fit its frames into this budget.
   */
  durationMs?: number;
  /**
   * If true, skip animation entirely (CI / --no-tty).
   * The static art is printed once and the function returns immediately.
   */
  skip?: boolean;
}

/**
 * Print the shmagh-weave gazelle intro and animate the weave bar.
 * Returns when complete (~600ms or immediately if skip=true).
 */
export async function runIntro(opts: IntroOptions = {}): Promise<void> {
  const width = opts.width ?? (process.stdout.columns ?? 78);
  const durationMs = opts.durationMs ?? ANIM_TIMING.introDuration;

  if (!isTTY || opts.skip) {
    // Non-interactive: print static art and exit immediately
    process.stdout.write(INTRO_ART + '\n\n');
    return;
  }

  // Clear screen to give the intro a clean stage
  process.stdout.write('\x1b[2J\x1b[H');

  // Print static art block
  process.stdout.write(INTRO_ART + '\n');

  // Animate the weave bar beneath the art
  const frames = buildWeaveFrames(Math.min(width - 2, 74));
  const frameDelay = Math.floor(durationMs / frames.length);

  for (const frame of frames) {
    process.stdout.write(CR_ERASE + '  ' + frame);
    await sleep(frameDelay);
  }

  // Final newline — clear the animation line before Ink mounts
  process.stdout.write(CR_ERASE);

  // Text-reveal: type out the banner tagline character-by-character (godlike
  // reveal effect). ~16ms/char, capped so it never exceeds ~700ms total.
  const tagline = '  𓃰  GZAL — sovereign coding agent · Reem rim · Aqaba';
  const revealMs = Math.min(700, tagline.length * 16);
  const perChar = Math.max(6, Math.floor(revealMs / Math.max(1, tagline.length)));
  let shown = '';
  for (const ch of tagline) {
    shown += ch;
    process.stdout.write(CR_ERASE + brightAmber(shown));
    await sleep(perChar);
  }
  process.stdout.write('\n');

  // Short hold so the eye registers the completed reveal
  await sleep(60);

  // Clear screen again: Ink will take over from here
  process.stdout.write('\x1b[2J\x1b[H');
}

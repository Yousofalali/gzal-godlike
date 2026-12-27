/**
 * gzal AI 2.0 — Ghazal sovereign design tokens
 * Amber on near-black, Jordanian shmagh geometry, gazelle motion.
 *
 * All color values are ANSI-safe hex for Ink's <Text color="..."> prop.
 * Box-drawing and unicode constants are consolidated here so every
 * component draws from the same palette.
 */

// ---------------------------------------------------------------------------
// Color palette
// ---------------------------------------------------------------------------

export const COLORS = {
  /** Primary amber — brand accent, active elements, highlights. */
  amber: '#E58A0F',
  /** Dimmed amber — inactive tabs, secondary text. */
  amberDim: '#9A5C0A',
  /** Bright amber — streaming text highlight, cursor. */
  amberBright: '#FFB340',
  /** Near-black background base. */
  nearBlack: '#0D0D0D',
  /** Surface above near-black: tool panels, status bar bg. */
  surface: '#141414',
  /** Subtle borders and dividers. */
  border: '#2A2A2A',
  /** Scrollback text — dimmed. */
  textDim: '#6B6B6B',
  /** Primary text — assistant and user messages. */
  textPrimary: '#E8E8E0',
  /** Secondary text — timestamps, metadata. */
  textSecondary: '#9A9A8E',
  /** Shmagh red-white woven contrast accent. */
  shmaghRed: '#C0392B',
  /** Success / ok. */
  green: '#27AE60',
  /** Error / critical. */
  red: '#E74C3C',
  /** Warning / caution. */
  yellow: '#F39C12',
  /** Info / neutral. */
  cyan: '#16A085',
  /** Tool call highlight. */
  toolColor: '#8E44AD',
  /** Gazelle motion accent — used for streaming cursor. */
  gazelle: '#D4A017',
} as const;

// ---------------------------------------------------------------------------
// Typography constants
// ---------------------------------------------------------------------------

/** Max width for message content (characters). */
export const MAX_MESSAGE_WIDTH = 120;

/** Status bar height in lines. */
export const STATUS_BAR_LINES = 1;

/** Input box height in lines (including border). */
export const INPUT_BOX_LINES = 3;

// ---------------------------------------------------------------------------
// Widget sizing constants (Ghazal 2.0)
// ---------------------------------------------------------------------------

/** Minimum terminal width for full layout. */
export const MIN_TERM_WIDTH = 60;

/** Minimum terminal height for full layout. */
export const MIN_TERM_HEIGHT = 20;

/** Header height in lines. */
export const HEADER_LINES = 4;

/** Chrome overhead: header + status + input + margins */
export const CHROME_LINES = HEADER_LINES + STATUS_BAR_LINES + INPUT_BOX_LINES + 3;

/** Minimum message list height. */
export const MIN_MESSAGE_HEIGHT = 8;

/** Context bar width (chars). */
export const CONTEXT_BAR_WIDTH = 30;

/** Usage bar width (chars). */
export const USAGE_BAR_WIDTH = 20;

/** Model picker overlay width. */
export const MODEL_PICKER_WIDTH = 44;

/** Command palette width. */
export const COMMAND_PALETTE_WIDTH = 50;

/** Skills panel width. */
export const SKILLS_PANEL_WIDTH = 36;

// ---------------------------------------------------------------------------
// Animation timing constants (Ghazal 2.0)
// ---------------------------------------------------------------------------

/** Intro animation duration (ms). */
export const ANIM_TIMING = {
  introDuration: 600,
  spinnerDiamond: 200,
  spinnerThink: 80,
  typewriterMs: 16,
  revealHoldMs: 60,
  gazelleGallopMs: 35,
  fadeInMs: 120,
  slideInMs: 80,
} as const;

// ---------------------------------------------------------------------------
// Unicode / box-drawing motif set
// ---------------------------------------------------------------------------

/**
 * rem gazelle mark — a stylized gazelle silhouette in Unicode.
 * Used as the logo/brand mark in the header.
 */
export const REM_MARK = '𓃰'; // Egyptian hieroglyph gazelle — widely supported

/** Fallback if hieroglyph glyph doesn't render. */
export const REM_MARK_FALLBACK = '⋈';

/**
 * Shmagh border pattern — repeating diamond + line motif inspired by
 * the Jordanian keffiyeh weave geometry. Used in header and dividers.
 *
 * Pattern: ◇─◈─◇─◈─  (alternating open/filled diamonds with connecting bars)
 */
export const SHMAGH_UNIT = '◇─◈─';

/** Full-width shmagh divider built from repeating units. */
export function shmaghLine(width: number): string {
  const unit = SHMAGH_UNIT;
  const repetitions = Math.ceil(width / unit.length);
  return (unit.repeat(repetitions) + '◇').slice(0, width);
}

/**
 * Corner / border characters for the main panel box.
 * Uses thick Unicode box-drawing for the outer shell.
 */
export const BOX = {
  topLeft: '╔',
  topRight: '╗',
  bottomLeft: '╚',
  bottomRight: '╝',
  horizontal: '═',
  vertical: '║',
  /** Inner divider T-junctions. */
  tLeft: '╠',
  tRight: '╣',
  innerH: '═',
  /** Thin inner borders. */
  thinH: '─',
  thinV: '│',
  thinTL: '┌',
  thinTR: '┐',
  thinBL: '└',
  thinBR: '┘',
} as const;

/** Corner ornaments for gazelle-themed boxes. */
export const CORNER_ORNAMENT = {
  topLeft: '╔═◈',
  topRight: '◈═╗',
  bottomLeft: '╚═◈',
  bottomRight: '◈═╝',
} as const;

// ---------------------------------------------------------------------------
// Spinner frames — amber diamond animation
// ---------------------------------------------------------------------------

/** Custom spinner frames themed with amber diamonds. */
export const SPINNER_FRAMES: string[] = [
  '◇', '◈', '◆', '◈',
];

/** Thinking/processing spinner with directional sweep. */
export const THINKING_FRAMES: string[] = [
  '⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏',
];

/**
 * Gazelle motion frames — gallop sequence for loading states.
 */
export const GAZELLE_FRAMES: string[] = [
  '𓃰 · ·',
  '· 𓃰 ·',
  '· · 𓃰',
  '· 𓃰 ·',
];

/**
 * GZL thinking verbs — FIRST-PERSON Arabic state words (GZL speaks as itself,
 * "I …", since it is relaying its own cognition). Each entry is wrapped in
 * Unicode RTL isolates (U+2067 … U+2069) so the Arabic renders as a clean
 * right-to-left island and does NOT get bidi-reordered against the Latin
 * transliteration that follows — this is what makes mixed AR/Latin lines render
 * correctly in a terminal. Transliteration is a graceful fallback for fonts
 * without strong Arabic coverage.
 *
 * Form: ⟦RTL أفعل RTL⟧ translit   (· gloss in comment).
 * Cycled every ~1.4s while reasoning, so the contemplation "morphs".
 */
const _RLI = '\u2067'; // RIGHT-TO-LEFT ISOLATE
const _PDI = '\u2069'; // POP DIRECTIONAL ISOLATE
export const THINKING_VERBS: string[] = [
  `${_RLI}أتأمّل${_PDI} ataʾammal`,   // I contemplate
  `${_RLI}أفكّر${_PDI} ufakkir`,      // I think
  `${_RLI}أتدبّر${_PDI} atadabbar`,   // I ponder deeply
  `${_RLI}أنسج${_PDI} ansij`,         // I weave (the shmagh metaphor)
  `${_RLI}أستنبط${_PDI} astanbiṭ`,    // I deduce / infer
  `${_RLI}أحوك${_PDI} aḥūk`,          // I thread together
  `${_RLI}أستبصر${_PDI} astabṣir`,    // I gain insight
  `${_RLI}أتبصّر${_PDI} atabaṣṣar`,   // I discern
  `${_RLI}أحدس${_PDI} aḥdis`,         // I intuit
  `${_RLI}أتمعّن${_PDI} atamaʿʿan`,   // I examine closely
  `${_RLI}أستجلي${_PDI} astajlī`,     // I illuminate / clarify
  `${_RLI}أتروّى${_PDI} atarawwā`,    // I deliberate with care
];

// ---------------------------------------------------------------------------
// Status icons
// ---------------------------------------------------------------------------

export const STATUS_ICONS = {
  idle:        '○',
  thinking:    '◈',
  streaming:   '◆',
  tool_running:'⟳',
  error:       '✗',
  done:        '✓',
} as const;

// ---------------------------------------------------------------------------
// Role prefixes
// ---------------------------------------------------------------------------

export const ROLE_PREFIX = {
  user:      '▸ You',
  assistant: `${REM_MARK} rem`,
  system:    '⚙ System',
  tool:      '⚙ Tool',
} as const;

// ---------------------------------------------------------------------------
// Keybind display strings
// ---------------------------------------------------------------------------

export const KEYBINDS = [
  { key: 'Enter',   action: 'send'       },
  { key: 'Ctrl+C',  action: 'quit'       },
  { key: 'Ctrl+L',  action: 'clear'      },
  { key: 'Ctrl+T',  action: 'tool log'   },
  { key: 'Ctrl+M',  action: 'model'      },
  { key: 'Ctrl+K',  action: 'cancel'     },
  { key: 'Ctrl+R',  action: 're-run'     },
  { key: 'PgUp',    action: 'scroll up'  },
  { key: 'PgDn',    action: 'scroll dn'  },
] as const;

// ---------------------------------------------------------------------------
// Cost formatting helper
// ---------------------------------------------------------------------------

export function formatCostUsd(tokens: number, ratePerMillion: number): string {
  const cost = (tokens / 1_000_000) * ratePerMillion;
  if (cost < 0.001) return '<$0.001';
  return `$${cost.toFixed(3)}`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000)     return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

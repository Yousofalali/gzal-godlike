/**
 * gzal `cards` command — pretty-print model + agent system cards.
 *
 * Subcommands:
 *   gzal cards                  — all cards (models + agents)
 *   gzal cards models           — model cards only
 *   gzal cards agents           — agent persona cards only
 *   gzal cards model <id>       — single model lookup
 *   gzal cards agent <id>       — single agent lookup
 *
 * Wiring line for cli.ts:
 *   case 'cards': { await cmdCardsCmd(positional, flags); break; }
 * Handler:
 *   async function cmdCardsCmd(positional: string[], flags: Map<string, string | boolean>): Promise<void> {
 *     const { cmdCards } = await import('./commands/cards.js');
 *     await cmdCards({ positional, flags });
 *   }
 */

import {
  MODEL_CARDS,
  AGENT_CARDS,
  getModelCard,
  getAgentCard,
  type ModelCard,
  type AgentCard,
  type AgentPersona,
} from '../system-cards/index.js';
import { COLORS, BOX, STATUS_ICONS, REM_MARK, shmaghLine } from '../tui/theme.js';

// ---------------------------------------------------------------------------
// ANSI helpers — TTY-aware, NO_COLOR respected
// ---------------------------------------------------------------------------

const isTTY = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;

function ansi(r: number, g: number, b: number, text: string): string {
  if (!isTTY) return text;
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function c(hex: string, text: string): string {
  const [r, g, b] = hexToRgb(hex);
  return ansi(r, g, b, text);
}

function bold(s: string): string { return isTTY ? `\x1b[1m${s}\x1b[0m` : s; }
function dim(s: string): string  { return isTTY ? `\x1b[2m${s}\x1b[0m` : s; }

const amber      = (s: string) => c(COLORS.amber, s);
const amberDim   = (s: string) => c(COLORS.amberDim, s);
const green      = (s: string) => c(COLORS.green, s);
const red        = (s: string) => c(COLORS.red, s);
const yellow     = (s: string) => c(COLORS.yellow, s);
const textPrimary   = (s: string) => c(COLORS.textPrimary, s);
const textSecondary = (s: string) => c(COLORS.textSecondary, s);
const borderC    = (s: string) => c(COLORS.border, s);
const toolColor  = (s: string) => c(COLORS.toolColor, s);
const cyan       = (s: string) => c(COLORS.cyan, s);

// ---------------------------------------------------------------------------
// Layout helpers
// ---------------------------------------------------------------------------

const COL_WIDTH = 82;

function line(content = ''): void { process.stdout.write(content + '\n'); }
function divider(): void { line(borderC(shmaghLine(COL_WIDTH))); }
function blankLine(): void { line(); }

function header(label: string): void {
  line(`  ${bold(amber(label.toUpperCase()))}`);
}

function kv(key: string, value: string, note?: string): void {
  const k = textSecondary(key.padEnd(22));
  const notePart = note ? dim(`  ${note}`) : '';
  line(`    ${BOX.thinV}  ${k} ${textPrimary(value)}${notePart}`);
}

function badge(text: string, color: (s: string) => string): string {
  return color(`[${text}]`);
}

// ---------------------------------------------------------------------------
// Tier badge colors
// ---------------------------------------------------------------------------

function tierBadge(tier: ModelCard['tier']): string {
  switch (tier) {
    case 'flagship': return badge('flagship', amber);
    case 'balanced': return badge('balanced', green);
    case 'fast':     return badge('fast', cyan);
    case 'free':     return badge('free', yellow);
  }
}

function routerTierColor(rt: ModelCard['routerTier']): string {
  switch (rt) {
    case 'architecture': return amber(rt);
    case 'implement':    return green(rt);
    case 'guard':        return yellow(rt);
    case 'research':     return cyan(rt);
    case 'auto':         return textSecondary(rt);
  }
}

// ---------------------------------------------------------------------------
// Model card renderer
// ---------------------------------------------------------------------------

function renderModelCard(m: ModelCard): void {
  divider();
  line(
    `  ${bold(amber(m.name))}  ${tierBadge(m.tier)}  ` +
    `${dim(m.provider.toUpperCase())}  ${amberDim(m.id)}`,
  );
  divider();

  // Context + output
  const ctx = m.contextWindow >= 1_000_000
    ? `${(m.contextWindow / 1_000_000).toFixed(1)}M`
    : `${(m.contextWindow / 1_000).toFixed(0)}K`;
  const out = `${(m.maxOutputTokens / 1_000).toFixed(0)}K`;
  kv('context window', ctx + ' tokens');
  kv('max output', out + ' tokens');

  // Pricing
  if (m.pricing.inputUsdPerM === 0 && m.pricing.outputUsdPerM === 0) {
    const dailyStr = m.pricing.freeDailyTokens
      ? `${(m.pricing.freeDailyTokens / 1_000_000).toFixed(0)}M tokens/day free`
      : 'rate-limited (RPM cap)';
    kv('pricing', green('FREE'), dailyStr);
    if (m.pricing.freeRpm) kv('rate limit', `${m.pricing.freeRpm} req/min`);
  } else {
    kv('input price',  `$${m.pricing.inputUsdPerM}/M tokens`);
    kv('output price', `$${m.pricing.outputUsdPerM}/M tokens`);
    if (m.pricing.cacheReadUsdPerM !== undefined) {
      kv('cache read',   `$${m.pricing.cacheReadUsdPerM}/M tokens`);
      kv('cache write',  `$${m.pricing.cacheWriteUsdPerM ?? '?'}/M tokens`);
    }
  }

  // Capabilities
  const caps = m.capabilities.map((cap) => toolColor(cap.replace(/_/g, ' '))).join('  ');
  kv('capabilities', caps);

  // Router tier
  kv('router tier', routerTierColor(m.routerTier));

  // Best for
  kv('best for', m.bestFor.slice(0, 3).map((b) => textSecondary(b)).join(dim(' · ')));

  // Notes
  if (m.notes) {
    kv('notes', dim(m.notes.length > 70 ? m.notes.slice(0, 70) + '…' : m.notes));
  }

  blankLine();
}

// ---------------------------------------------------------------------------
// Agent card renderer
// ---------------------------------------------------------------------------

function renderAgentCard(a: AgentCard): void {
  divider();
  line(
    `  ${bold(amber(a.name))}  ${badge(a.id, toolColor)}  ` +
    `${dim('→')} ${amberDim(a.preferredModel)}`,
  );
  divider();

  kv('persona id',       a.id);
  kv('description',      a.description.length > 60 ? a.description.slice(0, 60) + '…' : a.description);
  kv('preferred model',  textPrimary(a.preferredModel));
  kv('fallback model',   dim(a.fallbackModel));
  kv('router tier',      routerTierColor(a.routerTier));
  kv('max iterations',   `${a.maxIterations}`);
  kv('max budget',       `$${a.maxBudgetUsd.toFixed(2)}`);
  kv('allowed tools',    a.allowedTools.join(dim(' · ')));

  // Use cases
  const ucLine = a.useCases.slice(0, 3).map((u) => textSecondary(u)).join(dim(' · '));
  kv('use cases',        ucLine);

  // System prompt preview (first 80 chars)
  const promptPreview = a.systemPromptPrefix.slice(0, 80).replace(/\n/g, ' ');
  kv('system prompt',    dim(promptPreview + (a.systemPromptPrefix.length > 80 ? '…' : '')));

  blankLine();
}

// ---------------------------------------------------------------------------
// Flags type
// ---------------------------------------------------------------------------

interface CardsFlags {
  positional: string[];
  flags: Map<string, string | boolean>;
}

// ---------------------------------------------------------------------------
// cmdCards — exported command function
// ---------------------------------------------------------------------------

export async function cmdCards(opts: CardsFlags): Promise<void> {
  const [sub, id] = opts.positional;

  // Help / list all
  if (!sub || sub === 'all') {
    blankLine();
    line(
      `  ${bold(amber(REM_MARK))} ${bold(amber('gzal'))} ${textSecondary('system cards')}  ` +
      `${dim('model capabilities · agent personas · pricing')}`,
    );
    blankLine();

    line(bold(amber('  MODEL CARDS')));
    blankLine();
    for (const m of MODEL_CARDS) renderModelCard(m);

    line(bold(amber('  AGENT CARDS')));
    blankLine();
    for (const a of AGENT_CARDS) renderAgentCard(a);

    divider();
    line(`  ${STATUS_ICONS.done}  ${green(`${MODEL_CARDS.length} model cards`)}  ${BOX.thinV}  ${STATUS_ICONS.done}  ${green(`${AGENT_CARDS.length} agent cards`)}`);
    blankLine();
    return;
  }

  // Models only
  if (sub === 'models') {
    blankLine();
    line(bold(amber('  MODEL CARDS')));
    blankLine();
    for (const m of MODEL_CARDS) renderModelCard(m);
    divider();
    line(`  ${STATUS_ICONS.done}  ${green(`${MODEL_CARDS.length} model cards`)}`);
    blankLine();
    return;
  }

  // Agents only
  if (sub === 'agents') {
    blankLine();
    line(bold(amber('  AGENT CARDS')));
    blankLine();
    for (const a of AGENT_CARDS) renderAgentCard(a);
    divider();
    line(`  ${STATUS_ICONS.done}  ${green(`${AGENT_CARDS.length} agent cards`)}`);
    blankLine();
    return;
  }

  // Single model lookup
  if (sub === 'model') {
    if (!id) {
      process.stderr.write(red('Usage: gzal cards model <id>\n'));
      process.stderr.write(dim(`Available: ${MODEL_CARDS.map((m) => m.id).join(', ')}\n`));
      process.exit(1);
    }
    const card = getModelCard(id);
    if (!card) {
      process.stderr.write(red(`Model not found: ${id}\n`));
      process.stderr.write(dim(`Available: ${MODEL_CARDS.map((m) => m.id).join(', ')}\n`));
      process.exit(1);
    }
    blankLine();
    renderModelCard(card);
    return;
  }

  // Single agent lookup
  if (sub === 'agent') {
    if (!id) {
      process.stderr.write(red('Usage: gzal cards agent <id>\n'));
      process.stderr.write(dim(`Available: ${AGENT_CARDS.map((a) => a.id).join(', ')}\n`));
      process.exit(1);
    }
    const validIds: AgentPersona[] = ['architect', 'implementer', 'guard', 'research'];
    if (!validIds.includes(id as AgentPersona)) {
      process.stderr.write(red(`Agent not found: ${id}\n`));
      process.stderr.write(dim(`Available: ${validIds.join(', ')}\n`));
      process.exit(1);
    }
    const card = getAgentCard(id as AgentPersona);
    if (!card) {
      process.stderr.write(red(`Agent not found: ${id}\n`));
      process.exit(1);
    }
    blankLine();
    renderAgentCard(card);
    return;
  }

  // Unknown subcommand
  process.stderr.write(red(`Unknown subcommand: ${sub}\n`));
  process.stderr.write(dim('Usage: gzal cards [models|agents|model <id>|agent <id>]\n'));
  process.exit(1);
}

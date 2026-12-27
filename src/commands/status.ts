/**
 * gzal status health command.
 *
 * Probes live provider availability, reads loaded config, counts memory
 * entries, and prints a premium-aligned terminal summary using tui/theme.ts
 * glyphs and color palette.
 *
 * Usage (from cli.ts):
 *   case 'status': await cmdStatus(config, cwd); break;
 */

import type { GzalConfig } from '../config.js';
import { detectAvailableProviders } from '../providers/http-base.js';
import type { AvailableProviders } from '../providers/http-base.js';
import { MemoryStore } from '../memory/index.js';
import {
  COLORS,
  REM_MARK,
  BOX,
  STATUS_ICONS,
  shmaghLine,
} from '../tui/theme.js';

// ---------------------------------------------------------------------------
// Version resolution — injected by tsup define at build time; fallback to '?'
// ---------------------------------------------------------------------------

declare const PKG_VERSION_DEFINE: string | undefined;
const PKG_VERSION = (typeof PKG_VERSION_DEFINE !== 'undefined' ? PKG_VERSION_DEFINE : '1.0.0') as string;

// ---------------------------------------------------------------------------
// ANSI helpers — TTY-aware, NO_COLOR respected
// ---------------------------------------------------------------------------

const isTTY = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;

function c(hex: string, text: string): string {
  if (!isTTY) return text;
  // Convert 6-digit hex to r,g,b for ANSI true-color
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
}

function bold(s: string): string {
  return isTTY ? `\x1b[1m${s}\x1b[0m` : s;
}

function dim(s: string): string {
  return isTTY ? `\x1b[2m${s}\x1b[0m` : s;
}

// Shorthand palette bindings
const amber = (s: string) => c(COLORS.amber, s);
const amberDim = (s: string) => c(COLORS.amberDim, s);
const green = (s: string) => c(COLORS.green, s);
const red = (s: string) => c(COLORS.red, s);
const yellow = (s: string) => c(COLORS.yellow, s);
const textDim = (s: string) => c(COLORS.textDim, s);
const textPrimary = (s: string) => c(COLORS.textPrimary, s);
const textSecondary = (s: string) => c(COLORS.textSecondary, s);
const borderC = (s: string) => c(COLORS.border, s);

// ---------------------------------------------------------------------------
// Provider status row
// ---------------------------------------------------------------------------

interface ProviderRow {
  name: string;
  envKey: string;
  available: boolean;
  note: string;
}

function buildProviderRows(available: AvailableProviders): ProviderRow[] {
  return [
    {
      name: 'Anthropic',
      envKey: 'ANTHROPIC_API_KEY',
      available: available.anthropic,
      note: available.anthropic ? 'claude-sonnet-4-6 / opus-4-8 / haiku-4-5' : 'set ANTHROPIC_API_KEY',
    },
    {
      name: 'OpenAI',
      envKey: 'OPENAI_API_KEY',
      available: available.openai,
      note: available.openai ? 'gpt-4o / gpt-4o-mini' : 'set OPENAI_API_KEY',
    },
    {
      name: 'OpenRouter',
      envKey: 'OPENROUTER_API_KEY',
      available: available.openrouter,
      note: available.openrouter ? 'deepseek / mistral / gemini / llama' : 'set OPENROUTER_API_KEY',
    },
    {
      name: 'Ollama',
      envKey: '(local daemon)',
      available: available.ollama,
      note: available.ollama ? 'http://localhost:11434 reachable' : 'start ollama serve',
    },
  ];
}

// ---------------------------------------------------------------------------
// Feature flags (derived from config)
// ---------------------------------------------------------------------------

interface FeatureFlag {
  label: string;
  enabled: boolean;
}

function buildFeatureFlags(config: GzalConfig): FeatureFlag[] {
  return [
    { label: 'structured output',  enabled: config.structuredOutput },
    { label: 'model fallback',     enabled: config.modelFallback },
    { label: 'dry-run mode',       enabled: config.dryRun },
    { label: 'verbose logging',    enabled: config.verbose },
    { label: 'auto-fallback',      enabled: config.router.autoFallback ?? true },
  ];
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

const COL_WIDTH = 80;

function line(content: string = ''): void {
  process.stdout.write(content + '\n');
}

function divider(): void {
  line(borderC(shmaghLine(COL_WIDTH)));
}

function header(label: string): void {
  line(amberDim(`  ${label.toUpperCase()}`));
}

function row(icon: string, label: string, value: string, note?: string): void {
  const labelPadded = label.padEnd(18);
  const notePart = note ? dim(`  ${note}`) : '';
  line(`  ${icon}  ${textSecondary(labelPadded)} ${textPrimary(value)}${notePart}`);
}

// ---------------------------------------------------------------------------
// cmdStatus — exported command function
// ---------------------------------------------------------------------------

export interface StatusOptions {
  /** If true, skip the live provider probe (faster, offline). */
  skipProbe?: boolean;
}

export async function cmdStatus(
  config: GzalConfig,
  cwd: string,
  opts: StatusOptions = {},
): Promise<void> {
  // Probe providers and count memory concurrently
  const [available, memoryCount] = await Promise.all([
    opts.skipProbe ? Promise.resolve<AvailableProviders>({
      anthropic: Boolean(process.env['ANTHROPIC_API_KEY']),
      openai:    Boolean(process.env['OPENAI_API_KEY']),
      openrouter: Boolean(process.env['OPENROUTER_API_KEY']),
      ollama:    false,
    }) : detectAvailableProviders(),
    (async () => {
      const store = new MemoryStore();
      try {
        return await store.count();
      } catch {
        return 0;
      }
    })(),
  ]);

  const liveCount = Object.values(available).filter(Boolean).length;
  const providerRows = buildProviderRows(available);
  const featureFlags = buildFeatureFlags(config);

  // ---- render ---------------------------------------------------------------

  line();
  line(
    `  ${bold(amber(REM_MARK))} ${bold(amber('GZL'))} ${textSecondary(`v${PKG_VERSION}`)}  ${textDim('by Steadywrk Labs — health status')}`,
  );
  divider();

  // --- Core config ---
  header('core');
  row(STATUS_ICONS.idle, 'version',      `v${PKG_VERSION}`);
  row(STATUS_ICONS.idle, 'model',        config.model);
  row(STATUS_ICONS.idle, 'provider',     config.provider.provider);
  row(STATUS_ICONS.idle, 'task tier',    config.taskTier);
  row(STATUS_ICONS.idle, 'cwd',          cwd);
  row(STATUS_ICONS.idle, 'max iter',     String(config.maxIterations));
  row(STATUS_ICONS.idle, 'budget',       config.maxBudgetUsd !== undefined ? `$${config.maxBudgetUsd.toFixed(2)}` : 'unlimited');
  row(STATUS_ICONS.idle, 'completion',   config.completionToken);

  line();
  divider();

  // --- Providers ---
  header(`providers  ${textDim(`(${liveCount}/${providerRows.length} live)`)}`);

  for (const p of providerRows) {
    const icon = p.available ? STATUS_ICONS.done : STATUS_ICONS.error;
    const nameColored = p.available ? green(p.name.padEnd(12)) : red(p.name.padEnd(12));
    const keyDisplay = p.available
      ? green(STATUS_ICONS.done + ' key set')
      : yellow(STATUS_ICONS.error + ' no key');
    line(`  ${icon}  ${nameColored} ${keyDisplay}  ${dim(p.note)}`);
  }

  line();
  divider();

  // --- Router tiers ---
  header('router tiers');
  const tiers = (['architecture', 'implement', 'guard', 'research'] as const);
  for (const tier of tiers) {
    const tierConfigs = config.router.tiers[tier] ?? [];
    const primary = tierConfigs[0];
    const tierLabel = tier.padEnd(14);
    if (primary) {
      const modelStr = `${primary.provider}/${primary.model}`;
      const fallbackCount = tierConfigs.length - 1;
      const fb = fallbackCount > 0 ? dim(` +${fallbackCount} fallback${fallbackCount > 1 ? 's' : ''}`) : '';
      line(`  ${BOX.thinV}  ${amberDim(tierLabel)} ${textPrimary(modelStr)}${fb}`);
    } else {
      line(`  ${BOX.thinV}  ${amberDim(tierLabel)} ${dim('(default chain)')}`);
    }
  }

  line();
  divider();

  // --- Memory ---
  header('memory');
  const memIcon = memoryCount > 0 ? STATUS_ICONS.done : STATUS_ICONS.idle;
  const memColor = memoryCount > 0 ? green : textDim;
  row(memIcon, 'entries', memColor(String(memoryCount)), memoryCount === 0 ? 'no lessons stored yet' : undefined);

  line();
  divider();

  // --- Features ---
  header('features');
  for (const f of featureFlags) {
    const icon = f.enabled ? STATUS_ICONS.done : STATUS_ICONS.idle;
    const label = f.label.padEnd(20);
    const valueStr = f.enabled ? green('on') : textDim('off');
    line(`  ${icon}  ${textSecondary(label)} ${valueStr}`);
  }

  line();
  divider();

  // --- Summary line ---
  const summaryIcon = liveCount > 0 ? STATUS_ICONS.done : STATUS_ICONS.error;
  const summaryColor = liveCount > 0 ? green : red;
  line(
    `  ${summaryIcon}  ${summaryColor(`${liveCount} provider${liveCount !== 1 ? 's' : ''} live`)}` +
    `  ${textDim(BOX.thinV)}  ${textSecondary(`${memoryCount} memory entries`)}` +
    `  ${textDim(BOX.thinV)}  ${textSecondary(`gzal v${PKG_VERSION}`)}`,
  );

  line();
}

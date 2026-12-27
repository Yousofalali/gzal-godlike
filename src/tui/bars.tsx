/**
 * gzal AI 2.0 — Godlike TUI Chrome Bars
 *
 * Five precision panels mounted above/around the prompt input bar:
 *
 *  ┌─ CONTEXT ──────────────────────────────────────────────────────┐
 *  │ ████████████████████░░░░░░░░░░ 198K / 200K  [sonnet-4-6]  91%  │
 *  ├─ USAGE ─────────────────────────────────────────────────────── │
 *  │ session $0.023  budget $5.00 ████████░░ 0.5%  ↑12.4K ↓3.2K    │
 *  ├─ HINT ──────────────────────────────────────────────────────── │
 *  │ /model /tier /clear /memory /evolve  │ INTERACTIVE │ Sonnet    │
 *  └────────────────────────────────────────────────────────────────┘
 *
 * CommandPalette and SkillsPanel are overlay components rendered
 * conditionally when triggered (Ctrl+Space / Ctrl+K-S).
 *
 * All values are LIVE — injected from orchestrator state via BarsProps.
 * No mock data. Keys from env, never hardcoded.
 *
 * Wiring in cli.ts (cmdTui):
 *   import { ContextBar, UsageBar, HintBar, CommandPalette, SkillsPanel } from './tui/bars.js';
 *   Render inside App layout above <InputBox />, pass liveState down.
 */

import React, { useState, useCallback, useEffect, useRef } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import {
  COLORS,
  BOX,
  formatTokens,
  KEYBINDS,
  SPINNER_FRAMES,
  GAZELLE_FRAMES,
  shmaghLine,
  ANIM_TIMING,
  COMMAND_PALETTE_WIDTH,
  SKILLS_PANEL_WIDTH,
} from './theme.js';
import type { StatusLevel } from '../types.js';

// ---------------------------------------------------------------------------
// Model context window sizes (tokens) — live-matched from model string
// ---------------------------------------------------------------------------

const MODEL_WINDOWS: Record<string, number> = {
  'claude-opus-4-8':    200_000,
  'claude-opus-4-5':    200_000,
  'claude-sonnet-4-6':  200_000,
  'claude-sonnet-4-5':  200_000,
  'claude-haiku-4-5':   200_000,
  'claude-haiku-4-6':   200_000,
  'gpt-4o':             128_000,
  'gpt-4o-mini':        128_000,
  'gpt-4-turbo':        128_000,
  'deepseek-chat':       64_000,
  'mistral-large-latest': 128_000,
  'gemini-1.5-pro':   1_000_000,
  'gemini-2.0-flash':   200_000,
  'llama-3.1-70b':      128_000,
};

/** Best-effort context window lookup — falls back to 200K for unknown models. */
export function modelWindow(model: string): number {
  // Exact match
  if (MODEL_WINDOWS[model]) return MODEL_WINDOWS[model]!;
  // Prefix match — e.g. "claude-sonnet-4-6:20241022"
  for (const [key, val] of Object.entries(MODEL_WINDOWS)) {
    if (model.startsWith(key)) return val;
  }
  return 200_000;
}

// ---------------------------------------------------------------------------
// Model pricing ($ per 1M tokens) — [input, output]
// ---------------------------------------------------------------------------

const MODEL_PRICING: Record<string, [number, number]> = {
  'claude-opus-4-8':     [15.0,  75.0],
  'claude-opus-4-5':     [15.0,  75.0],
  'claude-sonnet-4-6':   [ 3.0,  15.0],
  'claude-sonnet-4-5':   [ 3.0,  15.0],
  'claude-haiku-4-5':    [ 0.80,  4.0],
  'claude-haiku-4-6':    [ 0.80,  4.0],
  'gpt-4o':              [ 2.50, 10.0],
  'gpt-4o-mini':         [ 0.15,  0.60],
};

/** Get [inputRate, outputRate] per 1M tokens; falls back to Sonnet rates. */
export function modelPricing(model: string): [number, number] {
  if (MODEL_PRICING[model]) return MODEL_PRICING[model]!;
  for (const [key, val] of Object.entries(MODEL_PRICING)) {
    if (model.startsWith(key)) return val;
  }
  return [3.0, 15.0]; // Sonnet default
}

/** Compute cost from token counts + model. */
export function computeCost(
  inputTokens: number,
  outputTokens: number,
  model: string,
): number {
  const [inputRate, outputRate] = modelPricing(model);
  return (inputTokens / 1_000_000) * inputRate + (outputTokens / 1_000_000) * outputRate;
}

// ---------------------------------------------------------------------------
// Context fill percentage — color-graded
// ---------------------------------------------------------------------------

/** Color for a context fill percentage. */
export function contextFillColor(pct: number): string {
  if (pct >= 90) return COLORS.red;
  if (pct >= 70) return COLORS.yellow;
  if (pct >= 40) return COLORS.amber;
  return COLORS.green;
}

// ---------------------------------------------------------------------------
// ASCII progress bar builder — shmagh geometry (Ghazal 2.0)
// ---------------------------------------------------------------------------

/** Build a fixed-width ASCII fill bar using shmagh geometry. */
export function progressBar(pct: number, width: number): string {
  const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * width);
  const empty = width - filled;
  // Use shmagh pattern for filled portion, ░ for empty
  const shmaghFill = '█'.repeat(filled);
  const emptyFill = '░'.repeat(empty);
  return shmaghFill + emptyFill;
}

/** Shmagh-themed progress bar with corner ornaments. */
export function shmaghProgressBar(pct: number, width: number): string {
  const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * width);
  const empty = width - filled;
  const inner = '◈'.repeat(filled) + '◇'.repeat(empty);
  return `╔${inner}╗`;
}

// ---------------------------------------------------------------------------
// Slash-command registry
// ---------------------------------------------------------------------------

export interface SlashCommand {
  name: string;
  description: string;
  alias?: string;
}

/** Built-in slash commands surfaced in the hint bar and command palette. */
export const SLASH_COMMANDS: SlashCommand[] = [
  { name: '/model',   description: 'Switch model',               alias: '/m'    },
  { name: '/tier',    description: 'Switch task tier',           alias: '/t'    },
  { name: '/clear',   description: 'Clear conversation',         alias: '/cls'  },
  { name: '/memory',  description: 'Browse memory store',        alias: '/mem'  },
  { name: '/evolve',  description: 'Review lessons / self-improve'               },
  { name: '/opsec',   description: 'Toggle OPSEC guard'                          },
  { name: '/lessons', description: 'Print active lessons prefix'                 },
  { name: '/plan',    description: 'Show current plan.md'                        },
  { name: '/save',    description: 'Force save session'                          },
  { name: '/status',  description: 'Health check (providers, budget)'            },
  { name: '/skills',  description: 'Browse loaded skills',       alias: '/sk'   },
  { name: '/tools',   description: 'List available tools'                        },
  { name: '/help',    description: 'Show keybinds and commands'                  },
];

// ---------------------------------------------------------------------------
// Skill registry — loaded from gzal config / discovery
// ---------------------------------------------------------------------------

export interface SkillEntry {
  name: string;
  description: string;
  trigger?: string;
}

/** Default built-in skills matching the gzal architecture. */
export const DEFAULT_SKILLS: SkillEntry[] = [
  { name: 'ralph-loop',      description: 'Autonomous iteration until COMPLETE', trigger: '/ralph' },
  { name: 'quick-ship',      description: 'Stage → commit → push → deploy',      trigger: '/ship'  },
  { name: 'auto-fix',        description: 'Parse error → locate → fix → verify', trigger: '/fix'   },
  { name: 'scaffold',        description: 'Production-ready file scaffolding',   trigger: '/scaffold' },
  { name: 'audit',           description: 'Security + quality + perf audit',     trigger: '/audit' },
  { name: 'adversarial',     description: 'Break-the-code stress test',          trigger: '/adv'   },
  { name: 'code-review',     description: 'Severity-scored code review',         trigger: '/review'},
  { name: 'cleanup',         description: 'Dead code + deps + branches',         trigger: '/clean' },
  { name: 'research',        description: 'Multi-source web research',           trigger: '/research'},
  { name: 'deep-think',      description: 'Structured multi-step reasoning',     trigger: '/think' },
  { name: 'self-improve',    description: 'Review lessons → propose promotions', trigger: '/self'  },
];

// ---------------------------------------------------------------------------
// BarsState — the live orchestrator state shape this module consumes
// ---------------------------------------------------------------------------

/**
 * Live state from the orchestrator / TUI, passed down to all bar components.
 * The parent (App.tsx or cmdTui) fills this from its existing state.
 */
export interface BarsState {
  /** Current model string, e.g. "claude-sonnet-4-6". */
  model: string;
  /** Provider name, e.g. "anthropic". */
  provider: string;
  /** Current TUI status (idle / thinking / streaming / tool_running / error / done). */
  status: StatusLevel;
  /** Cumulative input tokens this session. */
  inputTokens: number;
  /** Cumulative output tokens this session. */
  outputTokens: number;
  /** Cumulative cache-read tokens. */
  cacheReadTokens?: number;
  /** Cumulative session cost in USD. */
  totalCostUsd: number;
  /** Budget cap in USD (undefined = unlimited). */
  maxBudgetUsd?: number;
  /** Current agent mode label. */
  mode: string;
  /** Task tier currently active. */
  tier?: string;
  /** Current iteration (ralph/loop mode). */
  ralphIteration?: number;
  /** Max iterations (ralph/loop mode). */
  ralphMax?: number;
  /** Extra skills loaded by plugins. */
  extraSkills?: SkillEntry[];
  /** Extra slash commands contributed by plugins. */
  extraCommands?: SlashCommand[];
  /** MCP server status map. */
  mcpStatus?: Record<string, 'connected' | 'error' | 'disabled'>;
}

// ---------------------------------------------------------------------------
// ContextBar
// ---------------------------------------------------------------------------

/**
 * CONTEXT BAR — shows token usage vs model context window.
 *
 * ┌─ CONTEXT ─────────────────────────────────────────────────────┐
 * │ ████████████████████░░░░ 42K / 200K  [claude-sonnet-4-6]  21% │
 * └───────────────────────────────────────────────────────────────┘
 */
export interface ContextBarProps {
  state: BarsState;
}

export function ContextBar({ state }: ContextBarProps): React.ReactElement {
  const { stdout } = useStdout();
  const termWidth = (stdout.columns ?? 80) - 4; // inner width

  const totalTokens = state.inputTokens + state.outputTokens + (state.cacheReadTokens ?? 0);
  const window = modelWindow(state.model);
  const pct = Math.min(100, (totalTokens / window) * 100);
  const fillColor = contextFillColor(pct);

  // Dynamic bar width: leave room for labels
  const BAR_WIDTH = Math.max(10, Math.min(30, Math.floor(termWidth * 0.3)));
  const bar = progressBar(pct, BAR_WIDTH);

  const usedStr = formatTokens(totalTokens);
  const windowStr = formatTokens(window);
  const pctStr = `${pct.toFixed(0)}%`;
  const modelTag = `[${state.model}]`;

  const sep = <Text color={COLORS.border}> │ </Text>;

  return (
    <Box width={termWidth + 4} paddingX={1}>
      <Text color={COLORS.amberDim} bold>CTX</Text>
      {sep}
      <Text color={fillColor}>{bar}</Text>
      {sep}
      <Text color={COLORS.textSecondary}>
        {usedStr}
      </Text>
      <Text color={COLORS.textDim}> / </Text>
      <Text color={COLORS.textPrimary}>
        {windowStr}
      </Text>
      {sep}
      <Text color={COLORS.amberDim}>{modelTag}</Text>
      {sep}
      <Text color={fillColor} bold>{pctStr}</Text>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// UsageBar
// ---------------------------------------------------------------------------

/**
 * USAGE BAR — session cost + budget remaining.
 *
 * ┌─ USAGE ────────────────────────────────────────────────────────┐
 * │ $0.023  budget $5.00  ████░░░░ 0.5%  ↑12.4K ↓3.2K  +128Kc    │
 * └───────────────────────────────────────────────────────────────┘
 */
export interface UsageBarProps {
  state: BarsState;
}

export function UsageBar({ state }: UsageBarProps): React.ReactElement {
  const { stdout } = useStdout();
  const termWidth = (stdout.columns ?? 80) - 4;

  const { totalCostUsd, maxBudgetUsd, inputTokens, outputTokens, cacheReadTokens, model } = state;

  // Recompute cost using correct model rates (in case parent used stale rates)
  const accurateCost = computeCost(inputTokens, outputTokens, model);
  const displayCost = accurateCost > 0 ? accurateCost : totalCostUsd;

  const budgetPct = maxBudgetUsd !== undefined && maxBudgetUsd > 0
    ? Math.min(100, (displayCost / maxBudgetUsd) * 100)
    : 0;

  const BAR_WIDTH = Math.max(8, Math.min(20, Math.floor(termWidth * 0.2)));
  const budgetBar = progressBar(budgetPct, BAR_WIDTH);
  const budgetColor = budgetPct >= 90 ? COLORS.red : budgetPct >= 70 ? COLORS.yellow : COLORS.green;

  const costStr = displayCost < 0.001 ? '<$0.001' : `$${displayCost.toFixed(3)}`;
  const budgetStr = maxBudgetUsd !== undefined ? `/ $${maxBudgetUsd.toFixed(2)}` : '/ ∞';
  const cacheStr = (cacheReadTokens ?? 0) > 0
    ? `+${formatTokens(cacheReadTokens!)}c`
    : '';

  const sep = <Text color={COLORS.border}> │ </Text>;

  return (
    <Box width={termWidth + 4} paddingX={1}>
      <Text color={COLORS.amberDim} bold>USD</Text>
      {sep}
      <Text color={displayCost > 1.0 ? COLORS.yellow : COLORS.textPrimary} bold>
        {costStr}
      </Text>
      <Text color={COLORS.textDim}> {budgetStr}</Text>
      {sep}
      <Text color={budgetColor}>{budgetBar}</Text>
      <Text color={COLORS.textDim}> {budgetPct.toFixed(1)}%</Text>
      {sep}
      <Text color={COLORS.textSecondary}>
        ↑{formatTokens(inputTokens)} ↓{formatTokens(outputTokens)}
      </Text>
      {cacheStr.length > 0 && (
        <>
          {sep}
          <Text color={COLORS.cyan}>{cacheStr}</Text>
        </>
      )}
    </Box>
  );
}

// ---------------------------------------------------------------------------
// HintBar
// ---------------------------------------------------------------------------

/**
 * HINT BAR — slash hints + current mode + model + tier, below the prompt.
 *
 * ┌─ HINTS ────────────────────────────────────────────────────────┐
 * │ /model /tier /clear /memory /evolve  │ INTERACTIVE │ Sonnet    │
 * └───────────────────────────────────────────────────────────────┘
 */
export interface HintBarProps {
  state: BarsState;
  /** Whether the command palette is open (suppress hints when open). */
  paletteOpen?: boolean;
}

export function HintBar({ state, paletteOpen = false }: HintBarProps): React.ReactElement {
  const { stdout } = useStdout();
  const termWidth = (stdout.columns ?? 80) - 4;

  const allCommands = [...SLASH_COMMANDS, ...(state.extraCommands ?? [])];
  // Show first 5 slash command names as hints
  const hintSlashes = allCommands.slice(0, 5).map((c) => c.name).join('  ');

  const modeStr = state.mode === 'ralph' && state.ralphIteration !== undefined
    ? `RALPH·${state.ralphIteration}/${state.ralphMax ?? '?'}`
    : state.mode.toUpperCase();

  const tierStr = state.tier ? state.tier.toUpperCase() : 'IMPLEMENT';

  // Short model name for display
  const shortModel = state.model
    .replace('claude-', '')
    .replace('gpt-', '')
    .split('-')
    .slice(0, 2)
    .join('-')
    .toUpperCase();

  const sep = <Text color={COLORS.border}> │ </Text>;
  const ctrlSpace = paletteOpen ? '' : '  Ctrl+Space → palette';

  return (
    <Box width={termWidth + 4} paddingX={1}>
      <Text color={COLORS.textDim}>
        {hintSlashes}
      </Text>
      {sep}
      <Text color={COLORS.amberBright} bold>{modeStr}</Text>
      {sep}
      <Text color={COLORS.amberDim}>{shortModel}</Text>
      {sep}
      <Text color={COLORS.textDim}>{tierStr}</Text>
      <Box flexGrow={1} justifyContent="flex-end">
        <Text color={COLORS.textDim}>{ctrlSpace}</Text>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// CommandPalette
// ---------------------------------------------------------------------------

/**
 * COMMAND PALETTE — Ctrl+Space fuzzy search over all commands and skills.
 *
 * Rendered as a floating overlay panel, 40 chars wide, above the input box.
 * Fuzzy matching: query chars must appear in order in the target string.
 */
export interface CommandPaletteProps {
  state: BarsState;
  /** Current search query typed in the palette. */
  query: string;
  /** Callback when a command is selected (Enter). */
  onSelect: (command: SlashCommand | SkillEntry) => void;
  /** Callback when palette is dismissed (Escape). */
  onClose: () => void;
}

/** Score how well a query fuzzy-matches a target string (higher = better). */
export function fuzzyScore(query: string, target: string): number {
  if (query.length === 0) return 1;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      consecutive++;
      score += consecutive; // reward consecutive matches
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0; // 0 = no match
}

/** Returns items that fuzzy-match query, sorted by score descending. */
export function fuzzyFilter<T extends { name: string; description: string }>(
  items: T[],
  query: string,
): T[] {
  if (!query) return items;
  return items
    .map((item) => ({
      item,
      score: Math.max(
        fuzzyScore(query, item.name),
        fuzzyScore(query, item.description),
      ),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item);
}

export function CommandPalette({
  state,
  query,
  onSelect,
  onClose,
}: CommandPaletteProps): React.ReactElement {
  const allCommands = [...SLASH_COMMANDS, ...(state.extraCommands ?? [])];
  const allSkills: SkillEntry[] = [...DEFAULT_SKILLS, ...(state.extraSkills ?? [])];

  // Merge all searchable items
  const allItems: Array<SlashCommand | SkillEntry> = [...allCommands, ...allSkills];
  const filtered = fuzzyFilter(allItems, query);
  const displayed = filtered.slice(0, 8);

  const [selectedIdx, setSelectedIdx] = useState(0);

  // Reset selection when query changes
  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  useInput((_input, key) => {
    if (key.escape) {
      onClose();
      return;
    }
    if (key.upArrow) {
      setSelectedIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow) {
      setSelectedIdx((i) => Math.min(displayed.length - 1, i + 1));
      return;
    }
    if (key.return) {
      const item = displayed[selectedIdx];
      if (item) onSelect(item);
      return;
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={COLORS.amber}
      paddingX={1}
      width={COMMAND_PALETTE_WIDTH}
    >
      {/* Search line */}
      <Box>
        <Text color={COLORS.amberBright} bold>⌕ </Text>
        <Text color={COLORS.textPrimary}>{query || ' '}</Text>
        <Text color={COLORS.textDim}>{query ? '' : 'type to filter…'}</Text>
      </Box>

      {/* Divider */}
      <Text color={COLORS.border}>{'─'.repeat(46)}</Text>

      {/* Results */}
      {displayed.length === 0 ? (
        <Text color={COLORS.textDim}>  no matches</Text>
      ) : (
        displayed.map((item, idx) => {
          const isSelected = idx === selectedIdx;
          const isCommand = 'alias' in item || item.name.startsWith('/');
          const prefix = isCommand ? '/' : '⚡';
          const displayName = item.name.startsWith('/') ? item.name : `${prefix} ${item.name}`;
          return (
            <Box key={item.name}>
              <Text color={isSelected ? COLORS.nearBlack : 'transparent'}
                    backgroundColor={isSelected ? COLORS.amber : undefined}>
                {isSelected ? ' ▸ ' : '   '}
              </Text>
              <Text
                color={isSelected ? COLORS.amber : COLORS.textSecondary}
                bold={isSelected}
              >
                {displayName.padEnd(18)}
              </Text>
              <Text color={isSelected ? COLORS.textPrimary : COLORS.textDim}>
                {item.description}
              </Text>
            </Box>
          );
        })
      )}

      {/* Footer */}
      <Text color={COLORS.border}>{'─'.repeat(46)}</Text>
      <Text color={COLORS.textDim}>  ↑↓ navigate  Enter select  Esc close</Text>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// SkillsPanel
// ---------------------------------------------------------------------------

/**
 * SKILLS PANEL — collapsible side panel showing loaded skills.
 *
 * Toggled by Ctrl+K-S (or from CommandPalette selection of /skills).
 * Shows name + trigger + description in a scrollable list.
 */
export interface SkillsPanelProps {
  state: BarsState;
  visible: boolean;
  /** Filter string — only show matching skills. */
  filter?: string;
}

export function SkillsPanel({ state, visible, filter = '' }: SkillsPanelProps): React.ReactElement | null {
  if (!visible) return null;

  const allSkills: SkillEntry[] = [...DEFAULT_SKILLS, ...(state.extraSkills ?? [])];
  const displayed = filter
    ? fuzzyFilter(allSkills, filter).slice(0, 12)
    : allSkills.slice(0, 12);

  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={COLORS.amberDim}
      paddingX={1}
      width={SKILLS_PANEL_WIDTH}
    >
      {/* Panel header */}
      <Box>
        <Text color={COLORS.amber} bold>⚡ SKILLS</Text>
        <Text color={COLORS.textDim}> ({allSkills.length})</Text>
      </Box>
      <Text color={COLORS.border}>{'─'.repeat(32)}</Text>

      {displayed.map((skill) => (
        <Box key={skill.name} flexDirection="column" marginBottom={0}>
          <Box>
            <Text color={COLORS.amberBright} bold>
              {(skill.trigger ?? skill.name).padEnd(12)}
            </Text>
            <Text color={COLORS.textDim}> {skill.description.slice(0, 18)}</Text>
          </Box>
        </Box>
      ))}

      {allSkills.length > 12 && (
        <Text color={COLORS.textDim}>  +{allSkills.length - 12} more…</Text>
      )}
    </Box>
  );
}

// ---------------------------------------------------------------------------
// ChromeBars — composite: all 3 bars stacked, palette + skills as overlays
// ---------------------------------------------------------------------------

/**
 * ChromeBars — mount this ONCE in App.tsx, above <InputBox />.
 *
 * Handles all keyboard triggers internally:
 *   Ctrl+Space → open CommandPalette
 *   Ctrl+\ to toggle skills panel
 *
 * The parent only needs to pass `state` down and wire `onCommandSelect`
 * to handle the selected command/skill action.
 */
export interface ChromeBarsProps {
  state: BarsState;
  /** Called when user selects a command/skill from the palette. */
  onCommandSelect?: (item: SlashCommand | SkillEntry) => void;
}

export function ChromeBars({ state, onCommandSelect }: ChromeBarsProps): React.ReactElement {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [skillsVisible, setSkillsVisible] = useState(false);

  // Ctrl+Space: open palette
  // Ctrl+\ to toggle skills panel
  useInput((input, key) => {
    // Ctrl+Space: ASCII 0 with ctrl
    if (key.ctrl && input === ' ') {
      setPaletteOpen((v) => !v);
      if (!paletteOpen) setPaletteQuery('');
      return;
    }
    // Ctrl+\ to toggle skills panel
    if (key.ctrl && input === '\\') {
      setSkillsVisible((v) => !v);
      return;
    }
    // If palette is open, accumulate query chars
    if (paletteOpen && !key.ctrl && !key.meta && input && !key.return && !key.escape && !key.upArrow && !key.downArrow) {
      if (key.backspace || key.delete) {
        setPaletteQuery((q) => q.slice(0, -1));
      } else if (input.length === 1) {
        setPaletteQuery((q) => q + input);
      }
    }
  });

  const handlePaletteSelect = useCallback((item: SlashCommand | SkillEntry) => {
    setPaletteOpen(false);
    setPaletteQuery('');
    onCommandSelect?.(item);
  }, [onCommandSelect]);

  const handlePaletteClose = useCallback(() => {
    setPaletteOpen(false);
    setPaletteQuery('');
  }, []);

  return (
    <Box flexDirection="column">
      {/* Overlays (rendered above bars when open) */}
      {paletteOpen && (
        <CommandPalette
          state={state}
          query={paletteQuery}
          onSelect={handlePaletteSelect}
          onClose={handlePaletteClose}
        />
      )}

      {/* Three chrome bars */}
      <ContextBar state={state} />
      <UsageBar state={state} />

      {/* Skills panel side-by-side with hint bar when visible */}
      <Box flexDirection="row">
        <Box flexGrow={1}>
          <HintBar state={state} paletteOpen={paletteOpen} />
        </Box>
        <SkillsPanel state={state} visible={skillsVisible} />
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Re-exports for direct use in App.tsx or tests
// ---------------------------------------------------------------------------

export type { SlashCommand as BarsSlashCommand, SkillEntry as BarsSkillEntry };

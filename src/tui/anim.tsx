/**
 * gzal AI 2.0 — Cybernetic rem
 * Amber diamond pulse spinner + model picker overlay + gazelle motion.
 *
 * Exported React components:
 *   Spinner        — amber diamond pulse; SPINNER_FRAMES/THINKING_FRAMES/GAZELLE_FRAMES
 *   ModelPicker    — Ctrl+M modal: arrow key + Enter selects model
 *   GazelleCursor  — animated gazelle gallop cursor for streaming state
 *
 * Exported hooks:
 *   useScrollHelpers — PgUp/PgDn scroll offset state (wire into MessageList)
 *   useModelPicker   — model picker open/close state + key handler
 *   useGazelleMotion — gazelle gallop frame interpolation for loading states
 *
 * Design law:
 *   - Claude-Code-desktop-grade minimal aesthetic
 *   - All color from theme.ts tokens — no hardcoded hex
 *   - Zero generic "loading…" text; amber geometry does the signaling
 *   - No dependencies beyond ink + react (already in package.json)
 */

import React, { useState, useEffect, useCallback } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  COLORS,
  SPINNER_FRAMES,
  THINKING_FRAMES,
  GAZELLE_FRAMES,
  BOX,
  REM_MARK,
  shmaghLine,
  ANIM_TIMING,
  MODEL_PICKER_WIDTH,
} from './theme.js';
import type { StatusLevel } from '../types.js';

// ---------------------------------------------------------------------------
// Known model roster — matches config.ts router tiers
// ---------------------------------------------------------------------------

export const MODEL_ROSTER: readonly string[] = [
  'claude-opus-4-8',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
  'gpt-4o',
  'gpt-4o-mini',
  'deepseek/deepseek-chat',
  'qwen/qwen-2.5-72b-instruct',
  'mistralai/mistral-large',
] as const;

// ---------------------------------------------------------------------------
// Spinner
// ---------------------------------------------------------------------------

export interface SpinnerProps {
  /**
   * Which frame set to use.
   * 'diamond' → SPINNER_FRAMES (◇ ◈ ◆ ◈) — idle pulse / tool running
   * 'think'   → THINKING_FRAMES (braille sweep) — streaming / thinking
   * 'gazelle' → GAZELLE_FRAMES (𓃰 gallop) — loading / initializing
   */
  variant?: 'diamond' | 'think' | 'gazelle';
  /**
   * Suffix text rendered after the spinner glyph.
   * Keep it short — 0-20 chars.
   */
  label?: string;
  /**
   * Frame interval in ms. Diamond default: 200ms; think default: 80ms; gazelle: 35ms.
   */
  intervalMs?: number;
  /**
   * Current agent status — controls color.
   * thinking   → dimAmber
   * streaming  → amber
   * tool_running → amberBright
   * else       → dimAmber
   */
  status?: StatusLevel;
}
export function Spinner({
  variant = 'diamond',
  label,
  intervalMs,
  status = 'thinking',
}: SpinnerProps): React.ReactElement {
  const frames = variant === 'diamond' ? SPINNER_FRAMES
    : variant === 'gazelle' ? GAZELLE_FRAMES
    : THINKING_FRAMES;
  const defaultInterval = variant === 'diamond' ? ANIM_TIMING.spinnerDiamond
    : variant === 'gazelle' ? ANIM_TIMING.gazelleGallopMs
    : ANIM_TIMING.spinnerThink;
  const delay = intervalMs ?? defaultInterval;

  const [frameIdx, setFrameIdx] = useState(0);

  useEffect(() => {
    const id = setInterval(() => {
      setFrameIdx((prev) => (prev + 1) % frames.length);
    }, delay);
    return () => clearInterval(id);
  }, [frames.length, delay]);

  const glyph = frames[frameIdx] ?? frames[0] ?? '◇';

  const color =
    status === 'streaming'    ? COLORS.amberBright :
    status === 'tool_running' ? COLORS.amber :
    COLORS.amberDim;

  return (
    <Box>
      <Text color={color}>{glyph}</Text>
      {label != null && label.length > 0 && (
        <Text color={COLORS.textDim}> {label}</Text>
      )}
    </Box>
  );
}

// ---------------------------------------------------------------------------
// GazelleCursor — animated gazelle gallop for streaming state
// ---------------------------------------------------------------------------

export interface GazelleCursorProps {
  /** Frame interval in ms. Default: 35ms (from ANIM_TIMING). */
  intervalMs?: number;
}

export function GazelleCursor({ intervalMs }: GazelleCursorProps): React.ReactElement {
  const delay = intervalMs ?? ANIM_TIMING.gazelleGallopMs;
  const [frameIdx, setFrameIdx] = useState(0);

  useEffect(() => {
    const id = setInterval(() => {
      setFrameIdx((prev) => (prev + 1) % GAZELLE_FRAMES.length);
    }, delay);
    return () => clearInterval(id);
  }, [delay]);

  const glyph = GAZELLE_FRAMES[frameIdx] ?? GAZELLE_FRAMES[0];

  return (
    <Text color={COLORS.gazelle}>{glyph}</Text>
  );
}

// ---------------------------------------------------------------------------
// useScrollHelpers — PgUp / PgDn offset
// ---------------------------------------------------------------------------

export interface ScrollHelpers {
  scrollOffset: number;
  /** Call this with the visible height to clamp offset. */
  scrollBy: (delta: number, maxOffset: number) => void;
  resetScroll: () => void;
}

/**
 * Returns scroll state + PgUp/PgDn key handler.
 *
 * Usage in App:
 *   const scroll = useScrollHelpers();
 *   useInput((input, key) => {
 *     if (key.pageUp)   scroll.scrollBy(-PAGE_SIZE, maxOffset);
 *     if (key.pageDown) scroll.scrollBy( PAGE_SIZE, maxOffset);
 *   });
 *   <MessageList scrollOffset={scroll.scrollOffset} ... />
 */
export function useScrollHelpers(): ScrollHelpers {
  const [scrollOffset, setScrollOffset] = useState(0);

  const scrollBy = useCallback((delta: number, maxOffset: number) => {
    setScrollOffset((prev) => Math.max(0, Math.min(maxOffset, prev + delta)));
  }, []);

  const resetScroll = useCallback(() => setScrollOffset(0), []);

  return { scrollOffset, scrollBy, resetScroll };
}

// ---------------------------------------------------------------------------
// useModelPicker hook
// ---------------------------------------------------------------------------

export interface ModelPickerState {
  isOpen: boolean;
  cursor: number;
  open: () => void;
  close: () => void;
  /** Returns selected model string; undefined if not confirmed yet. */
  confirm: () => string;
  /** Navigate the list */
  moveUp: () => void;
  moveDown: () => void;
  /** Currently highlighted model */
  highlighted: string;
}

/**
 * State machine for the Ctrl+M model picker overlay.
 *
 * Usage:
 *   const picker = useModelPicker(currentModel, onModelChange);
 *   useInput((input, key) => {
 *     if (key.ctrl && input === 'm') { picker.open(); return; }
 *     if (picker.isOpen) {
 *       if (key.upArrow)   { picker.moveUp(); return; }
 *       if (key.downArrow) { picker.moveDown(); return; }
 *       if (key.return)    { onModelChange(picker.confirm()); picker.close(); return; }
 *       if (key.escape)    { picker.close(); return; }
 *     }
 *   });
 */
export function useModelPicker(
  currentModel: string,
  models: readonly string[] = MODEL_ROSTER,
): ModelPickerState {
  const [isOpen, setIsOpen] = useState(false);
  const [cursor, setCursor] = useState(() => {
    const idx = models.indexOf(currentModel);
    return idx >= 0 ? idx : 0;
  });

  const open = useCallback(() => {
    const idx = models.indexOf(currentModel);
    setCursor(idx >= 0 ? idx : 0);
    setIsOpen(true);
  }, [currentModel, models]);

  const close = useCallback(() => setIsOpen(false), []);

  const confirm = useCallback((): string => {
    return models[cursor] ?? currentModel;
  }, [cursor, models, currentModel]);

  const moveUp = useCallback(() => {
    setCursor((prev) => (prev - 1 + models.length) % models.length);
  }, [models.length]);

  const moveDown = useCallback(() => {
    setCursor((prev) => (prev + 1) % models.length);
  }, [models.length]);

  const highlighted = models[cursor] ?? currentModel;

  return { isOpen, cursor, open, close, confirm, moveUp, moveDown, highlighted };
}

// ---------------------------------------------------------------------------
// ModelPicker — the rendered overlay
// ---------------------------------------------------------------------------

export interface ModelPickerProps {
  /** All available models to show. */
  models?: readonly string[];
  /** Currently active model (shown with ◆ mark). */
  currentModel: string;
  /** Cursor row in the list (from useModelPicker). */
  cursor: number;
  /** Called when user presses Enter on a row. */
  onSelect: (model: string) => void;
  /** Called when user presses Escape. */
  onClose: () => void;
}

/**
 * Full-overlay model picker rendered by App when picker.isOpen === true.
 *
 * Claude-Code-desktop-grade design:
 *   ╔══════════════════════════════════════╗
 *   ║ 𓃰  Select Model          Ctrl+M ║
 *   ╠══════════════════════════════════════╣
 *   ║  ◆ claude-sonnet-4-6  ← active      ║
 *   ║  ▸ claude-opus-4-8                  ║
 *   ║  · claude-haiku-4-5                 ║
 *   ╠══════════════════════════════════════╣
 *   ║ ↑↓ navigate   Enter confirm   Esc close ║
 *   ╚══════════════════════════════════════╝
 */
export function ModelPicker({
  models = MODEL_ROSTER,
  currentModel,
  cursor,
  onSelect,
  onClose,
}: ModelPickerProps): React.ReactElement {
  const WIDTH = MODEL_PICKER_WIDTH;
  const divider = BOX.tLeft + BOX.innerH.repeat(WIDTH - 2) + BOX.tRight;

  useInput((input, key) => {
    if (key.upArrow) {
      return;
    }
    if (key.downArrow) {
      return;
    }
    if (key.return) {
      onSelect(models[cursor] ?? currentModel);
      return;
    }
    if (key.escape || (key.ctrl && input === 'm')) {
      onClose();
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="classic"
      borderColor={COLORS.amber}
      width={WIDTH}
    >
      {/* Header */}
      <Box paddingX={1} justifyContent="space-between">
        <Text color={COLORS.amberBright}>
          {REM_MARK}{'  '}
          <Text bold>Select Model</Text>
        </Text>
        <Text color={COLORS.textDim}>Ctrl+M</Text>
      </Box>

      {/* Shmagh divider */}
      <Text color={COLORS.amberDim}>{shmaghLine(WIDTH - 2)}</Text>

      {/* Model list */}
      {models.map((m, i) => {
        const isActive = m === currentModel;
        const isCursor = i === cursor;
        const prefix = isActive ? '◆' : isCursor ? '▸' : ' ·';
        const textColor = isCursor
          ? COLORS.amberBright
          : isActive
          ? COLORS.amber
          : COLORS.textSecondary;
        const bg = isCursor ? COLORS.surface : undefined;

        return (
          <Box key={m} paddingX={1}>
            <Text color={textColor} bold={isCursor}>
              {prefix}{' '}{m}
            </Text>
          </Box>
        );
      })}

      {/* Footer hint */}
      <Text color={COLORS.amberDim}>{shmaghLine(WIDTH - 2)}</Text>
      <Box paddingX={1}>
        <Text color={COLORS.textDim}>
          {'↑↓ navigate  '}
          <Text color={COLORS.amber}>Enter</Text>
          {' confirm  '}
          <Text color={COLORS.amber}>Esc</Text>
          {' close'}
        </Text>
      </Box>
    </Box>
  );
}

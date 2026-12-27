/**
 * StatusBar — bottom chrome: model / provider / tokens / cost / mode / status.
 *
 * Layout (single line):
 *  ◈ THINKING  │  claude-sonnet-4-5 [anthropic]  │  ↑12.4K ↓3.2K  │  $0.023  │  RALPH·3/50  │  [hints]
 */

import React from 'react';
import { Box, Text, useStdout } from 'ink';
import {
  COLORS,
  STATUS_ICONS,
  KEYBINDS,
  formatTokens,
  formatCostUsd,
} from '../theme.js';
import type { StatusLevel } from '../../types.js';

export interface StatusBarProps {
  status: StatusLevel;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  mode: string;
  ralphIteration?: number;
  ralphMax?: number;
  /** Whether the tool log panel is visible. */
  toolLogVisible?: boolean;
}

function statusColor(level: StatusLevel): string {
  switch (level) {
    case 'idle':        return COLORS.textDim;
    case 'thinking':    return COLORS.amberBright;
    case 'streaming':   return COLORS.amber;
    case 'tool_running':return COLORS.toolColor;
    case 'error':       return COLORS.red;
    case 'done':        return COLORS.green;
  }
}

function statusLabel(level: StatusLevel): string {
  switch (level) {
    case 'idle':        return 'IDLE';
    case 'thinking':    return 'THINKING';
    case 'streaming':   return 'STREAMING';
    case 'tool_running':return 'TOOL';
    case 'error':       return 'ERROR';
    case 'done':        return 'DONE';
  }
}

export function StatusBar({
  status,
  model,
  provider,
  inputTokens,
  outputTokens,
  totalCostUsd,
  mode,
  ralphIteration,
  ralphMax,
  toolLogVisible = false,
}: StatusBarProps): React.ReactElement {
  const { stdout } = useStdout();
  const termWidth = stdout.columns ?? 80;

  const icon = STATUS_ICONS[status];
  const color = statusColor(status);
  const label = statusLabel(status);

  const sep = <Text color={COLORS.border}> │ </Text>;

  // Keybind strip — show 4 most relevant
  const hints = KEYBINDS.slice(0, 4)
    .map((k) => `[${k.key}] ${k.action}`)
    .join('  ');

  const modeStr = mode === 'ralph' && ralphIteration !== undefined
    ? `RALPH·${ralphIteration}/${ralphMax ?? '?'}`
    : mode.toUpperCase();

  return (
    <Box
      width={termWidth}
      borderStyle="single"
      borderColor={COLORS.border}
      paddingX={1}
    >
      {/* Status indicator */}
      <Text color={color} bold>
        {icon} {label}
      </Text>

      {sep}

      {/* Model + provider */}
      <Text color={COLORS.textPrimary}>
        {model}
      </Text>
      <Text color={COLORS.amberDim}> [{provider}]</Text>

      {sep}

      {/* Token counts */}
      <Text color={COLORS.textSecondary}>
        ↑{formatTokens(inputTokens)} ↓{formatTokens(outputTokens)}
      </Text>

      {sep}

      {/* Cost */}
      <Text color={totalCostUsd > 0.5 ? COLORS.yellow : COLORS.textSecondary}>
        ${totalCostUsd.toFixed(3)}
      </Text>

      {sep}

      {/* Mode */}
      <Text color={COLORS.amberDim} bold>
        {modeStr}
      </Text>

      {/* Tool log toggle indicator */}
      {toolLogVisible && (
        <>
          {sep}
          <Text color={COLORS.toolColor}>TOOLS</Text>
        </>
      )}

      {sep}

      {/* Keybind hints — right-aligned via flex */}
      <Box flexGrow={1} justifyContent="flex-end">
        <Text color={COLORS.textDim}>{hints}</Text>
      </Box>
    </Box>
  );
}

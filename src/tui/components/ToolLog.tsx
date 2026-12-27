/**
 * ToolLog — collapsible side panel showing real-time tool call activity.
 *
 * Toggled by Ctrl+T. Displays last N tool calls with:
 * - Tool name + status (pending / done / error)
 * - Duration in ms
 * - Truncated input/output previews
 */

import React from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import { COLORS, BOX } from '../theme.js';

export interface ToolLogEntry {
  id: string;
  name: string;
  startedAt: number;
  finishedAt?: number;
  inputPreview: string;
  outputPreview?: string;
  isError?: boolean;
}

export interface ToolLogProps {
  entries: ToolLogEntry[];
  visible: boolean;
  maxEntries?: number;
}

function DurationBadge({ startedAt, finishedAt }: { startedAt: number; finishedAt?: number }): React.ReactElement {
  if (finishedAt === undefined) {
    return <Text color={COLORS.amberBright}><Spinner type="dots" /></Text>;
  }
  const ms = finishedAt - startedAt;
  const label = ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
  return <Text color={COLORS.textSecondary}>{label}</Text>;
}

export function ToolLog({ entries, visible, maxEntries = 20 }: ToolLogProps): React.ReactElement | null {
  if (!visible) return null;

  const visible_entries = entries.slice(-maxEntries);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={COLORS.toolColor}
      paddingX={1}
      width={48}
      marginLeft={1}
    >
      {/* Header */}
      <Text color={COLORS.toolColor} bold>⚙ Tool Activity</Text>
      <Text color={COLORS.border}>{BOX.thinH.repeat(44)}</Text>

      {visible_entries.length === 0 && (
        <Text color={COLORS.textDim}>No tool calls yet.</Text>
      )}

      {visible_entries.map((entry) => (
        <Box key={entry.id} flexDirection="column" marginBottom={1}>
          {/* Tool name + status */}
          <Box gap={1}>
            <Text
              color={entry.isError ? COLORS.red : entry.finishedAt ? COLORS.green : COLORS.amberBright}
              bold
            >
              {entry.isError ? '✗' : entry.finishedAt ? '✓' : '○'}
            </Text>
            <Text color={COLORS.textPrimary} bold>{entry.name}</Text>
            <Box flexGrow={1} justifyContent="flex-end">
              <DurationBadge startedAt={entry.startedAt} finishedAt={entry.finishedAt} />
            </Box>
          </Box>

          {/* Input preview */}
          <Box paddingLeft={2}>
            <Text color={COLORS.textDim} wrap="truncate">
              ↳ {entry.inputPreview.slice(0, 80)}
            </Text>
          </Box>

          {/* Output preview */}
          {entry.outputPreview !== undefined && (
            <Box paddingLeft={2}>
              <Text
                color={entry.isError ? COLORS.red : COLORS.textSecondary}
                wrap="truncate"
              >
                ← {entry.outputPreview.slice(0, 80)}
              </Text>
            </Box>
          )}
        </Box>
      ))}
    </Box>
  );
}

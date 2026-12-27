/**
 * Header component — Cybernetic rem branding bar.
 *
 * Renders:
 *   ╔═══════════ GHAZAL AI 1.0 · CYBERNETIC REEM ════════════╗
 *   ║ 𓃰  gzal                 ◇─◈─◇─◈─ shmagh motif ◇─◈─   ║
 *   ╚═════════════════════════════════════════════════════════╝
 */

import React from 'react';
import { Box, Text, useStdout } from 'ink';
import { COLORS, BOX, REM_MARK, shmaghLine, SHMAGH_UNIT } from '../theme.js';

interface HeaderProps {
  model: string;
  provider: string;
  version?: string;
}

export function Header({ model, provider, version = '1.0' }: HeaderProps): React.ReactElement {
  const { stdout } = useStdout();
  const termWidth = stdout.columns ?? 80;

  const title = ` ${REM_MARK} GZL ${version} · STEADYWRK LABS `;
  const providerTag = `[${provider}/${model}]`;

  // Build the inner content line:
  // left: title  |  right: shmagh motif + provider tag
  const innerWidth = termWidth - 4; // 2 chars for ║ on each side
  const rightSide = ` ${shmaghLine(12)} ${providerTag} `;
  const leftSide = title;
  const gap = innerWidth - leftSide.length - rightSide.length;
  const paddedLine = gap > 0
    ? leftSide + ' '.repeat(gap) + rightSide
    : (leftSide + rightSide).slice(0, innerWidth);

  const hBar = BOX.horizontal.repeat(innerWidth);

  return (
    <Box flexDirection="column" width={termWidth}>
      {/* Top border */}
      <Text color={COLORS.amberDim}>
        {BOX.topLeft}{hBar}{BOX.topRight}
      </Text>

      {/* Main header line */}
      <Box>
        <Text color={COLORS.amberDim}>{BOX.vertical}</Text>
        <Text bold color={COLORS.amber}>{leftSide}</Text>
        <Text color={COLORS.amberDim}>
          {paddedLine.slice(leftSide.length)}
        </Text>
        <Text color={COLORS.amberDim}>{BOX.vertical}</Text>
      </Box>

      {/* Shmagh divider sub-line */}
      <Box>
        <Text color={COLORS.amberDim}>{BOX.vertical}</Text>
        <Text color={COLORS.amberDim}>
          {' '}
          {shmaghLine(innerWidth - 2)}
          {' '}
        </Text>
        <Text color={COLORS.amberDim}>{BOX.vertical}</Text>
      </Box>

      {/* Bottom border */}
      <Text color={COLORS.amberDim}>
        {BOX.bottomLeft}{hBar}{BOX.bottomRight}
      </Text>
    </Box>
  );
}

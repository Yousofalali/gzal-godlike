/**
 * InputBox — amber-accented multiline-aware input with:
 * - ink-text-input for single-line entry (Ink limitation)
 * - Submit on Enter, newline on Shift+Enter (handled in TUI layer)
 * - Cancel current generation on Ctrl+K
 * - Visual border that turns amber when focused / red when generating
 * - Character / line count display
 * - Placeholder text
 */

import React, { useState, useCallback } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import TextInput from 'ink-text-input';
import { COLORS, BOX, REM_MARK } from '../theme.js';
import type { StatusLevel } from '../../types.js';

export interface InputBoxProps {
  value: string;
  onChange: (val: string) => void;
  onSubmit: (val: string) => void;
  onAbort: () => void;
  onClear: () => void;
  status: StatusLevel;
  placeholder?: string;
  disabled?: boolean;
  /** Whether to show character count. */
  showCount?: boolean;
}

export function InputBox({
  value,
  onChange,
  onSubmit,
  onAbort,
  onClear,
  status,
  placeholder = `Message ${REM_MARK} rem…`,
  disabled = false,
  showCount = true,
}: InputBoxProps): React.ReactElement {
  const { stdout } = useStdout();
  const termWidth = stdout.columns ?? 80;
  const isGenerating = status === 'thinking' || status === 'streaming' || status === 'tool_running';

  // Border color reflects state
  const borderColor = isGenerating
    ? COLORS.red
    : disabled
    ? COLORS.border
    : COLORS.amber;

  const handleSubmit = useCallback(
    (val: string) => {
      if (val.trim() === '' || disabled || isGenerating) return;
      onSubmit(val.trim());
    },
    [onSubmit, disabled, isGenerating],
  );

  // Handle Ctrl+K (abort) and Ctrl+L (clear) in the input box
  useInput((input, key) => {
    if (key.ctrl && input === 'k') {
      onAbort();
    }
    if (key.ctrl && input === 'l') {
      onClear();
    }
  });

  const charCount = value.length;
  const lineCount = value.split('\n').length;
  const countStr = lineCount > 1
    ? `${charCount}ch ${lineCount}ln`
    : `${charCount}ch`;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
      marginTop={0}
      width={termWidth}
    >
      {/* Prompt prefix + input */}
      <Box>
        <Text color={isGenerating ? COLORS.red : COLORS.amberBright} bold>
          {isGenerating ? '⟳ ' : '▸ '}
        </Text>
        {isGenerating ? (
          <Text color={COLORS.textDim}>
            {placeholder}
          </Text>
        ) : (
          <TextInput
            value={value}
            onChange={onChange}
            onSubmit={handleSubmit}
            placeholder={placeholder}
            // Ink TextInput renders the placeholder in dim style automatically
            focus={!disabled && !isGenerating}
          />
        )}

        {/* Character count — right-aligned */}
        {showCount && value.length > 0 && (
          <Box flexGrow={1} justifyContent="flex-end">
            <Text color={COLORS.textDim}>{countStr}</Text>
          </Box>
        )}
      </Box>

      {/* Hint line when generating */}
      {isGenerating && (
        <Text color={COLORS.textDim}>
          Press Ctrl+K to cancel
        </Text>
      )}
    </Box>
  );
}

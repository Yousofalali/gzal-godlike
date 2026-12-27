/**
 * MessageList — scrollable conversation history.
 *
 * Renders user/assistant/tool messages with:
 * - Role-labeled headers with timestamps
 * - Streaming partial text with amber cursor blinking
 * - Tool call blocks (purple) with collapsible input/output
 * - Error messages in red
 * - Shmagh separator between turns
 */

import React, { useRef, useState, useEffect } from 'react';
import { Box, Text, useStdout } from 'ink';
import Spinner from 'ink-spinner';
import {
  COLORS,
  ROLE_PREFIX,
  SPINNER_FRAMES,
  THINKING_FRAMES,
  THINKING_VERBS,
  shmaghLine,
  BOX,
} from '../theme.js';
import type { Message, ContentPart, StatusLevel } from '../../types.js';

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function Timestamp({ ts }: { ts: number }): React.ReactElement {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return <Text color={COLORS.textDim}>{hh}:{mm}:{ss}</Text>;
}

interface ContentPartViewProps {
  part: ContentPart;
  streaming?: boolean;
  colWidth: number;
}

function ContentPartView({ part, streaming = false, colWidth }: ContentPartViewProps): React.ReactElement {
  if (part.type === 'text' && part.text !== undefined) {
    const lines = part.text.split('\n');
    return (
      <Box flexDirection="column">
        {lines.map((line, i) => (
          <Box key={i}>
            <Text color={COLORS.textPrimary} wrap="wrap">{line}</Text>
            {streaming && i === lines.length - 1 && (
              <Text color={COLORS.amberBright}>▌</Text>
            )}
          </Box>
        ))}
      </Box>
    );
  }

  if (part.type === 'tool_call' && part.toolCall) {
    const tc = part.toolCall;
    const argsStr = JSON.stringify(tc.arguments, null, 2);
    const preview = argsStr.length > 200 ? argsStr.slice(0, 200) + '…' : argsStr;
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={COLORS.toolColor}
        paddingX={1}
        marginY={0}
      >
        <Text color={COLORS.toolColor} bold>⚙ {tc.name}</Text>
        <Text color={COLORS.textDim} dimColor>{preview}</Text>
      </Box>
    );
  }

  if (part.type === 'tool_result' && part.toolResult) {
    const tr = part.toolResult;
    const preview = tr.content.length > 300 ? tr.content.slice(0, 300) + '…' : tr.content;
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={tr.isError ? COLORS.red : COLORS.green}
        paddingX={1}
        marginY={0}
      >
        <Text color={tr.isError ? COLORS.red : COLORS.green} bold>
          {tr.isError ? '✗ ERROR' : '✓ result'} [{tr.toolCallId.slice(0, 8)}]
        </Text>
        <Text color={COLORS.textSecondary} wrap="wrap">{preview}</Text>
      </Box>
    );
  }

  return <></>;
}

// ---------------------------------------------------------------------------
// Single message row
// ---------------------------------------------------------------------------

interface MessageRowProps {
  message: Message & { id?: string; timestamp?: number; streaming?: boolean };
  colWidth: number;
  isLast: boolean;
}

function MessageRow({ message, colWidth, isLast }: MessageRowProps): React.ReactElement {
  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';
  const roleColor = isUser ? COLORS.cyan : isAssistant ? COLORS.amber : COLORS.textDim;
  const prefix = ROLE_PREFIX[message.role] ?? message.role;

  const parts: ContentPart[] = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : message.content;

  return (
    <Box flexDirection="column" marginBottom={1}>
      {/* Role header */}
      <Box gap={1}>
        <Text color={roleColor} bold>{prefix}</Text>
        {message.timestamp !== undefined && (
          <Timestamp ts={message.timestamp} />
        )}
        {message.streaming && (
          <Text color={COLORS.amberBright}>
            <Spinner type="dots" />
          </Text>
        )}
      </Box>

      {/* Content parts */}
      <Box flexDirection="column" paddingLeft={2}>
        {parts.map((part, i) => (
          <ContentPartView
            key={i}
            part={part}
            streaming={message.streaming === true && i === parts.length - 1}
            colWidth={colWidth - 2}
          />
        ))}
      </Box>

      {/* Shmagh divider between turns (not after last message) */}
      {!isLast && (
        <Text color={COLORS.border}>
          {shmaghLine(Math.min(colWidth, 60))}
        </Text>
      )}
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Thinking block display
// ---------------------------------------------------------------------------

interface ThinkingBlockProps {
  visible: boolean;
}

function ThinkingBlock({ visible }: ThinkingBlockProps): React.ReactElement | null {
  const [verbIdx, setVerbIdx] = useState(0);
  useEffect(() => {
    if (!visible) return;
    const id = setInterval(() => {
      setVerbIdx((p) => (p + 1) % THINKING_VERBS.length);
    }, 1400);
    return () => clearInterval(id);
  }, [visible]);

  if (!visible) return null;
  const verb = THINKING_VERBS[verbIdx] ?? THINKING_VERBS[0] ?? 'thinking';
  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.amberDim}
      paddingX={1}
      marginBottom={1}
    >
      <Text color={COLORS.amberDim}>
        <Spinner type="dots" />
      </Text>
      <Text color={COLORS.amberDim}> {verb}…</Text>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export interface MessageListProps {
  messages: Array<Message & { id?: string; timestamp?: number; streaming?: boolean }>;
  status: StatusLevel;
  /** Max height in terminal lines (dynamic). */
  maxHeight?: number;
}

export function MessageList({
  messages,
  status,
  maxHeight = 30,
}: MessageListProps): React.ReactElement {
  const { stdout } = useStdout();
  const colWidth = stdout.columns ?? 80;

  // Show thinking spinner when model is generating but no streaming text yet
  const isThinking = status === 'thinking';
  const isStreaming = status === 'streaming';
  const lastMsg = messages[messages.length - 1];
  const lastIsAssistant = lastMsg?.role === 'assistant';

  // We show the most recent N messages that fit
  // For a real scrollback this would need a virtual list — for Ink we show tail
  const visibleMessages = messages.slice(-40);

  return (
    <Box
      flexDirection="column"
      height={maxHeight}
      overflow="hidden"
    >
      {visibleMessages.length === 0 && (
        <Box paddingX={2} paddingY={1}>
          <Text color={COLORS.textDim}>
            ◇ Start a conversation. Type below and press Enter.
          </Text>
        </Box>
      )}

      {visibleMessages.map((msg, i) => (
        <MessageRow
          key={msg.id ?? i}
          message={msg}
          colWidth={colWidth}
          isLast={i === visibleMessages.length - 1}
        />
      ))}

      {/* Thinking indicator when no streaming text yet */}
      <ThinkingBlock visible={isThinking && (!lastIsAssistant || !lastMsg?.streaming)} />
    </Box>
  );
}

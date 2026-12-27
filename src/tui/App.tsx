/**
 * gzal AI 2.0 — Root TUI application component.
 *
 * Layout:
 * ┌──────────────────────────────────────────────────┐
 * │ Header                                           │
 * ├──────────────────────────────────────────────────┤
 * │ MessageList                    │ ToolLog (opt)  │
 * │ (scrollback, streaming output) │                │
 * ├──────────────────────────────────────────────────┤
 * │ ChromeBars (Context + Usage + Hint)              │
 * ├──────────────────────────────────────────────────┤
 * │ InputBox                                         │
 * ├──────────────────────────────────────────────────┤
 * │ StatusBar                                        │
 * └──────────────────────────────────────────────────┘
 *
 * State machine:
 *  idle → [user types + Enter] → thinking → streaming → idle
 *  streaming → [Ctrl+K] → idle (abort)
 *  streaming → [tool call] → tool_running → streaming → idle
 *
 * All provider interaction flows through OrchestratorDeps injected from
 * the parent (src/cli.ts). This component is PURE presentation + state.
 */

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import {
  COLORS,
  STATUS_BAR_LINES,
  INPUT_BOX_LINES,
  CHROME_LINES,
  MIN_MESSAGE_HEIGHT,
  MIN_TERM_WIDTH,
  MIN_TERM_HEIGHT,
} from './theme.js';
import { Header } from './components/Header.js';
import { StatusBar } from './components/StatusBar.js';
import { MessageList } from './components/MessageList.js';
import { InputBox } from './components/InputBox.js';
import { ToolLog } from './components/ToolLog.js';
import { ChromeBars } from './bars.js';
import type { ToolLogEntry } from './components/ToolLog.js';
import type {
  Message,
  ContentPart,
  MessageRole,
  StreamChunk,
  TokenUsage,
  ToolCall,
  ToolResult,
  StatusLevel,
  Provider,
  ProviderConfig,
} from '../types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TuiMessage = Message & {
  id: string;
  timestamp: number;
  streaming?: boolean;
};

export interface TuiConfig {
  model: string;
  provider: string;
  providerType: ProviderConfig['provider'];
  version?: string;
  maxBudgetUsd?: number;
  mode?: 'interactive' | 'ralph' | 'headless';
  ralphIteration?: number;
  ralphMax?: number;
}

/**
 * Dependencies injected by cli.ts.
 * The TUI does NOT import any SDK directly — all I/O goes through these.
 */
export interface TuiDeps {
  /**
   * Send a user message and receive an async stream.
   * The stream must yield StreamChunk objects from types.ts.
   */
  sendMessage: (
    history: Message[],
    userText: string,
  ) => AsyncIterable<StreamChunk>;

  /**
   * Execute a tool call. Called when the model requests tool use.
   */
  executeTool?: (call: ToolCall) => Promise<ToolResult>;

  /**
   * Called when the user quits cleanly (Ctrl+C).
   */
  onQuit?: () => void;

  /**
   * Called on session save (after each turn).
   */
  onSave?: (messages: TuiMessage[], usage: TokenUsage) => Promise<void>;

  /**
   * Signal to abort the in-flight request.
   */
  abortSignal?: AbortController;
}

interface AppProps {
  config: TuiConfig;
  deps: TuiDeps;
  /** Pre-loaded history (resuming a session). */
  initialMessages?: TuiMessage[];
  /** Pre-loaded token usage. */
  initialUsage?: TokenUsage;
}

// ---------------------------------------------------------------------------
// ID generator
// ---------------------------------------------------------------------------

let _idCounter = 0;
function nextId(): string {
  return `msg_${Date.now()}_${++_idCounter}`;
}

// ---------------------------------------------------------------------------
// Root component
// ---------------------------------------------------------------------------

export function App({ config, deps, initialMessages = [], initialUsage }: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const termHeight = stdout.rows ?? 40;
  const termWidth = stdout.columns ?? 80;

  // ---------------------------------------------------------------------------
  // Responsive layout guard
  // ---------------------------------------------------------------------------

  const isCompact = termWidth < MIN_TERM_WIDTH || termHeight < MIN_TERM_HEIGHT;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  const [messages, setMessages] = useState<TuiMessage[]>(initialMessages);
  const [inputValue, setInputValue] = useState('');
  const [status, setStatus] = useState<StatusLevel>('idle');
  const [toolLogVisible, setToolLogVisible] = useState(false);
  const [toolLogEntries, setToolLogEntries] = useState<ToolLogEntry[]>([]);
  const [lastError, setLastError] = useState<string | undefined>();
  const [usage, setUsage] = useState<TokenUsage>(
    initialUsage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  );
  const [totalCostUsd, setTotalCostUsd] = useState(0);

  const abortRef = useRef<AbortController | undefined>(deps.abortSignal);
  const streamingMsgIdRef = useRef<string | undefined>();

  // ---------------------------------------------------------------------------
  // Computed layout heights
  // ---------------------------------------------------------------------------

  const chromeLines = isCompact ? INPUT_BOX_LINES + 1 : CHROME_LINES;
  const messageListHeight = Math.max(MIN_MESSAGE_HEIGHT, termHeight - chromeLines - INPUT_BOX_LINES - 2);

  // ---------------------------------------------------------------------------
  // Tool log helpers
  // ---------------------------------------------------------------------------

  const addToolEntry = useCallback((entry: ToolLogEntry) => {
    setToolLogEntries((prev) => [...prev, entry]);
  }, []);

  const updateToolEntry = useCallback((id: string, patch: Partial<ToolLogEntry>) => {
    setToolLogEntries((prev) =>
      prev.map((e) => (e.id === id ? { ...e, ...patch } : e)),
    );
  }, []);

  // ---------------------------------------------------------------------------
  // Streaming handler
  // ---------------------------------------------------------------------------

  const processStream = useCallback(
    async (userText: string) => {
      // Build history snapshot before adding the new user message
      const historyForApi: Message[] = messages.map(({ id: _id, timestamp: _ts, streaming: _s, ...rest }) => rest);

      // Add user message to local state immediately
      const userMsg: TuiMessage = {
        id: nextId(),
        role: 'user' as MessageRole,
        content: userText,
        timestamp: Date.now(),
      };
      setMessages((prev) => [...prev, userMsg]);
      setStatus('thinking');
      setLastError(undefined);

      // Create a placeholder streaming assistant message
      const assistantMsgId = nextId();
      streamingMsgIdRef.current = assistantMsgId;
      const assistantMsg: TuiMessage = {
        id: assistantMsgId,
        role: 'assistant' as MessageRole,
        content: [],
        timestamp: Date.now(),
        streaming: true,
      };
      setMessages((prev) => [...prev, assistantMsg]);

      // Accumulated text for current text block
      let accumulatedText = '';
      let pendingToolCalls: Map<string, Partial<ToolCall>> = new Map();

      try {
        const stream = deps.sendMessage(
          [...historyForApi, { role: 'user', content: userText }],
          userText,
        );

        for await (const chunk of stream) {
          if (chunk.type === 'text_delta' && chunk.text) {
            accumulatedText += chunk.text;
            setStatus('streaming');

            // Update the streaming assistant message
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== assistantMsgId) return m;
                const parts: ContentPart[] = [{ type: 'text', text: accumulatedText }];
                return { ...m, content: parts, streaming: true };
              }),
            );
          }

          if (chunk.type === 'tool_call_delta' && chunk.toolCall) {
            const tc = chunk.toolCall;
            if (tc.id) {
              const existing = pendingToolCalls.get(tc.id) ?? { id: tc.id };
              pendingToolCalls.set(tc.id, {
                ...existing,
                name: tc.name ?? existing.name,
                arguments: { ...(existing.arguments ?? {}), ...(tc.arguments ?? {}) },
              });
            }
          }

          if (chunk.type === 'tool_call_complete' && chunk.toolCall?.id) {
            const tcId = chunk.toolCall.id;
            const pending = pendingToolCalls.get(tcId);
            if (pending?.name && pending.id) {
              const call: ToolCall = {
                id: pending.id,
                name: pending.name,
                arguments: pending.arguments ?? {},
              };

              // Add tool call to the assistant message content
              const toolCallPart: ContentPart = { type: 'tool_call', toolCall: call };
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== assistantMsgId) return m;
                  const parts: ContentPart[] = [
                    ...(Array.isArray(m.content) ? m.content : [{ type: 'text' as const, text: accumulatedText }]),
                    toolCallPart,
                  ];
                  return { ...m, content: parts };
                }),
              );

              // Log to tool panel
              const logId = `tool_${tcId}`;
              const inputPreview = JSON.stringify(call.arguments).slice(0, 120);
              addToolEntry({
                id: logId,
                name: call.name,
                startedAt: Date.now(),
                inputPreview,
              });

              setStatus('tool_running');

              // Execute the tool
              if (deps.executeTool) {
                try {
                  const result = await deps.executeTool(call);
                  updateToolEntry(logId, {
                    finishedAt: Date.now(),
                    outputPreview: result.content.slice(0, 120),
                    isError: result.isError,
                  });

                  // Add tool result to messages
                  const toolResultPart: ContentPart = { type: 'tool_result', toolResult: result };
                  const toolResultMsg: TuiMessage = {
                    id: nextId(),
                    role: 'tool' as MessageRole,
                    content: [toolResultPart],
                    timestamp: Date.now(),
                  };
                  setMessages((prev) => [...prev, toolResultMsg]);
                } catch (toolErr) {
                  const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
                  updateToolEntry(logId, {
                    finishedAt: Date.now(),
                    outputPreview: errMsg,
                    isError: true,
                  });
                }
              }

              pendingToolCalls.delete(tcId);
              setStatus('streaming');
            }
          }

          if (chunk.type === 'message_stop' && chunk.usage) {
            const u = chunk.usage;
            setUsage((prev) => ({
              inputTokens: prev.inputTokens + (u.inputTokens ?? 0),
              outputTokens: prev.outputTokens + (u.outputTokens ?? 0),
              cacheReadTokens: (prev.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0),
              cacheWriteTokens: (prev.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0),
            }));
            // Rough cost estimate (Sonnet 4.5 rates as default)
            const inputCost = ((u.inputTokens ?? 0) / 1_000_000) * 3.0;
            const outputCost = ((u.outputTokens ?? 0) / 1_000_000) * 15.0;
            setTotalCostUsd((prev) => prev + inputCost + outputCost);
          }

          if (chunk.type === 'error') {
            setLastError(chunk.error);
            setStatus('error');
          }
        }

        // Finalize the streaming message
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId ? { ...m, streaming: false } : m,
          ),
        );
        setStatus('idle');
        streamingMsgIdRef.current = undefined;

        // Persist session
        if (deps.onSave) {
          const finalMessages = [...messages];
          await deps.onSave(finalMessages, usage);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== 'AbortError' && msg !== 'The operation was aborted') {
          setLastError(msg);
          setStatus('error');
        } else {
          setStatus('idle');
        }
        // Mark assistant message as non-streaming
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId ? { ...m, streaming: false } : m,
          ),
        );
        streamingMsgIdRef.current = undefined;
      }
    },
    [messages, deps, usage, addToolEntry, updateToolEntry],
  );

  // ---------------------------------------------------------------------------
  // Input handlers
  // ---------------------------------------------------------------------------

  const handleSubmit = useCallback(
    (val: string) => {
      if (status !== 'idle' || val.trim() === '') return;
      setInputValue('');
      void processStream(val.trim());
    },
    [status, processStream],
  );

  const handleAbort = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = new AbortController();
    }
    setStatus('idle');
    // Mark current streaming msg as done
    if (streamingMsgIdRef.current) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === streamingMsgIdRef.current ? { ...m, streaming: false } : m,
        ),
      );
      streamingMsgIdRef.current = undefined;
    }
  }, []);

  const handleClear = useCallback(() => {
    if (status !== 'idle') return;
    setMessages([]);
    setUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    setTotalCostUsd(0);
    setToolLogEntries([]);
    setLastError(undefined);
  }, [status]);

  // ---------------------------------------------------------------------------
  // Global keybinds
  // ---------------------------------------------------------------------------

  useInput((input, key) => {
    // Ctrl+C = quit
    if (key.ctrl && input === 'c') {
      deps.onQuit?.();
      exit();
      return;
    }
    // Ctrl+T = toggle tool log
    if (key.ctrl && input === 't') {
      setToolLogVisible((v) => !v);
      return;
    }
    // Ctrl+L = clear (only when idle — input box also handles this)
    if (key.ctrl && input === 'l' && status === 'idle') {
      handleClear();
      return;
    }
  });

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const mode = config.mode ?? 'interactive';

  return (
    <Box flexDirection="column" width={termWidth}>
      {/* Header */}
      <Header
        model={config.model}
        provider={config.provider}
        version={config.version}
      />

      {/* Main content area */}
      <Box flexDirection="row" flexGrow={1}>
        {/* Message list — takes remaining width */}
        <Box flexDirection="column" flexGrow={1}>
          <MessageList
            messages={messages}
            status={status}
            maxHeight={messageListHeight}
          />

          {/* Error display */}
          {lastError && status === 'error' && (
            <Box
              borderStyle="round"
              borderColor={COLORS.red}
              paddingX={1}
              marginX={1}
            >
              <Text color={COLORS.red} bold>✗ Error: </Text>
              <Text color={COLORS.textPrimary} wrap="wrap">{lastError}</Text>
            </Box>
          )}
        </Box>

        {/* Tool log panel (conditional) */}
        <ToolLog
          entries={toolLogEntries}
          visible={toolLogVisible}
          maxEntries={20}
        />
      </Box>

      {/* Chrome bars (Context + Usage + Hint) */}
      {!isCompact && (
        <ChromeBars
          state={{
            model: config.model,
            provider: config.provider,
            status,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            totalCostUsd,
            maxBudgetUsd: config.maxBudgetUsd,
            mode,
            tier: undefined,
            ralphIteration: config.ralphIteration,
            ralphMax: config.ralphMax,
          }}
        />
      )}

      {/* Input box */}
      <InputBox
        value={inputValue}
        onChange={setInputValue}
        onSubmit={handleSubmit}
        onAbort={handleAbort}
        onClear={handleClear}
        status={status}
        disabled={status !== 'idle'}
      />

      {/* Status bar */}
      <StatusBar
        status={status}
        model={config.model}
        provider={config.provider}
        inputTokens={usage.inputTokens}
        outputTokens={usage.outputTokens}
        totalCostUsd={totalCostUsd}
        mode={mode}
        ralphIteration={config.ralphIteration}
        ralphMax={config.ralphMax}
        toolLogVisible={toolLogVisible}
      />
    </Box>
  );
}

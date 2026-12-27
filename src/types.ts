/**
 * gzal AI 1.0 — Shared Type Contract (spine lane)
 * All lanes import from this file. Do NOT duplicate these types elsewhere.
 *
 * Provider interface is the multi-model abstraction layer.
 * StreamChunk is the normalized streaming unit across all providers.
 * ToolCall / ToolResult normalize function-calling across SDKs.
 */

// ---------------------------------------------------------------------------
// Tool use (function-calling) — normalized cross-provider
// ---------------------------------------------------------------------------

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object for the tool's input parameters. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw parsed JSON arguments from the model. */
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  toolCallId: string;
  content: string;
  isError?: boolean;
}

// ---------------------------------------------------------------------------
// Message types
// ---------------------------------------------------------------------------

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ContentPart {
  type: 'text' | 'tool_call' | 'tool_result' | 'image_url';
  text?: string;
  toolCall?: ToolCall;
  toolResult?: ToolResult;
  imageUrl?: string;
}

export interface Message {
  role: MessageRole;
  /** For simple text messages, content is a string. For mixed content, use parts. */
  content: string | ContentPart[];
  name?: string;
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

export type StreamChunkType =
  | 'text_delta'
  | 'tool_call_delta'
  | 'tool_call_complete'
  | 'message_start'
  | 'message_stop'
  | 'error';

export interface StreamChunk {
  type: StreamChunkType;
  /** Incremental text delta for text_delta chunks. */
  text?: string;
  /** Partial or complete tool call. */
  toolCall?: Partial<ToolCall>;
  /** Usage info — populated in message_stop. */
  usage?: TokenUsage;
  /** Error message for error chunks. */
  error?: string;
  /** Model that generated this chunk. */
  model?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

// ---------------------------------------------------------------------------
// Completion response (non-streaming)
// ---------------------------------------------------------------------------

export interface CompletionResponse {
  /** Primary text content of the response. */
  content: string;
  /** Any tool calls the model wants to make. */
  toolCalls: ToolCall[];
  usage: TokenUsage;
  /** Actual model string returned by the provider. */
  model: string;
  /** Stop reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' */
  stopReason: string;
  /** Whether the completion token was found (gzal loop signal). */
  isComplete?: boolean;
}

// ---------------------------------------------------------------------------
// Provider interface — the core abstraction
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  /** Provider type identifier. */
  provider: 'anthropic' | 'openai' | 'openrouter' | 'ollama' | 'local';
  /** Model identifier (provider-specific). */
  model: string;
  /** API key — read from env if not supplied. */
  apiKey?: string;
  /** Base URL for custom endpoints (Ollama, OpenRouter, local). */
  baseUrl?: string;
  /** Max tokens to generate. Default: 8192. */
  maxTokens?: number;
  /** Temperature 0-1. Default: 0.7. */
  temperature?: number;
  /** System prompt injected at the start of every conversation. */
  systemPrompt?: string;
  /** Tools available to the model. */
  tools?: ToolDefinition[];
}

export interface Provider {
  /** Provider name for logging / routing decisions. */
  readonly name: string;
  /** Model currently configured. */
  readonly model: string;
  /** Provider type. */
  readonly providerType: ProviderConfig['provider'];

  /**
   * Non-streaming completion. Returns the full response after the model finishes.
   */
  complete(messages: Message[], options?: Partial<ProviderConfig>): Promise<CompletionResponse>;

  /**
   * Streaming completion. Yields StreamChunks as they arrive.
   * Caller iterates with `for await (const chunk of provider.stream(...))`.
   */
  stream(messages: Message[], options?: Partial<ProviderConfig>): AsyncIterable<StreamChunk>;

  /**
   * Check whether the provider is reachable (key valid, model accessible).
   * Returns null on success, error string on failure.
   */
  healthCheck(): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Router config
// ---------------------------------------------------------------------------

export type TaskTier = 'architecture' | 'implement' | 'guard' | 'research' | 'auto';

export interface RouterConfig {
  /** Ordered list of provider configs per tier. First healthy = used. */
  tiers: Partial<Record<TaskTier, ProviderConfig[]>>;
  /** Default tier when none is specified. */
  defaultTier?: TaskTier;
  /** Whether to auto-fall back on 429/529 errors. Default: true. */
  autoFallback?: boolean;
  /** Max fallback attempts before giving up. Default: 3. */
  maxFallbacks?: number;
}

export interface RouteDecision {
  provider: Provider;
  config: ProviderConfig;
  tier: TaskTier;
  fallbackIndex: number;
}

// ---------------------------------------------------------------------------
// gzal loop types (used by ralph lane + provider lane)
// ---------------------------------------------------------------------------

export interface LoopOutput {
  status: 'complete' | 'running' | 'error' | 'max_iterations';
  summary: string;
  filesModified?: string[];
  completionToken?: string;
  iterations: number;
  model: string;
  usage?: TokenUsage;
}

// ---------------------------------------------------------------------------
// TUI / UI types (defined here so all lanes can reference without dep on tui/)
// ---------------------------------------------------------------------------

/**
 * Status level for the TUI state machine.
 * idle → thinking → streaming → idle (or error)
 * Any state can transition to error.
 * tool_running is a sub-state of streaming.
 */
export type StatusLevel =
  | 'idle'
  | 'thinking'
  | 'streaming'
  | 'tool_running'
  | 'error'
  | 'done';

/**
 * Agent operating mode.
 * interactive = TUI REPL
 * ralph       = autonomous loop (headless with TUI progress display)
 * headless    = pure CI/scripted mode, no TUI
 */
export type AgentMode = 'interactive' | 'ralph' | 'headless';

// ---------------------------------------------------------------------------
// Tool execution interfaces (used by tools/index.ts and executioner.ts)
// ---------------------------------------------------------------------------

/**
 * Runtime context passed to every tool execution call.
 */
export interface ToolContext {
  /** Working directory for relative path resolution. */
  cwd: string;
  /** If true, write/edit/bash tools are blocked. */
  readOnly: boolean;
  /** If true, log tool calls and results to stderr. */
  verbose: boolean;
}

/**
 * A fully-defined, executable tool.
 * Tools implement this interface and are registered in the tool registry.
 */
export interface Tool {
  /** Unique name used in ToolCall.name from the model. */
  name: string;
  /** Human-readable description passed to the model as a tool definition. */
  description: string;
  /** JSON Schema for the tool's input parameters. */
  inputSchema: Record<string, unknown>;
  /**
   * Execute the tool with the given input and context.
   * Returns a ToolResult — toolCallId is filled in by the Executioner,
   * so the Tool itself only fills content and optionally isError + metadata.
   */
  execute(
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<{ content: string; isError?: boolean; metadata?: Record<string, unknown> }>;
}

// ---------------------------------------------------------------------------
// Re-export for convenience
// ---------------------------------------------------------------------------

export type { Provider as IProvider };

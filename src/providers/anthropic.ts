/**
 * gzal — Anthropic provider
 * Models: claude-opus-4-8 / claude-sonnet-4-6 / claude-haiku-4-5
 * Uses @anthropic-ai/sdk with full streaming + tool-use support.
 * Handles prompt caching via cache_control on system prompt (ephemeral, 5min TTL).
 */

import Anthropic from '@anthropic-ai/sdk';
import type {
  CompletionResponse,
  ContentPart,
  Message,
  Provider,
  ProviderConfig,
  StreamChunk,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from '../types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const ANTHROPIC_MODELS = {
  opus: 'claude-opus-4-8',
  sonnet: 'claude-sonnet-4-6',
  haiku: 'claude-haiku-4-5',
} as const;

export type AnthropicModelAlias = keyof typeof ANTHROPIC_MODELS;
export type AnthropicModelId = (typeof ANTHROPIC_MODELS)[AnthropicModelAlias];

const DEFAULT_MAX_TOKENS = 8192;

// ---------------------------------------------------------------------------
// Message conversion: gzal → Anthropic SDK
// ---------------------------------------------------------------------------

function contentToAnthropicText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((p) => p.type === 'text' && p.text)
    .map((p) => p.text ?? '')
    .join('');
}

function messagesToAnthropicParams(
  messages: Message[],
  tools?: ToolDefinition[],
): Anthropic.MessageParam[] {
  const params: Anthropic.MessageParam[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') continue; // handled as system param separately

    if (msg.role === 'tool') {
      // Tool results come after assistant tool_use blocks
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const toolResultParts: Anthropic.ToolResultBlockParam[] = parts
        .filter((p) => p.type === 'tool_result' && p.toolResult)
        .map((p) => ({
          type: 'tool_result' as const,
          tool_use_id: p.toolResult!.toolCallId,
          content: p.toolResult!.content,
          is_error: p.toolResult!.isError ?? false,
        }));

      if (toolResultParts.length > 0) {
        params.push({ role: 'user', content: toolResultParts });
      }
      continue;
    }

    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const contentBlocks: Anthropic.ContentBlockParam[] = [];
      for (const part of msg.content) {
        if (part.type === 'text' && part.text) {
          contentBlocks.push({ type: 'text', text: part.text });
        } else if (part.type === 'tool_call' && part.toolCall) {
          contentBlocks.push({
            type: 'tool_use',
            id: part.toolCall.id,
            name: part.toolCall.name,
            input: part.toolCall.arguments,
          });
        }
      }
      params.push({ role: 'assistant', content: contentBlocks });
      continue;
    }

    // Simple user/assistant text
    const text = contentToAnthropicText(msg.content);
    if (text) {
      params.push({
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: text,
      });
    }
  }

  return params;
}

function toolsToAnthropicTools(tools: ToolDefinition[]): Anthropic.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as Anthropic.Tool['input_schema'],
  }));
}

// ---------------------------------------------------------------------------
// Response conversion: Anthropic SDK → gzal
// ---------------------------------------------------------------------------

function extractToolCalls(content: Anthropic.ContentBlock[]): ToolCall[] {
  return content
    .filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
    .map((b) => ({
      id: b.id,
      name: b.name,
      arguments: b.input as Record<string, unknown>,
    }));
}

function extractText(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function mapUsage(usage: Anthropic.Usage): TokenUsage {
  const u = usage as unknown as Record<string, unknown>;
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: u['cache_read_input_tokens'] as number | undefined,
    cacheWriteTokens: u['cache_creation_input_tokens'] as number | undefined,
  };
}

function mapStopReason(reason: string | null): string {
  switch (reason) {
    case 'end_turn':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    default:
      return reason ?? 'unknown';
  }
}

// ---------------------------------------------------------------------------
// AnthropicProvider class
// ---------------------------------------------------------------------------

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';
  readonly providerType = 'anthropic' as const;
  readonly model: string;

  private readonly client: Anthropic;
  private readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    const apiKey = config.apiKey ?? process.env['ANTHROPIC_API_KEY'];
    if (!apiKey) {
      throw new Error(
        'AnthropicProvider: no API key.\n' +
          'Set ANTHROPIC_API_KEY environment variable or pass apiKey in config.',
      );
    }

    this.config = config;
    this.model = config.model;
    this.client = new Anthropic({
      apiKey,
      baseURL: config.baseUrl,
    });
  }

  async complete(messages: Message[], options?: Partial<ProviderConfig>): Promise<CompletionResponse> {
    const merged = { ...this.config, ...options };
    const systemMsg = messages.find((m) => m.role === 'system');
    const systemText =
      merged.systemPrompt ??
      (systemMsg ? contentToAnthropicText(systemMsg.content) : undefined);

    const anthropicMessages = messagesToAnthropicParams(messages, merged.tools);
    const tools = merged.tools ? toolsToAnthropicTools(merged.tools) : undefined;

    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: merged.model ?? this.model,
      max_tokens: merged.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: anthropicMessages,
      ...(systemText
        ? {
            system: [
              {
                type: 'text' as const,
                text: systemText,
                // Prompt cache breakpoint — 5-minute TTL, reduces cost on repeated calls
                cache_control: { type: 'ephemeral' as const },
              },
            ],
          }
        : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(merged.temperature !== undefined ? { temperature: merged.temperature } : {}),
    };

    const response = await this.client.messages.create(params);

    return {
      content: extractText(response.content),
      toolCalls: extractToolCalls(response.content),
      usage: mapUsage(response.usage),
      model: response.model,
      stopReason: mapStopReason(response.stop_reason),
    };
  }

  async *stream(
    messages: Message[],
    options?: Partial<ProviderConfig>,
  ): AsyncIterable<StreamChunk> {
    const merged = { ...this.config, ...options };
    const systemMsg = messages.find((m) => m.role === 'system');
    const systemText =
      merged.systemPrompt ??
      (systemMsg ? contentToAnthropicText(systemMsg.content) : undefined);

    const anthropicMessages = messagesToAnthropicParams(messages, merged.tools);
    const tools = merged.tools ? toolsToAnthropicTools(merged.tools) : undefined;

    const params: Anthropic.MessageStreamParams = {
      model: merged.model ?? this.model,
      max_tokens: merged.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: anthropicMessages,
      ...(systemText
        ? {
            system: [
              {
                type: 'text' as const,
                text: systemText,
                cache_control: { type: 'ephemeral' as const },
              },
            ],
          }
        : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(merged.temperature !== undefined ? { temperature: merged.temperature } : {}),
    };

    // Partial tool call state for assembling complete ToolCall across deltas
    const partialToolCalls = new Map<
      number,
      { id: string; name: string; argumentsJson: string }
    >();

    const stream = this.client.messages.stream(params);

    yield { type: 'message_start', model: merged.model ?? this.model };

    for await (const event of stream) {
      switch (event.type) {
        case 'content_block_start': {
          if (event.content_block.type === 'tool_use') {
            partialToolCalls.set(event.index, {
              id: event.content_block.id,
              name: event.content_block.name,
              argumentsJson: '',
            });
          }
          break;
        }

        case 'content_block_delta': {
          const delta = event.delta;
          if (delta.type === 'text_delta') {
            yield { type: 'text_delta', text: delta.text };
          } else if (delta.type === 'input_json_delta') {
            const partial = partialToolCalls.get(event.index);
            if (partial) {
              partial.argumentsJson += delta.partial_json;
              yield {
                type: 'tool_call_delta',
                toolCall: {
                  id: partial.id,
                  name: partial.name,
                  arguments: {} as Record<string, unknown>,
                },
              };
            }
          }
          break;
        }

        case 'content_block_stop': {
          const partial = partialToolCalls.get(event.index);
          if (partial) {
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = JSON.parse(partial.argumentsJson || '{}') as Record<string, unknown>;
            } catch {
              // malformed JSON from model — use empty object
            }
            yield {
              type: 'tool_call_complete',
              toolCall: {
                id: partial.id,
                name: partial.name,
                arguments: parsedArgs,
              },
            };
            partialToolCalls.delete(event.index);
          }
          break;
        }

        case 'message_delta': {
          if (event.usage) {
            yield {
              type: 'message_stop',
              usage: {
                inputTokens: 0, // input tokens in message_start not available here
                outputTokens: event.usage.output_tokens,
              },
            };
          }
          break;
        }

        case 'message_stop':
          // Final stop — stream handles this internally
          break;

        default:
          break;
      }
    }

    // Emit final usage from the accumulated message
    const finalMessage = await stream.finalMessage();
    yield {
      type: 'message_stop',
      model: finalMessage.model,
      usage: mapUsage(finalMessage.usage),
    };
  }

  async healthCheck(): Promise<string | null> {
    try {
      await this.client.messages.create({
        model: this.model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
}

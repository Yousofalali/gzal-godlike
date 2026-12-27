/**
 * gzal — OpenAI provider
 * Supports GPT-4o, GPT-4o-mini, GPT-4-turbo, o1, o3, etc.
 * Full streaming + function calling via openai SDK.
 * Also used as the base for any OpenAI-compatible API (Groq, Mistral, Together, etc.)
 * by overriding baseUrl.
 */

import OpenAI from 'openai';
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
// Message conversion: gzal → OpenAI SDK
// ---------------------------------------------------------------------------

function contentToText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((p) => p.type === 'text' && p.text)
    .map((p) => p.text ?? '')
    .join('');
}

function messagesToOpenAIParams(messages: Message[]): OpenAI.ChatCompletionMessageParam[] {
  const params: OpenAI.ChatCompletionMessageParam[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case 'system': {
        params.push({ role: 'system', content: contentToText(msg.content) });
        break;
      }

      case 'user': {
        const text = contentToText(msg.content);
        params.push({ role: 'user', content: text });
        break;
      }

      case 'assistant': {
        if (Array.isArray(msg.content)) {
          const text = msg.content
            .filter((p) => p.type === 'text')
            .map((p) => p.text ?? '')
            .join('');
          const toolCalls: OpenAI.ChatCompletionMessageToolCall[] = msg.content
            .filter((p) => p.type === 'tool_call' && p.toolCall)
            .map((p) => ({
              id: p.toolCall!.id,
              type: 'function' as const,
              function: {
                name: p.toolCall!.name,
                arguments: JSON.stringify(p.toolCall!.arguments),
              },
            }));

          const param: OpenAI.ChatCompletionAssistantMessageParam = {
            role: 'assistant',
            ...(text ? { content: text } : { content: null }),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          };
          params.push(param);
        } else {
          params.push({ role: 'assistant', content: contentToText(msg.content) });
        }
        break;
      }

      case 'tool': {
        // Tool results
        const parts = Array.isArray(msg.content) ? msg.content : [];
        for (const part of parts) {
          if (part.type === 'tool_result' && part.toolResult) {
            params.push({
              role: 'tool',
              tool_call_id: part.toolResult.toolCallId,
              content: part.toolResult.content,
            });
          }
        }
        break;
      }
    }
  }

  return params;
}

function toolsToOpenAITools(tools: ToolDefinition[]): OpenAI.ChatCompletionTool[] {
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

// ---------------------------------------------------------------------------
// Response conversion: OpenAI SDK → gzal
// ---------------------------------------------------------------------------

function extractToolCallsFromOAI(
  toolCalls?: OpenAI.ChatCompletionMessageToolCall[],
): ToolCall[] {
  if (!toolCalls) return [];
  return toolCalls.map((tc) => {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
    } catch {
      // malformed JSON
    }
    return { id: tc.id, name: tc.function.name, arguments: args };
  });
}

function mapUsage(usage?: OpenAI.CompletionUsage | null): TokenUsage {
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
  };
}

function mapFinishReason(reason: string | null | undefined): string {
  switch (reason) {
    case 'stop':
      return 'end_turn';
    case 'tool_calls':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'stop_sequence';
    default:
      return reason ?? 'unknown';
  }
}

// ---------------------------------------------------------------------------
// OpenAIProvider class
// ---------------------------------------------------------------------------

export class OpenAIProvider implements Provider {
  readonly name = 'openai';
  readonly providerType = 'openai' as const;
  readonly model: string;

  private readonly client: OpenAI;
  private readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    const apiKey = config.apiKey ?? process.env['OPENAI_API_KEY'];
    if (!apiKey) {
      throw new Error(
        'OpenAIProvider: no API key.\n' +
          'Set OPENAI_API_KEY environment variable or pass apiKey in config.',
      );
    }

    this.config = config;
    this.model = config.model;
    this.client = new OpenAI({
      apiKey,
      baseURL: config.baseUrl, // undefined = default OpenAI endpoint
    });
  }

  async complete(messages: Message[], options?: Partial<ProviderConfig>): Promise<CompletionResponse> {
    const merged = { ...this.config, ...options };
    const oaiMessages = messagesToOpenAIParams(messages);

    // Inject system prompt if not already in messages
    if (merged.systemPrompt && !messages.some((m) => m.role === 'system')) {
      oaiMessages.unshift({ role: 'system', content: merged.systemPrompt });
    }

    const tools = merged.tools ? toolsToOpenAITools(merged.tools) : undefined;

    const params: OpenAI.ChatCompletionCreateParamsNonStreaming = {
      model: merged.model ?? this.model,
      messages: oaiMessages,
      max_tokens: merged.maxTokens ?? 8192,
      ...(merged.temperature !== undefined ? { temperature: merged.temperature } : {}),
      ...(tools && tools.length > 0
        ? { tools, tool_choice: 'auto' as const }
        : {}),
    };

    const response = await this.client.chat.completions.create(params);
    const choice = response.choices[0];
    if (!choice) {
      throw new Error('OpenAIProvider: no choices returned from API');
    }

    return {
      content: choice.message.content ?? '',
      toolCalls: extractToolCallsFromOAI(choice.message.tool_calls),
      usage: mapUsage(response.usage),
      model: response.model,
      stopReason: mapFinishReason(choice.finish_reason),
    };
  }

  async *stream(
    messages: Message[],
    options?: Partial<ProviderConfig>,
  ): AsyncIterable<StreamChunk> {
    const merged = { ...this.config, ...options };
    const oaiMessages = messagesToOpenAIParams(messages);

    if (merged.systemPrompt && !messages.some((m) => m.role === 'system')) {
      oaiMessages.unshift({ role: 'system', content: merged.systemPrompt });
    }

    const tools = merged.tools ? toolsToOpenAITools(merged.tools) : undefined;

    const params: OpenAI.ChatCompletionCreateParamsStreaming = {
      model: merged.model ?? this.model,
      messages: oaiMessages,
      max_tokens: merged.maxTokens ?? 8192,
      stream: true,
      stream_options: { include_usage: true },
      ...(merged.temperature !== undefined ? { temperature: merged.temperature } : {}),
      ...(tools && tools.length > 0 ? { tools, tool_choice: 'auto' as const } : {}),
    };

    // Accumulate partial tool call arguments across chunks
    const partialToolCalls = new Map<
      number,
      { id: string; name: string; argumentsJson: string }
    >();

    yield { type: 'message_start', model: merged.model ?? this.model };

    const stream = await this.client.chat.completions.create(params);

    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      const delta = choice?.delta;

      if (!delta) {
        // Final chunk may contain usage
        if (chunk.usage) {
          yield {
            type: 'message_stop',
            model: chunk.model,
            usage: mapUsage(chunk.usage),
          };
        }
        continue;
      }

      // Text delta
      if (delta.content) {
        yield { type: 'text_delta', text: delta.content };
      }

      // Tool call deltas
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index;
          if (!partialToolCalls.has(idx)) {
            partialToolCalls.set(idx, {
              id: tc.id ?? '',
              name: tc.function?.name ?? '',
              argumentsJson: '',
            });
          }
          const partial = partialToolCalls.get(idx)!;
          if (tc.id) partial.id = tc.id;
          if (tc.function?.name) partial.name = tc.function.name;
          if (tc.function?.arguments) {
            partial.argumentsJson += tc.function.arguments;
          }

          yield {
            type: 'tool_call_delta',
            toolCall: { id: partial.id, name: partial.name, arguments: {} },
          };
        }
      }

      // Finish reason = tool_calls — emit complete tool calls
      if (choice?.finish_reason === 'tool_calls') {
        for (const [, partial] of partialToolCalls) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(partial.argumentsJson || '{}') as Record<string, unknown>;
          } catch {
            // malformed JSON
          }
          yield {
            type: 'tool_call_complete',
            toolCall: { id: partial.id, name: partial.name, arguments: parsedArgs },
          };
        }
        partialToolCalls.clear();
      }

      // Stop
      if (choice?.finish_reason && choice.finish_reason !== 'tool_calls') {
        if (chunk.usage) {
          yield {
            type: 'message_stop',
            model: chunk.model,
            usage: mapUsage(chunk.usage),
          };
        }
      }
    }
  }

  async healthCheck(): Promise<string | null> {
    try {
      const response = await this.client.chat.completions.create({
        model: this.model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      });
      return response.choices.length > 0 ? null : 'No choices returned';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
}

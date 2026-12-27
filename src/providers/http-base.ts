/**
 * gzal — HTTP-base provider (OpenAI-compatible REST API)
 * Covers: Ollama (local), OpenRouter (cloud aggregator), any OpenAI-compatible endpoint.
 * Uses node:http / node:https directly — zero extra SDK dependency.
 *
 * OpenRouter: https://openrouter.ai/api/v1 (reads OPENROUTER_API_KEY)
 * Ollama:     http://localhost:11434/v1    (no key required)
 *
 * Both expose the same /chat/completions endpoint as OpenAI.
 * We reuse the openai SDK but with a custom baseURL + apiKey so the wire format
 * is identical — this file just adds the factory + env detection.
 */

import OpenAI from 'openai';
import type {
  CompletionResponse,
  Message,
  Provider,
  ProviderConfig,
  StreamChunk,
} from '../types.js';
import { OpenAIProvider } from './openai.js';

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OLLAMA_BASE_URL = 'http://localhost:11434/v1';

// Popular OpenRouter model IDs (not exhaustive — pass any valid model string)
export const OPENROUTER_MODELS = {
  mistralSmall: 'mistralai/mistral-small-3.1',
  mistralLarge: 'mistralai/mistral-large-2411',
  geminiFlash: 'google/gemini-flash-1.5',
  geminiPro: 'google/gemini-pro-1.5',
  llama31_8b: 'meta-llama/llama-3.1-8b-instruct',
  llama31_70b: 'meta-llama/llama-3.1-70b-instruct',
  deepseekV3: 'deepseek/deepseek-chat',
  qwen480b: 'qwen/qwen-2.5-72b-instruct', // closest available
  gpt4o: 'openai/gpt-4o',
} as const;

// Local Ollama model names (user must have pulled them)
export const OLLAMA_MODELS = {
  llama31: 'llama3.1',
  mistral: 'mistral',
  phi3: 'phi3',
  qwen2: 'qwen2',
  codestral: 'codestral',
  deepseekCoder: 'deepseek-coder-v2',
} as const;

// ---------------------------------------------------------------------------
// HttpBaseProvider — wraps OpenAIProvider with custom baseURL
// ---------------------------------------------------------------------------

/**
 * Provider for any OpenAI-compatible HTTP endpoint.
 * OpenRouter and Ollama both speak this dialect.
 */
export class HttpBaseProvider implements Provider {
  readonly name: string;
  readonly model: string;
  readonly providerType: ProviderConfig['provider'];

  private readonly inner: OpenAIProvider;

  constructor(config: ProviderConfig) {
    this.name = config.provider; // 'openrouter' | 'ollama' | 'local'
    this.model = config.model;
    this.providerType = config.provider;

    // Resolve API key and base URL per provider type
    let apiKey = config.apiKey;
    let baseUrl = config.baseUrl;

    if (config.provider === 'openrouter') {
      apiKey ??= process.env['OPENROUTER_API_KEY'];
      baseUrl ??= OPENROUTER_BASE_URL;
      if (!apiKey) {
        throw new Error(
          'HttpBaseProvider (openrouter): no API key.\n' +
            'Set OPENROUTER_API_KEY environment variable or pass apiKey in config.',
        );
      }
    } else if (config.provider === 'ollama') {
      // Ollama does not require an API key; use a placeholder so the SDK doesn't error
      apiKey ??= 'ollama-no-key';
      baseUrl ??= OLLAMA_BASE_URL;
    } else {
      // 'local' — caller must supply both
      apiKey ??= process.env['LOCAL_AI_API_KEY'] ?? 'local-no-key';
      if (!baseUrl) {
        throw new Error(
          'HttpBaseProvider (local): baseUrl is required for local provider.',
        );
      }
    }

    // Delegate to OpenAIProvider which handles the full OpenAI-compatible protocol
    this.inner = new OpenAIProvider({ ...config, apiKey, baseUrl });
  }

  async complete(messages: Message[], options?: Partial<ProviderConfig>): Promise<CompletionResponse> {
    return this.inner.complete(messages, options);
  }

  async *stream(messages: Message[], options?: Partial<ProviderConfig>): AsyncIterable<StreamChunk> {
    yield* this.inner.stream(messages, options);
  }

  async healthCheck(): Promise<string | null> {
    // For Ollama, try listing models — it's more reliable than a completion ping
    if (this.providerType === 'ollama') {
      try {
        const baseUrl = this.inner['config']?.baseUrl ?? OLLAMA_BASE_URL;
        const url = baseUrl.replace('/v1', '') + '/api/tags';
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return `Ollama health check failed: HTTP ${res.status}`;
        return null;
      } catch (err) {
        return err instanceof Error
          ? `Ollama unreachable: ${err.message}`
          : `Ollama unreachable: ${String(err)}`;
      }
    }
    return this.inner.healthCheck();
  }
}

// ---------------------------------------------------------------------------
// Convenience: detect available keys and build default provider stack
// ---------------------------------------------------------------------------

export interface AvailableProviders {
  anthropic: boolean;
  openai: boolean;
  openrouter: boolean;
  ollama: boolean;
}

/** Probe which providers have keys set (or are reachable for Ollama). */
export async function detectAvailableProviders(): Promise<AvailableProviders> {
  const anthropic = Boolean(process.env['ANTHROPIC_API_KEY']);
  const openai = Boolean(process.env['OPENAI_API_KEY']);
  const openrouter = Boolean(process.env['OPENROUTER_API_KEY']);

  // Ollama: try a quick HTTP ping
  let ollama = false;
  try {
    const res = await fetch(`${OLLAMA_BASE_URL.replace('/v1', '')}/api/tags`, {
      signal: AbortSignal.timeout(500),
    });
    ollama = res.ok;
  } catch {
    // not running
  }

  return { anthropic, openai, openrouter, ollama };
}

/**
 * Build an ordered OpenAI-compatible client for OpenRouter.
 * Exported for direct use by the router when it needs the raw SDK client
 * (e.g. for listing available models via OpenRouter's /models endpoint).
 */
export function buildOpenRouterClient(): OpenAI {
  const apiKey = process.env['OPENROUTER_API_KEY'];
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY not set');
  }
  return new OpenAI({
    apiKey,
    baseURL: OPENROUTER_BASE_URL,
    defaultHeaders: {
      'HTTP-Referer': 'https://gzal.steadywrk.app',
      'X-Title': 'gzal AI',
    },
  });
}

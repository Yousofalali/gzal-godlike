/**
 * gzal — providers barrel
 *
 * Public API:
 *   createProvider(config)     → Provider
 *   createRouter(overrides?)   → ProviderRouter
 *   ProviderRouter             (class — for subclassing)
 *   AnthropicProvider          (class — direct use)
 *   OpenAIProvider             (class — direct use)
 *   HttpBaseProvider           (class — Ollama / OpenRouter / local)
 *   ANTHROPIC_MODELS           (model alias map)
 *   OPENROUTER_MODELS          (model alias map)
 *   OLLAMA_MODELS              (model alias map)
 *   detectAvailableProviders() → AvailableProviders
 *   buildOpenRouterClient()    → OpenAI (raw SDK client)
 */

// ---------------------------------------------------------------------------
// Re-export all public types from the shared contract
// (providers/index.ts is the canonical import for calling code)
// ---------------------------------------------------------------------------
export type {
  CompletionResponse,
  ContentPart,
  LoopOutput,
  Message,
  MessageRole,
  Provider,
  ProviderConfig,
  RouteDecision,
  RouterConfig,
  StreamChunk,
  StreamChunkType,
  TaskTier,
  TokenUsage,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from '../types.js';

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------
export { AnthropicProvider, ANTHROPIC_MODELS } from './anthropic.js';
export type { AnthropicModelAlias, AnthropicModelId } from './anthropic.js';

export { OpenAIProvider } from './openai.js';

export {
  HttpBaseProvider,
  OLLAMA_BASE_URL,
  OLLAMA_MODELS,
  OPENROUTER_BASE_URL,
  OPENROUTER_MODELS,
  buildOpenRouterClient,
  detectAvailableProviders,
} from './http-base.js';
export type { AvailableProviders } from './http-base.js';

// ---------------------------------------------------------------------------
// Extra providers (free-tier + bleeding-edge fable fusion)
// ---------------------------------------------------------------------------
export {
  // base URLs
  GROQ_BASE_URL,
  CEREBRAS_BASE_URL,
  SAMBANOVA_BASE_URL,
  MISTRAL_BASE_URL,
  XAI_BASE_URL,
  // model maps
  GROQ_MODELS,
  CEREBRAS_MODELS,
  SAMBANOVA_MODELS,
  MISTRAL_MODELS,
  XAI_MODELS,
  FABLE_MODELS,
  EXTRA_MODELS,
  // provider factories
  createGroqProvider,
  createCerebrasProvider,
  createSambanovaProvider,
  createMistralProvider,
  createXaiProvider,
  createFableProvider,
  // ProviderConfig factories (for router tiers)
  groqConfig,
  cerebrasConfig,
  sambanovaConfig,
  mistralConfig,
  xaiConfig,
  fableConfig,
  // router chain injection
  injectExtraChains,
} from './extra.js';
export type {
  GroqModelAlias,
  GroqModelId,
  CerebrasModelAlias,
  CerebrasModelId,
  SambanovaModelAlias,
  SambanovaModelId,
  MistralModelAlias,
  MistralModelId,
  XaiModelAlias,
  XaiModelId,
  FableModelAlias,
  FableModelId,
} from './extra.js';

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export { ProviderRouter, createRouter } from './router.js';

// ---------------------------------------------------------------------------
// createProvider — the canonical factory function
// ---------------------------------------------------------------------------

import type { Provider, ProviderConfig } from '../types.js';
import { AnthropicProvider } from './anthropic.js';
import { HttpBaseProvider } from './http-base.js';
import { OpenAIProvider } from './openai.js';

/**
 * Instantiate a Provider from a ProviderConfig.
 *
 * @example
 * const p = createProvider({ provider: 'anthropic', model: 'claude-sonnet-4-6' });
 * const resp = await p.complete([{ role: 'user', content: 'Hello' }]);
 *
 * @example
 * const p = createProvider({ provider: 'openrouter', model: 'deepseek/deepseek-chat' });
 *
 * @example
 * const p = createProvider({ provider: 'ollama', model: 'llama3.1' });
 *
 * @throws If the required API key is not set in the environment and not provided in config.
 */
export function createProvider(config: ProviderConfig): Provider {
  switch (config.provider) {
    case 'anthropic':
      return new AnthropicProvider(config);

    case 'openai':
      return new OpenAIProvider(config);

    case 'openrouter':
    case 'ollama':
    case 'local':
      return new HttpBaseProvider(config);

    default: {
      const _exhaustive: never = config.provider;
      throw new Error(
        `createProvider: unknown provider "${String(_exhaustive)}".\n` +
          'Valid providers: anthropic | openai | openrouter | ollama | local',
      );
    }
  }
}

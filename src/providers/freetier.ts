/**
 * gzal — Free-tier multi-provider module
 *
 * Self-contained factory layer for OpenAI-compatible free-tier inference
 * providers. Each provider speaks the standard /chat/completions dialect, so
 * we build on the existing {@link HttpBaseProvider} wrapper — streaming and
 * normalized tool-use come for free without re-implementing the protocol.
 *
 * Covered providers:
 *   Groq       — GroqCloud, ultra-fast Llama inference, generous free tier
 *   Cerebras   — wafer-scale silicon, ~2200 tok/s, 1M tok/day free
 *   SambaNova  — enterprise throughput, large free daily allowance
 *   Mistral    — European frontier models, free + paid tiers
 *
 * Keys are read from the environment — NEVER hardcoded:
 *   GROQ_API_KEY
 *   CEREBRAS_API_KEY
 *   SAMBANOVA_API_KEY
 *   MISTRAL_API_KEY
 *
 * Usage (direct):
 *   import { createGroqProvider } from './freetier.js';
 *   const p = createGroqProvider();                       // default model
 *   const p = createGroqProvider('llama-3.1-8b-instant'); // explicit model
 *   const resp = await p.complete([{ role: 'user', content: 'Hello' }]);
 *
 * Usage (router/config wiring):
 *   import { freeTierConfig } from './freetier.js';
 *   tiers.implement.push(freeTierConfig('groq', 'llama33_70b', { maxTokens: 8192 }));
 */

import type {
  CompletionResponse,
  Message,
  Provider,
  ProviderConfig,
  StreamChunk,
} from '../types.js';
import { HttpBaseProvider } from './http-base.js';

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/** Free-tier provider identifiers handled by this module. */
export type FreeTierProviderId = 'groq' | 'cerebras' | 'sambanova' | 'mistral';

/** Static description of a single free-tier provider endpoint. */
export interface FreeTierProviderSpec {
  /** Stable identifier used for logging / routing decisions. */
  id: FreeTierProviderId;
  /** Human-readable label. */
  label: string;
  /** OpenAI-compatible base URL (includes the version path). */
  baseUrl: string;
  /** Environment variable that holds the API key. */
  envKey: string;
  /** Model used when the caller does not specify one. */
  defaultModel: string;
  /** Alias → concrete model id map. Aliases are convenience handles. */
  models: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Base URLs
// ---------------------------------------------------------------------------

export const FREETIER_BASE_URLS: Record<FreeTierProviderId, string> = {
  groq: 'https://api.groq.com/openai/v1',
  cerebras: 'https://api.cerebras.ai/v1',
  sambanova: 'https://api.sambanova.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
} as const;

// ---------------------------------------------------------------------------
// Model alias maps (alias → concrete model id)
// ---------------------------------------------------------------------------

export const FREETIER_MODELS = {
  groq: {
    /** Llama 3.3 70B — primary workhorse, fast and capable. */
    llama33_70b: 'llama-3.3-70b-versatile',
    /** Llama 3.1 8B — guard / routing tasks, very low latency. */
    llama31_8b: 'llama-3.1-8b-instant',
  },
  cerebras: {
    /** Llama 3.3 70B — fastest 70B inference available. */
    llama33_70b: 'llama-3.3-70b',
    /** Llama 3.1 8B — sub-millisecond TTFT. */
    llama31_8b: 'llama3.1-8b',
  },
  sambanova: {
    /** Llama 3.3 70B Instruct — large free daily allowance. */
    llama33_70b: 'Meta-Llama-3.3-70B-Instruct',
  },
  mistral: {
    /** Mistral Large — production-grade flagship. */
    large: 'mistral-large-latest',
    /** Mistral Small — SOTA small model, free tier. */
    small: 'mistral-small-latest',
  },
} as const;

// ---------------------------------------------------------------------------
// Provider registry — single source of truth
// ---------------------------------------------------------------------------

export const FREETIER_PROVIDERS: Record<FreeTierProviderId, FreeTierProviderSpec> = {
  groq: {
    id: 'groq',
    label: 'Groq',
    baseUrl: FREETIER_BASE_URLS.groq,
    envKey: 'GROQ_API_KEY',
    defaultModel: FREETIER_MODELS.groq.llama33_70b,
    models: { ...FREETIER_MODELS.groq },
  },
  cerebras: {
    id: 'cerebras',
    label: 'Cerebras',
    baseUrl: FREETIER_BASE_URLS.cerebras,
    envKey: 'CEREBRAS_API_KEY',
    defaultModel: FREETIER_MODELS.cerebras.llama33_70b,
    models: { ...FREETIER_MODELS.cerebras },
  },
  sambanova: {
    id: 'sambanova',
    label: 'SambaNova',
    baseUrl: FREETIER_BASE_URLS.sambanova,
    envKey: 'SAMBANOVA_API_KEY',
    defaultModel: FREETIER_MODELS.sambanova.llama33_70b,
    models: { ...FREETIER_MODELS.sambanova },
  },
  mistral: {
    id: 'mistral',
    label: 'Mistral',
    baseUrl: FREETIER_BASE_URLS.mistral,
    envKey: 'MISTRAL_API_KEY',
    defaultModel: FREETIER_MODELS.mistral.large,
    models: { ...FREETIER_MODELS.mistral },
  },
};

// ---------------------------------------------------------------------------
// FreeTierProvider — thin wrapper over HttpBaseProvider for nice naming
// ---------------------------------------------------------------------------

/**
 * Provider wrapper that delegates the full OpenAI-compatible protocol to
 * {@link HttpBaseProvider} (which itself wraps OpenAIProvider). The only thing
 * this adds is a provider-specific `name` for logging / routing introspection,
 * since HttpBaseProvider reports its generic provider type ('local').
 */
export class FreeTierProvider implements Provider {
  readonly name: string;
  readonly model: string;
  readonly providerType: ProviderConfig['provider'];

  private readonly inner: HttpBaseProvider;

  constructor(spec: FreeTierProviderSpec, config: ProviderConfig) {
    this.name = spec.id;
    this.model = config.model;
    this.providerType = config.provider;
    this.inner = new HttpBaseProvider(config);
  }

  async complete(
    messages: Message[],
    options?: Partial<ProviderConfig>,
  ): Promise<CompletionResponse> {
    return this.inner.complete(messages, options);
  }

  stream(
    messages: Message[],
    options?: Partial<ProviderConfig>,
  ): AsyncIterable<StreamChunk> {
    return this.inner.stream(messages, options);
  }

  async healthCheck(): Promise<string | null> {
    return this.inner.healthCheck();
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Resolve an alias or raw model id against a provider's model map. */
function resolveModel(spec: FreeTierProviderSpec, modelOrAlias?: string): string {
  if (!modelOrAlias) return spec.defaultModel;
  // If it matches a known alias, expand it; otherwise treat it as a literal id.
  return spec.models[modelOrAlias] ?? modelOrAlias;
}

/**
 * Build a {@link FreeTierProvider} on top of HttpBaseProvider.
 * Resolves the API key from `overrides.apiKey` or the provider's env var and
 * throws a clear, actionable error when no key is available.
 */
function buildFreeTierProvider(
  spec: FreeTierProviderSpec,
  model: string,
  overrides?: Partial<ProviderConfig>,
): Provider {
  const apiKey = overrides?.apiKey ?? process.env[spec.envKey];
  if (!apiKey) {
    throw new Error(
      `gzal free-tier provider "${spec.id}" (${spec.label}): API key not found.\n` +
        `Set the ${spec.envKey} environment variable or pass apiKey in overrides.`,
    );
  }

  const config: ProviderConfig = {
    // 'local' routes through HttpBaseProvider with an explicit baseUrl + key,
    // which delegates to the OpenAI-compatible protocol implementation.
    provider: 'local',
    model,
    apiKey,
    baseUrl: spec.baseUrl,
    maxTokens: overrides?.maxTokens ?? 8192,
    ...(overrides?.temperature !== undefined ? { temperature: overrides.temperature } : {}),
    ...(overrides?.systemPrompt !== undefined ? { systemPrompt: overrides.systemPrompt } : {}),
    ...(overrides?.tools !== undefined ? { tools: overrides.tools } : {}),
  };

  return new FreeTierProvider(spec, config);
}

// ---------------------------------------------------------------------------
// Public factories
// ---------------------------------------------------------------------------

/**
 * Create a Groq provider.
 * @param model - Alias from FREETIER_MODELS.groq (e.g. 'llama33_70b') or a raw
 *                model id. Defaults to llama-3.3-70b-versatile.
 * @param overrides - Optional ProviderConfig overrides (maxTokens, temperature, apiKey…).
 */
export function createGroqProvider(
  model?: string,
  overrides?: Partial<ProviderConfig>,
): Provider {
  const spec = FREETIER_PROVIDERS.groq;
  return buildFreeTierProvider(spec, resolveModel(spec, model), overrides);
}

/**
 * Create a Cerebras provider.
 * @param model - Alias from FREETIER_MODELS.cerebras or a raw model id. Defaults to llama-3.3-70b.
 */
export function createCerebrasProvider(
  model?: string,
  overrides?: Partial<ProviderConfig>,
): Provider {
  const spec = FREETIER_PROVIDERS.cerebras;
  return buildFreeTierProvider(spec, resolveModel(spec, model), overrides);
}

/**
 * Create a SambaNova provider.
 * @param model - Alias from FREETIER_MODELS.sambanova or a raw model id.
 *                Defaults to Meta-Llama-3.3-70B-Instruct.
 */
export function createSambaNovaProvider(
  model?: string,
  overrides?: Partial<ProviderConfig>,
): Provider {
  const spec = FREETIER_PROVIDERS.sambanova;
  return buildFreeTierProvider(spec, resolveModel(spec, model), overrides);
}

/**
 * Create a Mistral provider.
 * @param model - Alias from FREETIER_MODELS.mistral (e.g. 'large' | 'small') or
 *                a raw model id. Defaults to mistral-large-latest.
 */
export function createMistralProvider(
  model?: string,
  overrides?: Partial<ProviderConfig>,
): Provider {
  const spec = FREETIER_PROVIDERS.mistral;
  return buildFreeTierProvider(spec, resolveModel(spec, model), overrides);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * Inspect the environment and report which free-tier providers have an API key
 * configured. Does NOT make any network calls.
 */
export function detectFreeTierProviders(): Record<FreeTierProviderId, boolean> {
  const result = {} as Record<FreeTierProviderId, boolean>;
  for (const id of Object.keys(FREETIER_PROVIDERS) as FreeTierProviderId[]) {
    result[id] = Boolean(process.env[FREETIER_PROVIDERS[id].envKey]);
  }
  return result;
}

/** Return the list of free-tier provider ids that currently have a key set. */
export function availableFreeTierProviders(): FreeTierProviderId[] {
  const detected = detectFreeTierProviders();
  return (Object.keys(detected) as FreeTierProviderId[]).filter((id) => detected[id]);
}

// ---------------------------------------------------------------------------
// Router / config wiring helper
// ---------------------------------------------------------------------------

/**
 * Build a {@link ProviderConfig} for a free-tier provider, suitable for use
 * inside RouterConfig tier chains or config DEFAULTS.
 *
 * The API key is resolved eagerly from the provider's env var (left undefined
 * when unset) so the router can lazily skip the slot via its fallback path
 * without throwing. Routes through HttpBaseProvider via `provider: 'local'`.
 *
 * @param id - Free-tier provider id.
 * @param model - Alias or raw model id. Defaults to the provider's default model.
 * @param overrides - Extra ProviderConfig fields (maxTokens, temperature, etc.).
 */
export function freeTierConfig(
  id: FreeTierProviderId,
  model?: string,
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  const spec = FREETIER_PROVIDERS[id];
  return {
    provider: 'local',
    model: resolveModel(spec, model),
    baseUrl: spec.baseUrl,
    apiKey: process.env[spec.envKey],
    maxTokens: 8192,
    ...overrides,
  };
}

/**
 * gzal — Extra providers (fable fusion / free-tier / bleeding-edge)
 *
 * All providers here speak OpenAI-compatible REST (/chat/completions).
 * They delegate to OpenAIProvider with a custom baseUrl + env-sourced key.
 *
 * Covered:
 *   Groq         — Llama 3.3 70B, 32k ctx, 580 tok/s, free tier
 *   Cerebras     — Llama 3.3 70B, 1M tok/day free, fastest on earth (~2200 tok/s)
 *   SambaNova    — Llama 3.3 70B, 20M tok/day free, best free throughput
 *   Mistral      — Mistral Small 3.1, Codestral, Devstral; free + paid tiers
 *   xAI Grok     — Grok-3, Grok-3-mini; free $25/mo developer credit
 *   Claude fable — claude-fable-5 (implement tier), claude-opus-4-8 (architecture tier)
 *                  accessed via Anthropic — listed here so callers can reference model IDs
 *                  without importing anthropic.ts directly
 *
 * Keys read from env — NEVER hardcoded:
 *   GROQ_API_KEY
 *   CEREBRAS_API_KEY
 *   SAMBANOVA_API_KEY
 *   MISTRAL_API_KEY
 *   XAI_API_KEY
 *   ANTHROPIC_API_KEY   (reused for claude-fable-5 / claude-opus-4-8)
 *
 * Usage:
 *   import { createGroqProvider, GROQ_MODELS } from './extra.js';
 *   const p = createGroqProvider('llama33_70b');
 *   const resp = await p.complete([{ role: 'user', content: 'Hello' }]);
 *
 * Router wiring: call injectExtraChains(router) after constructing a ProviderRouter
 * to prepend free-tier options onto architecture / implement / research tiers.
 */

import type { Provider, ProviderConfig, RouterConfig } from '../types.js';
import { OpenAIProvider } from './openai.js';
import { AnthropicProvider, ANTHROPIC_MODELS } from './anthropic.js';

// ---------------------------------------------------------------------------
// Base URLs
// ---------------------------------------------------------------------------

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
export const CEREBRAS_BASE_URL = 'https://api.cerebras.ai/v1';
export const SAMBANOVA_BASE_URL = 'https://api.sambanova.ai/v1';
export const MISTRAL_BASE_URL = 'https://api.mistral.ai/v1';
export const XAI_BASE_URL = 'https://api.x.ai/v1';

// ---------------------------------------------------------------------------
// Model maps
// ---------------------------------------------------------------------------

/** Groq — ultra-fast Llama inference via GroqCloud */
export const GROQ_MODELS = {
  /** Llama 3.3 70B — primary workhorse, 32k ctx, 580 tok/s */
  llama33_70b: 'llama-3.3-70b-versatile',
  /** Llama 3.1 8B — guard / routing tasks, 128k ctx */
  llama31_8b: 'llama-3.1-8b-instant',
  /** Llama 3 70B — legacy, broader prompt format support */
  llama3_70b: 'llama3-70b-8192',
  /** Mixtral 8x7B — MoE, good at code + reasoning */
  mixtral_8x7b: 'mixtral-8x7b-32768',
  /** Gemma 2 9B — lightweight, good at instruction-following */
  gemma2_9b: 'gemma2-9b-it',
} as const;

export type GroqModelAlias = keyof typeof GROQ_MODELS;
export type GroqModelId = (typeof GROQ_MODELS)[GroqModelAlias];

/** Cerebras — wafer-scale silicon, fastest inference on the planet */
export const CEREBRAS_MODELS = {
  /** Llama 3.3 70B — 1M tok/day free, ~2200 tok/s */
  llama33_70b: 'llama3.3-70b',
  /** Llama 3.1 8B — sub-millisecond TTFT */
  llama31_8b: 'llama3.1-8b',
  /** Llama 4 Scout — 17B active (109B MoE), 128k ctx */
  llama4_scout: 'llama-4-scout-17b-16e-instruct',
} as const;

export type CerebrasModelAlias = keyof typeof CEREBRAS_MODELS;
export type CerebrasModelId = (typeof CEREBRAS_MODELS)[CerebrasModelAlias];

/** SambaNova — 20M tok/day free tier, enterprise-grade throughput */
export const SAMBANOVA_MODELS = {
  /** Llama 3.3 70B — 20M tok/day free */
  llama33_70b: 'Meta-Llama-3.3-70B-Instruct',
  /** Llama 3.1 405B — free tier at 1M tok/day, massive reasoning */
  llama31_405b: 'Meta-Llama-3.1-405B-Instruct',
  /** Llama 4 Maverick — 17B active (400B MoE), vision-capable */
  llama4_maverick: 'Llama-4-Maverick-17B-128E-Instruct',
  /** DeepSeek R1 — reasoning/CoT specialist, free */
  deepseekR1: 'DeepSeek-R1',
} as const;

export type SambanovaModelAlias = keyof typeof SAMBANOVA_MODELS;
export type SambanovaModelId = (typeof SAMBANOVA_MODELS)[SambanovaModelAlias];

/** Mistral — European frontier models, generous free tier */
export const MISTRAL_MODELS = {
  /** Mistral Small 3.1 — 24B, SOTA small model, free tier */
  small: 'mistral-small-latest',
  /** Mistral Large 2411 — production-grade, paid */
  large: 'mistral-large-latest',
  /** Codestral — 22B code-specialist, free via codestral.mistral.ai */
  codestral: 'codestral-latest',
  /** Devstral — agent-tuned, 24B, Apache 2.0, free */
  devstral: 'devstral-latest',
  /** Magistral Medium — thinking model, CoT */
  magistral: 'magistral-medium-latest',
} as const;

export type MistralModelAlias = keyof typeof MISTRAL_MODELS;
export type MistralModelId = (typeof MISTRAL_MODELS)[MistralModelAlias];

/** xAI Grok — $25/mo developer credit, via api.x.ai */
export const XAI_MODELS = {
  /** Grok 3 — flagship, 1M ctx, deep reasoning */
  grok3: 'grok-3',
  /** Grok 3 Mini — fast/cheap CoT, best bang-per-credit */
  grok3Mini: 'grok-3-mini',
  /** Grok 3 Mini Fast — lower-latency variant */
  grok3MiniFast: 'grok-3-mini-fast',
} as const;

export type XaiModelAlias = keyof typeof XAI_MODELS;
export type XaiModelId = (typeof XAI_MODELS)[XaiModelAlias];

/**
 * Claude fable models — Anthropic native.
 * Listed here as a single source-of-truth for callers who import from extra.ts.
 * These feed directly into AnthropicProvider, not OpenAIProvider.
 */
export const FABLE_MODELS = {
  /** claude-fable-5 — implement / research tier primary */
  fable5: 'claude-fable-5',
  /** claude-opus-4-8 — architecture tier, max reasoning */
  opus: ANTHROPIC_MODELS.opus,
  /** claude-sonnet-4-6 — implement tier fallback */
  sonnet: ANTHROPIC_MODELS.sonnet,
  /** claude-haiku-4-5 — guard tier, sub-50ms routing */
  haiku: ANTHROPIC_MODELS.haiku,
} as const;

export type FableModelAlias = keyof typeof FABLE_MODELS;
export type FableModelId = (typeof FABLE_MODELS)[FableModelAlias];

// ---------------------------------------------------------------------------
// Internal: build an OpenAI-compatible provider from env key + base URL
// ---------------------------------------------------------------------------

function buildOpenAICompatible(
  name: string,
  model: string,
  baseUrl: string,
  envKeyName: string,
  overrides?: Partial<ProviderConfig>,
): Provider {
  const apiKey = overrides?.apiKey ?? process.env[envKeyName];
  if (!apiKey) {
    throw new Error(
      `gzal extra provider "${name}": API key not found.\n` +
        `Set the ${envKeyName} environment variable or pass apiKey in config.`,
    );
  }
  return new OpenAIProvider({
    provider: 'openai',
    model,
    apiKey,
    baseUrl,
    maxTokens: overrides?.maxTokens ?? 8192,
    temperature: overrides?.temperature,
    systemPrompt: overrides?.systemPrompt,
    tools: overrides?.tools,
  });
}

// ---------------------------------------------------------------------------
// Public factories
// ---------------------------------------------------------------------------

/**
 * Create a Groq provider.
 * @param alias - Model alias from GROQ_MODELS. Default: 'llama33_70b'.
 * @param overrides - Optional ProviderConfig overrides (maxTokens, temperature, etc.)
 */
export function createGroqProvider(
  alias: GroqModelAlias = 'llama33_70b',
  overrides?: Partial<ProviderConfig>,
): Provider {
  return buildOpenAICompatible(
    'groq',
    GROQ_MODELS[alias],
    GROQ_BASE_URL,
    'GROQ_API_KEY',
    overrides,
  );
}

/**
 * Create a Cerebras provider.
 * @param alias - Model alias from CEREBRAS_MODELS. Default: 'llama33_70b'.
 */
export function createCerebrasProvider(
  alias: CerebrasModelAlias = 'llama33_70b',
  overrides?: Partial<ProviderConfig>,
): Provider {
  return buildOpenAICompatible(
    'cerebras',
    CEREBRAS_MODELS[alias],
    CEREBRAS_BASE_URL,
    'CEREBRAS_API_KEY',
    overrides,
  );
}

/**
 * Create a SambaNova provider.
 * @param alias - Model alias from SAMBANOVA_MODELS. Default: 'llama33_70b'.
 */
export function createSambanovaProvider(
  alias: SambanovaModelAlias = 'llama33_70b',
  overrides?: Partial<ProviderConfig>,
): Provider {
  return buildOpenAICompatible(
    'sambanova',
    SAMBANOVA_MODELS[alias],
    SAMBANOVA_BASE_URL,
    'SAMBANOVA_API_KEY',
    overrides,
  );
}

/**
 * Create a Mistral provider.
 * @param alias - Model alias from MISTRAL_MODELS. Default: 'small'.
 */
export function createMistralProvider(
  alias: MistralModelAlias = 'small',
  overrides?: Partial<ProviderConfig>,
): Provider {
  return buildOpenAICompatible(
    'mistral',
    MISTRAL_MODELS[alias],
    MISTRAL_BASE_URL,
    'MISTRAL_API_KEY',
    overrides,
  );
}

/**
 * Create an xAI Grok provider.
 * @param alias - Model alias from XAI_MODELS. Default: 'grok3Mini'.
 */
export function createXaiProvider(
  alias: XaiModelAlias = 'grok3Mini',
  overrides?: Partial<ProviderConfig>,
): Provider {
  return buildOpenAICompatible(
    'xai',
    XAI_MODELS[alias],
    XAI_BASE_URL,
    'XAI_API_KEY',
    overrides,
  );
}

/**
 * Create a Claude fable/Anthropic provider.
 * @param alias - Model alias from FABLE_MODELS. Default: 'sonnet'.
 */
export function createFableProvider(
  alias: FableModelAlias = 'sonnet',
  overrides?: Partial<ProviderConfig>,
): Provider {
  const model = FABLE_MODELS[alias];
  const apiKey = overrides?.apiKey ?? process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) {
    throw new Error(
      'gzal fable provider: API key not found.\n' +
        'Set the ANTHROPIC_API_KEY environment variable or pass apiKey in config.',
    );
  }
  return new AnthropicProvider({
    provider: 'anthropic',
    model,
    apiKey,
    maxTokens: overrides?.maxTokens ?? 8192,
    temperature: overrides?.temperature,
    systemPrompt: overrides?.systemPrompt,
    tools: overrides?.tools,
  });
}

// ---------------------------------------------------------------------------
// ProviderConfig factories (for use in RouterConfig.tiers arrays)
// These return config objects, not instantiated providers.
// The router instantiates lazily via its cache.
// ---------------------------------------------------------------------------

/** Build a ProviderConfig for Groq. Keys resolved at instantiation time. */
export function groqConfig(
  alias: GroqModelAlias = 'llama33_70b',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  return {
    provider: 'openai',
    model: GROQ_MODELS[alias],
    baseUrl: GROQ_BASE_URL,
    maxTokens: 8192,
    ...overrides,
  };
}

/** Build a ProviderConfig for Cerebras. */
export function cerebrasConfig(
  alias: CerebrasModelAlias = 'llama33_70b',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  return {
    provider: 'openai',
    model: CEREBRAS_MODELS[alias],
    baseUrl: CEREBRAS_BASE_URL,
    maxTokens: 8192,
    ...overrides,
  };
}

/** Build a ProviderConfig for SambaNova. */
export function sambanovaConfig(
  alias: SambanovaModelAlias = 'llama33_70b',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  return {
    provider: 'openai',
    model: SAMBANOVA_MODELS[alias],
    baseUrl: SAMBANOVA_BASE_URL,
    maxTokens: 8192,
    ...overrides,
  };
}

/** Build a ProviderConfig for Mistral. */
export function mistralConfig(
  alias: MistralModelAlias = 'small',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  return {
    provider: 'openai',
    model: MISTRAL_MODELS[alias],
    baseUrl: MISTRAL_BASE_URL,
    maxTokens: 8192,
    ...overrides,
  };
}

/** Build a ProviderConfig for xAI Grok. */
export function xaiConfig(
  alias: XaiModelAlias = 'grok3Mini',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  return {
    provider: 'openai',
    model: XAI_MODELS[alias],
    baseUrl: XAI_BASE_URL,
    maxTokens: 8192,
    ...overrides,
  };
}

/** Build a ProviderConfig for a Claude fable/Anthropic model. */
export function fableConfig(
  alias: FableModelAlias = 'sonnet',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model'>>,
): ProviderConfig {
  return {
    provider: 'anthropic',
    model: FABLE_MODELS[alias],
    maxTokens: 8192,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// injectExtraChains — wire free-tier providers into a ProviderRouter's tiers
// ---------------------------------------------------------------------------

/**
 * Return an updated RouterConfig that injects free-tier providers into the
 * standard tier chains. Pass the result to `new ProviderRouter(cfg)` or
 * `createRouter(cfg)`.
 *
 * Strategy:
 *   architecture → [claude-opus-4-8, claude-fable-5, grok-3, cerebras-llama33, groq-llama33, ...]
 *   implement    → [claude-fable-5, groq-llama33, cerebras-llama33, sambanova-llama33, mistral-small, ...]
 *   guard        → [claude-haiku-4-5, groq-llama31_8b, cerebras-llama31_8b, ...]
 *   research     → [claude-sonnet-4-6, grok-3-mini, sambanova-llama31_405b, mistral-small, ...]
 *
 * Keys are injected lazily at instantiation — missing keys cause that slot to
 * be skipped by the router's getOrCreate error path.
 */
export function injectExtraChains(base: RouterConfig = { tiers: {} }): RouterConfig {
  const existingTiers = base.tiers ?? {};

  return {
    ...base,
    tiers: {
      architecture: [
        fableConfig('opus', { maxTokens: 8192 }),
        fableConfig('fable5', { maxTokens: 8192 }),
        xaiConfig('grok3', { maxTokens: 8192 }),
        cerebrasConfig('llama33_70b', { maxTokens: 8192 }),
        groqConfig('llama33_70b', { maxTokens: 8192 }),
        sambanovaConfig('llama31_405b', { maxTokens: 4096 }),
        ...(existingTiers.architecture ?? []),
      ],
      implement: [
        fableConfig('fable5', { maxTokens: 8192 }),
        fableConfig('sonnet', { maxTokens: 8192 }),
        groqConfig('llama33_70b', { maxTokens: 8192 }),
        cerebrasConfig('llama33_70b', { maxTokens: 8192 }),
        sambanovaConfig('llama33_70b', { maxTokens: 8192 }),
        mistralConfig('small', { maxTokens: 8192 }),
        xaiConfig('grok3Mini', { maxTokens: 8192 }),
        ...(existingTiers.implement ?? []),
      ],
      guard: [
        fableConfig('haiku', { maxTokens: 2048 }),
        groqConfig('llama31_8b', { maxTokens: 2048 }),
        cerebrasConfig('llama31_8b', { maxTokens: 2048 }),
        mistralConfig('small', { maxTokens: 2048 }),
        xaiConfig('grok3MiniFast', { maxTokens: 2048 }),
        ...(existingTiers.guard ?? []),
      ],
      research: [
        fableConfig('sonnet', { maxTokens: 8192 }),
        xaiConfig('grok3Mini', { maxTokens: 8192 }),
        sambanovaConfig('llama31_405b', { maxTokens: 4096 }),
        mistralConfig('small', { maxTokens: 8192 }),
        groqConfig('llama33_70b', { maxTokens: 8192 }),
        ...(existingTiers.research ?? []),
      ],
      auto: [
        fableConfig('sonnet', { maxTokens: 8192 }),
        groqConfig('llama33_70b', { maxTokens: 8192 }),
        ...(existingTiers.auto ?? []),
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Re-export model maps + factories as a unified namespace for convenience
// ---------------------------------------------------------------------------

export const EXTRA_MODELS = {
  groq: GROQ_MODELS,
  cerebras: CEREBRAS_MODELS,
  sambanova: SAMBANOVA_MODELS,
  mistral: MISTRAL_MODELS,
  xai: XAI_MODELS,
  fable: FABLE_MODELS,
} as const;

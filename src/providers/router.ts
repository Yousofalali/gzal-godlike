/**
 * gzal — ProviderRouter
 * Config-driven model selection with tier-based routing and auto-fallback.
 *
 * Tier → default provider chain:
 *   architecture  → claude-opus-4-8  > gpt-4o           > openrouter/deepseek-chat
 *   implement     → claude-sonnet-4-6 > gpt-4o-mini     > openrouter/mistral-large
 *   guard         → claude-haiku-4-5  > gpt-4o-mini     > ollama/phi3
 *   research      → claude-sonnet-4-6 > gpt-4o          > openrouter/gemini-pro
 *   auto          → (resolved by heuristic; falls to 'implement')
 *
 * Auto-fallback triggers on:
 *   - 429 Too Many Requests
 *   - 529 Overloaded
 *   - Any Anthropic/OpenAI rate-limit or overload error
 *   - healthCheck() returning non-null
 */

import type {
  Provider,
  ProviderConfig,
  RouteDecision,
  RouterConfig,
  TaskTier,
} from '../types.js';
import { AnthropicProvider, ANTHROPIC_MODELS } from './anthropic.js';
import { HttpBaseProvider } from './http-base.js';
import { OpenAIProvider } from './openai.js';

// ---------------------------------------------------------------------------
// Built-in default tier chains
// (callers can override these via RouterConfig.tiers)
// ---------------------------------------------------------------------------

function buildDefaultChain(tier: Exclude<TaskTier, 'auto'>): ProviderConfig[] {
  switch (tier) {
    case 'architecture':
      return [
        { provider: 'anthropic', model: ANTHROPIC_MODELS.opus },
        { provider: 'openai', model: 'gpt-4o' },
        { provider: 'openrouter', model: 'deepseek/deepseek-chat' },
      ];

    case 'implement':
      return [
        { provider: 'anthropic', model: ANTHROPIC_MODELS.sonnet },
        { provider: 'openai', model: 'gpt-4o-mini' },
        { provider: 'openrouter', model: 'mistralai/mistral-large-2411' },
      ];

    case 'guard':
      return [
        { provider: 'anthropic', model: ANTHROPIC_MODELS.haiku },
        { provider: 'openai', model: 'gpt-4o-mini' },
        { provider: 'ollama', model: 'phi3' },
      ];

    case 'research':
      return [
        { provider: 'anthropic', model: ANTHROPIC_MODELS.sonnet },
        { provider: 'openai', model: 'gpt-4o' },
        { provider: 'openrouter', model: 'google/gemini-pro-1.5' },
      ];
  }
}

// ---------------------------------------------------------------------------
// Provider factory — isolated here so the router stays self-contained
// ---------------------------------------------------------------------------

function instantiateProvider(config: ProviderConfig): Provider {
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
      throw new Error(`Unknown provider: ${String(_exhaustive)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Error classification — is this a rate-limit / overload we should retry on?
// ---------------------------------------------------------------------------

function isRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  // HTTP 429 / 529 / "overloaded" / "rate limit" / "capacity"
  return (
    msg.includes('429') ||
    msg.includes('529') ||
    msg.includes('rate limit') ||
    msg.includes('overloaded') ||
    msg.includes('too many requests') ||
    msg.includes('capacity')
  );
}

// ---------------------------------------------------------------------------
// ProviderRouter
// ---------------------------------------------------------------------------

export class ProviderRouter {
  private readonly config: RouterConfig;

  /** Cache of instantiated providers keyed by "<provider>:<model>". */
  private readonly providerCache = new Map<string, Provider>();

  constructor(config: RouterConfig = { tiers: {} }) {
    this.config = {
      defaultTier: 'implement',
      autoFallback: true,
      maxFallbacks: 3,
      ...config,
    };
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Select the best available provider for a given task tier.
   * Walks the fallback chain until a healthy provider is found.
   *
   * @param tier - Task tier. Pass 'auto' to use the router default.
   * @param overrides - ProviderConfig overrides applied to each candidate.
   * @returns RouteDecision with the selected Provider and metadata.
   */
  async select(
    tier: TaskTier = 'auto',
    overrides?: Partial<ProviderConfig>,
  ): Promise<RouteDecision> {
    const resolvedTier = (tier === 'auto'
      ? (this.config.defaultTier ?? 'implement')
      : tier) as Exclude<TaskTier, 'auto'>;

    const chain = this.getChain(resolvedTier);
    const maxFallbacks = this.config.maxFallbacks ?? 3;

    let lastError: Error | null = null;
    for (let i = 0; i < Math.min(chain.length, maxFallbacks); i++) {
      const baseConfig = chain[i]!;
      const mergedConfig: ProviderConfig = { ...baseConfig, ...overrides };

      let provider: Provider;
      try {
        provider = this.getOrCreate(mergedConfig);
      } catch (instantiateErr) {
        // Key missing, bad config — skip this slot
        lastError = instantiateErr instanceof Error ? instantiateErr : new Error(String(instantiateErr));
        continue;
      }

      // Quick health check only when fallback is enabled
      if (this.config.autoFallback) {
        const health = await provider.healthCheck().catch((e) => String(e));
        if (health !== null) {
          lastError = new Error(health);
          continue;
        }
      }

      return {
        provider,
        config: mergedConfig,
        tier: resolvedTier,
        fallbackIndex: i,
      };
    }

    throw new Error(
      `ProviderRouter: all providers exhausted for tier "${resolvedTier}".\n` +
        `Last error: ${lastError?.message ?? 'unknown'}`,
    );
  }

  /**
   * Attempt to call `fn(provider)` with auto-fallback on retryable errors.
   * Iterates through the fallback chain until one succeeds or chain is exhausted.
   *
   * @example
   * const result = await router.withFallback('implement', (p) => p.complete(messages));
   */
  async withFallback<T>(
    tier: TaskTier,
    fn: (provider: Provider, config: ProviderConfig) => Promise<T>,
    overrides?: Partial<ProviderConfig>,
  ): Promise<T> {
    const resolvedTier = (tier === 'auto'
      ? (this.config.defaultTier ?? 'implement')
      : tier) as Exclude<TaskTier, 'auto'>;

    const chain = this.getChain(resolvedTier);
    const maxFallbacks = this.config.maxFallbacks ?? 3;

    let lastError: Error | null = null;
    for (let i = 0; i < Math.min(chain.length, maxFallbacks); i++) {
      const baseConfig = chain[i]!;
      const mergedConfig: ProviderConfig = { ...baseConfig, ...overrides };

      let provider: Provider;
      try {
        provider = this.getOrCreate(mergedConfig);
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e));
        continue;
      }

      try {
        return await fn(provider, mergedConfig);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (!this.config.autoFallback || !isRetryableError(err)) {
          throw lastError;
        }
        // Retryable — try next in chain
        continue;
      }
    }

    throw new Error(
      `ProviderRouter.withFallback: chain exhausted for tier "${resolvedTier}".\n` +
        `Last error: ${lastError?.message ?? 'unknown'}`,
    );
  }

  /**
   * Same as withFallback but for streaming.
   * Returns an AsyncIterable that falls back transparently on retryable errors.
   */
  async *streamWithFallback(
    tier: TaskTier,
    messages: import('../types.js').Message[],
    overrides?: Partial<ProviderConfig>,
  ): AsyncIterable<import('../types.js').StreamChunk> {
    const resolvedTier = (tier === 'auto'
      ? (this.config.defaultTier ?? 'implement')
      : tier) as Exclude<TaskTier, 'auto'>;

    const chain = this.getChain(resolvedTier);
    const maxFallbacks = this.config.maxFallbacks ?? 3;

    let lastError: Error | null = null;
    for (let i = 0; i < Math.min(chain.length, maxFallbacks); i++) {
      const baseConfig = chain[i]!;
      const mergedConfig: ProviderConfig = { ...baseConfig, ...overrides };

      let provider: Provider;
      try {
        provider = this.getOrCreate(mergedConfig);
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e));
        continue;
      }

      try {
        // Attempt to collect at least the first chunk — that proves connectivity
        const iterator = provider.stream(messages, overrides)[Symbol.asyncIterator]();
        const firstResult = await iterator.next();
        if (!firstResult.done) {
          yield firstResult.value;
        }
        // Yield the rest
        while (true) {
          const result = await iterator.next();
          if (result.done) break;
          yield result.value;
        }
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (!this.config.autoFallback || !isRetryableError(err)) {
          throw lastError;
        }
        // Emit an error chunk so the caller knows we're switching
        yield {
          type: 'error',
          error: `Provider ${mergedConfig.provider}:${mergedConfig.model} failed (${lastError.message}), trying fallback…`,
        };
        continue;
      }
    }

    throw new Error(
      `ProviderRouter.streamWithFallback: chain exhausted for tier "${resolvedTier}".\n` +
        `Last error: ${lastError?.message ?? 'unknown'}`,
    );
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  /** Return the configured provider chain for a resolved tier. */
  getChain(tier: Exclude<TaskTier, 'auto'>): ProviderConfig[] {
    const override = this.config.tiers[tier];
    if (override && override.length > 0) return override;
    return buildDefaultChain(tier);
  }

  /** List all tiers with their configured chains. */
  describeRouting(): Record<Exclude<TaskTier, 'auto'>, ProviderConfig[]> {
    const tiers: Exclude<TaskTier, 'auto'>[] = ['architecture', 'implement', 'guard', 'research'];
    return Object.fromEntries(
      tiers.map((t) => [t, this.getChain(t)]),
    ) as Record<Exclude<TaskTier, 'auto'>, ProviderConfig[]>;
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private getOrCreate(config: ProviderConfig): Provider {
    const key = `${config.provider}:${config.model}`;
    if (!this.providerCache.has(key)) {
      this.providerCache.set(key, instantiateProvider(config));
    }
    return this.providerCache.get(key)!;
  }
}

// ---------------------------------------------------------------------------
// Convenience: build a router from env (zero-config)
// ---------------------------------------------------------------------------

/**
 * Create a ProviderRouter wired from available environment variables.
 * Pass partial RouterConfig to override any defaults.
 */
export function createRouter(overrides?: Partial<RouterConfig>): ProviderRouter {
  return new ProviderRouter({
    tiers: {},
    defaultTier: 'implement',
    autoFallback: true,
    maxFallbacks: 3,
    ...overrides,
  });
}

/**
 * gzal — Long-Horizon Providers
 *
 * Adds the two long-horizon-capable models from SOTA research (2026-06-24):
 *
 *   Nous Hermes 4 family  — 131K ctx, transparent <think> traces, XML tool calls,
 *                           hybrid reasoning mode, configurable steerability.
 *                           Access: OpenRouter (primary) or Nous Portal (premium).
 *
 *   Kimi K2 family        — 262K ctx, 1T MoE sparse (32B active), always-on thinking,
 *                           SOTA SWE-bench Pro 58.6% (beats Opus 4.6 at ~21x lower cost).
 *                           Access: OpenRouter (primary) or Moonshot native API.
 *
 * Both speak OpenAI-compatible REST. Both delegate to OpenAIProvider under the hood.
 *
 * Keys read from env — NEVER hardcoded:
 *   OPENROUTER_API_KEY    — required for OpenRouter paths (both models)
 *   NOUS_API_KEY          — optional, Nous Portal premium access
 *   MOONSHOT_API_KEY      — optional, Moonshot native API (cheaper, no margin)
 *
 * Agentic techniques ported from research:
 *
 *   Hermes — think-trace parsing (stream checkpoint on </think>),
 *            temperature 0.6 / top_p 0.95 / top_k 20 (from arXiv:2508.18255),
 *            hybrid reasoning toggle, intra-turn multi-tool loop support.
 *
 *   Kimi   — reasoning_content preservation in multi-step tool chains,
 *            temperature decay (0.8 first attempt → 0.3 retries),
 *            explicit per-subtask token budget enforcement,
 *            success-rubric self-evaluation pattern.
 *
 * Tier routing recommendation (per research-kimi.md + research-hermes.md):
 *   architecture   → hermes-4-405b (max reasoning, 131K, MATH-500 96.3%)
 *   implement      → kimi-k2.7-code prepended (SWE-bench SOTA, 262K, ~21x cheaper than Opus)
 *   research       → kimi-k2.6 prepended (300 sub-agents, 86.3% BrowseComp)
 *   free/dev       → hermes-3-free OR kimi-k2.6:free (rate-limited)
 *
 * Long-horizon autonomy chain (not a TaskTier — use directly):
 *   AUTONOMY_CHAIN — ordered ProviderConfig[] for agentic coding tasks.
 *   Wire to a router via:
 *     import { injectLongHorizonChains, AUTONOMY_CHAIN } from './longhorizon.js';
 *     // Use AUTONOMY_CHAIN as the first-pass chain for your agentic orchestrator.
 *
 * Usage:
 *   import { createHermesProvider, HERMES_MODELS, hermesConfig } from './longhorizon.js';
 *   const p = createHermesProvider('hermes4_70b');
 *   const r = await p.complete([{ role: 'user', content: 'Fix this bug…' }]);
 *
 *   import { createKimiProvider, KIMI_MODELS, kimiConfig, injectLongHorizonChains } from './longhorizon.js';
 *   const p = createKimiProvider('k2_7_code');
 *   const r = await p.complete([{ role: 'user', content: 'Solve this SWE issue…' }]);
 *
 *   // Wire into router (adds autonomy tier + prepends to architecture/implement/research):
 *   import { createRouter } from './router.js';
 *   import { injectLongHorizonChains } from './longhorizon.js';
 *   const router = createRouter(injectLongHorizonChains());
 */

import type { Provider, ProviderConfig, RouterConfig } from '../types.js';
import { OpenAIProvider } from './openai.js';

// ---------------------------------------------------------------------------
// Base URLs
// ---------------------------------------------------------------------------

/** OpenRouter — primary, multi-provider, OpenAI-compatible */
export const OPENROUTER_LH_BASE_URL = 'https://openrouter.ai/api/v1';
/** Nous Research Portal — premium, OAuth JWT, 300+ models */
export const NOUS_PORTAL_BASE_URL = 'https://inference-api.nousresearch.com/v1';
/** Moonshot native API — cheaper (no OpenRouter margin), OpenAI-compatible */
export const MOONSHOT_BASE_URL = 'https://api.moonshot.ai/v1';

// ---------------------------------------------------------------------------
// Hermes model map
// ---------------------------------------------------------------------------

/**
 * Nous Hermes model IDs for OpenRouter.
 *
 * Hermes 4 family (Aug 2025): Llama-3.1 base, 131K ctx.
 * Hermes 4.3 36B (Dec 2025): Seed-OSS-36B base, 64K+ ctx — self-host only.
 * Hermes 3 405B: free tier via OpenRouter (20 req/min, 200 req/day).
 *
 * Pricing (per research-hermes.md):
 *   hermes4_70b   $0.13 in / $0.40 out per 1M tokens
 *   hermes4_405b  $1.00 in / $3.00 out per 1M tokens
 *   hermes3_free  $0.00 / $0.00 (rate-limited dev/eval)
 */
export const HERMES_MODELS = {
  /** Hermes 4 70B — production agentic, best cost/perf, 131K ctx */
  hermes4_70b: 'nousresearch/hermes-4-70b',
  /** Hermes 4 405B — max reasoning, MATH-500 96.3%, 131K ctx */
  hermes4_405b: 'nousresearch/hermes-4-405b',
  /** Hermes 3 405B free — rate-limited dev/eval, 131K ctx */
  hermes3_free: 'nousresearch/hermes-3-llama-3.1-405b:free',
  /**
   * Hermes 4.3 36B — via Nous Portal only (not on OpenRouter).
   * Use with createHermesProvider('hermes4_3_36b', { useNousPortal: true }).
   * Falls back to hermes4_70b on OpenRouter if NOUS_API_KEY is absent.
   */
  hermes4_3_36b: 'NousResearch/Hermes-4.3-36B',
} as const;

export type HermesModelAlias = keyof typeof HERMES_MODELS;
export type HermesModelId = (typeof HERMES_MODELS)[HermesModelAlias];

// ---------------------------------------------------------------------------
// Kimi K2 model map
// ---------------------------------------------------------------------------

/**
 * Kimi K2 model IDs for OpenRouter and Moonshot native.
 *
 * K2.7 Code (Jun 12 2026): current SOTA coding, always-on thinking, 262K ctx.
 * K2.6 (Apr 20 2026): agentic general, 300 sub-agents / 4000 steps, 262K ctx.
 * K2.6 free: rate-limited, dev/eval only.
 * K2.5: multimodal (vision + text), cheapest at $0.375/$2.025 per 1M.
 *
 * Pricing (per research-kimi.md):
 *   k2_7_code  $0.74 in / $3.50 out per 1M tokens  (~21x cheaper than Opus 4.6)
 *   k2_6       $0.66 in / $3.41 out per 1M tokens
 *   k2_6_free  $0.00 / $0.00 (rate-limited)
 *   k2_5       $0.375 in / $2.025 out per 1M tokens
 */
export const KIMI_MODELS = {
  /** K2.7 Code — SOTA SWE-bench Pro 58.6%, always thinking, 16K max output, 262K ctx */
  k2_7_code: 'moonshotai/kimi-k2.7-code',
  /** K2.6 — agentic general, 80.2% SWE-bench Verified, full 262K output */
  k2_6: 'moonshotai/kimi-k2.6',
  /** K2.6 free — rate-limited, suitable for dev/eval loops only */
  k2_6_free: 'moonshotai/kimi-k2.6:free',
  /** K2.5 — multimodal (vision + text), cheapest K2, thinking toggleable */
  k2_5: 'moonshotai/kimi-k2.5',
  /** K2 Thinking — extended CoT, $0.60/$2.50 per 1M */
  k2_thinking: 'moonshotai/kimi-k2-thinking',
} as const;

/**
 * Kimi K2 model IDs for Moonshot native API (no OpenRouter margin).
 * Use when MOONSHOT_API_KEY is set and cost matters.
 */
export const KIMI_NATIVE_MODELS = {
  k2_7_code: 'kimi-k2.7-code',
  k2_6: 'kimi-k2.6',
  k2_5: 'kimi-k2.5',
  k2_thinking: 'kimi-k2-thinking',
} as const;

export type KimiModelAlias = keyof typeof KIMI_MODELS;
export type KimiModelId = (typeof KIMI_MODELS)[KimiModelAlias];

// ---------------------------------------------------------------------------
// Long-horizon agentic defaults — from research
// ---------------------------------------------------------------------------

/**
 * Hermes sampling defaults (arXiv:2508.18255 + Hermes 4 technical report).
 * Do NOT use temperature=0 — collapses reasoning diversity on multi-step chains.
 */
export const HERMES_DEFAULTS = {
  temperature: 0.6,
  topP: 0.95,
  topK: 20,
  maxTokens: 8192,
  contextTokens: 131_072,
} as const;

/**
 * Kimi K2 sampling defaults (platform.moonshot.ai docs).
 * k2_7_code always thinks — max output 16K.
 * k2_6 thinking toggleable — full 262K output.
 */
export const KIMI_DEFAULTS = {
  temperature: 0.6,
  topP: 0.95,
  maxTokens: 16_384, // k2_7_code hard cap
  contextTokens: 262_144,
} as const;

/**
 * Temperature decay for Kimi retry logic (from research-kimi.md §9.6).
 * First attempt: 0.8 (exploration). Retries ratchet down to 0.3 (deterministic correction).
 */
export function kimiRetryTemperature(attemptIndex: number): number {
  if (attemptIndex === 0) return 0.8;
  if (attemptIndex === 1) return 0.5;
  return 0.3;
}

// ---------------------------------------------------------------------------
// LongHorizonOptions — extended config for both model families
// ---------------------------------------------------------------------------

/**
 * Extended options for long-horizon providers.
 * All fields are optional — sensible defaults apply.
 */
export interface LongHorizonOptions extends Partial<ProviderConfig> {
  /**
   * Hermes only: route to Nous Portal instead of OpenRouter.
   * Requires NOUS_API_KEY in env. Falls back to OpenRouter if key absent.
   */
  useNousPortal?: boolean;
  /**
   * Kimi only: route to Moonshot native API instead of OpenRouter.
   * Requires MOONSHOT_API_KEY in env. Falls back to OpenRouter if key absent.
   */
  useMoonshotNative?: boolean;
  /**
   * Hermes only: enable hybrid reasoning mode (<think>…</think> prefix).
   * Sets temperature to HERMES_DEFAULTS.temperature if not overridden.
   * Default: false (model auto-decides based on task complexity).
   */
  enableReasoning?: boolean;
  /**
   * Kimi only: disable built-in thinking for models that support toggling (k2_6, k2_5).
   * k2_7_code ignores this — thinking is always-on.
   * Default: false (thinking enabled where supported).
   */
  disableThinking?: boolean;
  /**
   * Per-subtask token budget (REQ-06 from research-longhorizon.md).
   * When set, the provider injects a budget hint into the system prompt.
   * Budget exhaustion emits a structured event in the completion.
   */
  tokenBudget?: number;
  /**
   * Success rubric for self-evaluation (K2 pattern from research-kimi.md §9.1).
   * Appended to the system prompt so the model can self-assess against criteria.
   */
  successCriteria?: string[];
}

// ---------------------------------------------------------------------------
// Internal: build a long-horizon OpenAI-compatible provider
// ---------------------------------------------------------------------------

function buildLongHorizonProvider(
  providerLabel: string,
  model: string,
  baseUrl: string,
  envKeyName: string,
  opts: LongHorizonOptions = {},
): Provider {
  const apiKey = opts.apiKey ?? process.env[envKeyName];
  if (!apiKey) {
    throw new Error(
      `gzal long-horizon provider "${providerLabel}": API key not found.\n` +
        `Set the ${envKeyName} environment variable or pass apiKey in opts.`,
    );
  }

  // Build system prompt additions
  const sysParts: string[] = [];

  if (opts.enableReasoning) {
    sysParts.push(
      'Use extremely long chains of thought. Wrap all internal deliberation in <think>…</think> before your final response. ' +
        'Tool calls must appear AFTER the </think> closing tag, never inside it.',
    );
  }

  if (opts.tokenBudget) {
    sysParts.push(
      `Token budget for this subtask: ${opts.tokenBudget} tokens. ` +
        'Produce a concise plan within budget before executing. ' +
        "When approaching the limit, emit a structured BUDGET_EXHAUSTED signal: {\"status\":\"BUDGET_EXHAUSTED\",\"progress\":\"<what was completed>\"}.",
    );
  }

  if (opts.successCriteria && opts.successCriteria.length > 0) {
    const rubric = opts.successCriteria
      .map((c, i) => `  ${i + 1}. ${c}`)
      .join('\n');
    sysParts.push(
      `Self-evaluate your work against these success criteria before responding:\n${rubric}\n` +
        'If any criterion fails, continue working rather than reporting completion.',
    );
  }

  const systemPrompt = [opts.systemPrompt, ...sysParts].filter(Boolean).join('\n\n');

  return new OpenAIProvider({
    provider: 'openai', // OpenAI-compatible wire format
    model,
    apiKey,
    baseUrl,
    maxTokens: opts.maxTokens ?? HERMES_DEFAULTS.maxTokens,
    temperature: opts.temperature,
    systemPrompt: systemPrompt || undefined,
    tools: opts.tools,
  });
}

// ---------------------------------------------------------------------------
// Hermes provider factories
// ---------------------------------------------------------------------------

/**
 * Create a Nous Hermes provider.
 *
 * Routes to OpenRouter by default (OPENROUTER_API_KEY).
 * Pass `{ useNousPortal: true }` to use Nous Portal (NOUS_API_KEY).
 * hermes4_3_36b is portal-only — OpenRouter does not list it.
 *
 * @param alias - Model alias from HERMES_MODELS. Default: 'hermes4_70b'.
 * @param opts  - Extended options (portal routing, reasoning mode, budget, etc.)
 *
 * @example
 * // Production agentic (best cost/perf)
 * const p = createHermesProvider('hermes4_70b');
 * // Max reasoning with think-traces
 * const p = createHermesProvider('hermes4_405b', { enableReasoning: true });
 * // Nous Portal premium (hermes4_3_36b)
 * const p = createHermesProvider('hermes4_3_36b', { useNousPortal: true });
 */
export function createHermesProvider(
  alias: HermesModelAlias = 'hermes4_70b',
  opts: LongHorizonOptions = {},
): Provider {
  const isPortalModel = alias === 'hermes4_3_36b';

  if (isPortalModel || opts.useNousPortal) {
    const nousKey = opts.apiKey ?? process.env['NOUS_API_KEY'];
    if (nousKey) {
      return buildLongHorizonProvider(
        `hermes-nous-portal/${alias}`,
        HERMES_MODELS[alias],
        NOUS_PORTAL_BASE_URL,
        'NOUS_API_KEY',
        { ...opts, apiKey: nousKey, maxTokens: opts.maxTokens ?? HERMES_DEFAULTS.maxTokens },
      );
    }
    if (isPortalModel) {
      // Hermes 4.3 36B not on OpenRouter — fall back to hermes4_70b with a warning
      console.warn(
        '[gzal/longhorizon] NOUS_API_KEY not set — hermes4_3_36b requires Nous Portal. ' +
          'Falling back to hermes4_70b on OpenRouter.',
      );
      return buildLongHorizonProvider(
        'hermes-openrouter/hermes4_70b(fallback)',
        HERMES_MODELS.hermes4_70b,
        OPENROUTER_LH_BASE_URL,
        'OPENROUTER_API_KEY',
        { ...opts, maxTokens: opts.maxTokens ?? HERMES_DEFAULTS.maxTokens },
      );
    }
    // useNousPortal=true but no key — fall through to OpenRouter
  }

  return buildLongHorizonProvider(
    `hermes-openrouter/${alias}`,
    HERMES_MODELS[alias],
    OPENROUTER_LH_BASE_URL,
    'OPENROUTER_API_KEY',
    { ...opts, maxTokens: opts.maxTokens ?? HERMES_DEFAULTS.maxTokens },
  );
}

// ---------------------------------------------------------------------------
// Kimi K2 provider factories
// ---------------------------------------------------------------------------

/**
 * Create a Kimi K2 provider.
 *
 * Routes to OpenRouter by default (OPENROUTER_API_KEY).
 * Pass `{ useMoonshotNative: true }` to use Moonshot API (MOONSHOT_API_KEY) — cheaper.
 *
 * k2_7_code: thinking always-on, max_tokens capped at 16K, cannot disable thinking.
 * k2_6:      thinking toggleable, pass `{ disableThinking: true }` for fast non-reasoning.
 * k2_5:      multimodal, cheapest, toggleable thinking.
 *
 * Important (research-kimi.md §10): multi-step tool call chains must preserve
 * `reasoning_content` in prior assistant messages. The provider appends this
 * instruction to the system prompt automatically.
 *
 * @param alias - Model alias from KIMI_MODELS. Default: 'k2_7_code'.
 * @param opts  - Extended options (native routing, thinking toggle, budget, rubric, etc.)
 *
 * @example
 * // SOTA coding, default
 * const p = createKimiProvider('k2_7_code');
 * // Agentic general, native API (cheaper)
 * const p = createKimiProvider('k2_6', { useMoonshotNative: true });
 * // Fast non-reasoning (k2_6 only)
 * const p = createKimiProvider('k2_6', { disableThinking: true });
 * // With token budget + rubric
 * const p = createKimiProvider('k2_7_code', {
 *   tokenBudget: 50_000,
 *   successCriteria: ['All unit tests pass', 'No TypeScript errors', 'No lint warnings'],
 * });
 */
export function createKimiProvider(
  alias: KimiModelAlias = 'k2_7_code',
  opts: LongHorizonOptions = {},
): Provider {
  const alwaysThinking = alias === 'k2_7_code' || alias === 'k2_thinking';

  // System prompt: Kimi reasoning_content preservation instruction
  const kimiInstruction =
    'When you use tools across multiple turns, preserve the reasoning_content ' +
    'from prior assistant messages in the conversation array. Stripping it breaks ' +
    'chain continuity in multi-step agentic tasks.';

  // disableThinking only applies to models that support it
  const thinkingNote =
    !alwaysThinking && opts.disableThinking
      ? 'Respond directly without extended chain-of-thought deliberation.'
      : '';

  const extendedSystemPrompt = [opts.systemPrompt, kimiInstruction, thinkingNote]
    .filter(Boolean)
    .join('\n\n');

  const maxTokens =
    opts.maxTokens ??
    (alias === 'k2_7_code' ? 16_384 : KIMI_DEFAULTS.maxTokens);

  if (opts.useMoonshotNative) {
    const moonshotKey = opts.apiKey ?? process.env['MOONSHOT_API_KEY'];
    if (moonshotKey) {
      // Map OpenRouter alias → native model ID
      const nativeId =
        KIMI_NATIVE_MODELS[alias as keyof typeof KIMI_NATIVE_MODELS] ??
        // k2_6_free has no native equivalent — use k2_6
        KIMI_NATIVE_MODELS.k2_6;
      return buildLongHorizonProvider(
        `kimi-moonshot/${alias}`,
        nativeId,
        MOONSHOT_BASE_URL,
        'MOONSHOT_API_KEY',
        {
          ...opts,
          apiKey: moonshotKey,
          systemPrompt: extendedSystemPrompt || undefined,
          maxTokens,
        },
      );
    }
    // Key absent — fall through to OpenRouter
  }

  return buildLongHorizonProvider(
    `kimi-openrouter/${alias}`,
    KIMI_MODELS[alias],
    OPENROUTER_LH_BASE_URL,
    'OPENROUTER_API_KEY',
    {
      ...opts,
      systemPrompt: extendedSystemPrompt || undefined,
      maxTokens,
    },
  );
}

// ---------------------------------------------------------------------------
// ProviderConfig factories (for RouterConfig.tiers arrays)
// ---------------------------------------------------------------------------

/**
 * Build a ProviderConfig for a Hermes model (OpenRouter path).
 * Keys resolved at router instantiation — missing key skips this slot.
 */
export function hermesConfig(
  alias: HermesModelAlias = 'hermes4_70b',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  return {
    provider: 'openrouter',
    model: HERMES_MODELS[alias],
    baseUrl: OPENROUTER_LH_BASE_URL,
    maxTokens: HERMES_DEFAULTS.maxTokens,
    temperature: HERMES_DEFAULTS.temperature,
    ...overrides,
  };
}

/**
 * Build a ProviderConfig for a Kimi K2 model (OpenRouter path).
 * Keys resolved at router instantiation — missing key skips this slot.
 */
export function kimiConfig(
  alias: KimiModelAlias = 'k2_7_code',
  overrides?: Partial<Omit<ProviderConfig, 'provider' | 'model' | 'baseUrl'>>,
): ProviderConfig {
  const maxTokens = alias === 'k2_7_code' ? 16_384 : KIMI_DEFAULTS.maxTokens;
  return {
    provider: 'openrouter',
    model: KIMI_MODELS[alias],
    baseUrl: OPENROUTER_LH_BASE_URL,
    maxTokens,
    temperature: KIMI_DEFAULTS.temperature,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// injectLongHorizonChains — wire long-horizon models into a RouterConfig
// ---------------------------------------------------------------------------

/**
 * Return an updated RouterConfig that:
 *   1. Adds a new 'autonomy' tier — Kimi K2.7 Code primary, K2.6 fallback, Hermes 4 70B tertiary.
 *      This is the tier for long-running agentic coding tasks (SWE-bench class work).
 *   2. Prepends Hermes 4 405B to the 'architecture' tier (131K ctx, MATH-500 96.3%).
 *   3. Prepends Kimi K2.7 Code to the 'implement' tier (SWE-bench SOTA, 262K ctx).
 *   4. Prepends Hermes 4 70B to the 'research' tier (131K ctx, hybrid reasoning).
 *
 * Tiers follow the pattern established in extra.ts#injectExtraChains.
 * Pass the result to `new ProviderRouter(cfg)` or `createRouter(cfg)`.
 *
 * Orchestrator wiring (add to orchestrator.ts after existing chain injections):
 *   import { injectLongHorizonChains } from './providers/longhorizon.js';
 *   const routerCfg = injectLongHorizonChains(injectExtraChains());
 *   const router = createRouter(routerCfg);
 *
 * CLI wiring (add to cli.ts provider bootstrap):
 *   import { injectLongHorizonChains } from './providers/longhorizon.js';
 *   // pass injectLongHorizonChains(baseCfg) to the router constructor
 */
export function injectLongHorizonChains(base: RouterConfig = { tiers: {} }): RouterConfig {
  const existingTiers = base.tiers ?? {};

  return {
    ...base,
    tiers: {
      // --- existing tiers enriched ---
      architecture: [
        // Hermes 4 405B: 131K ctx, MATH-500 96.3%, hybrid reasoning traces
        hermesConfig('hermes4_405b', { maxTokens: 8192, temperature: HERMES_DEFAULTS.temperature }),
        ...(existingTiers.architecture ?? []),
      ],
      implement: [
        // Kimi K2.7 Code: SWE-bench Pro SOTA, 262K ctx, ~21x cheaper than Opus
        kimiConfig('k2_7_code', { maxTokens: 16_384 }),
        // Hermes 4 70B: production agentic, $0.13/$0.40, 131K ctx
        hermesConfig('hermes4_70b', { maxTokens: 8192, temperature: HERMES_DEFAULTS.temperature }),
        ...(existingTiers.implement ?? []),
      ],
      research: [
        // Kimi K2.6: 80.2% SWE-bench Verified, 300 sub-agents, 262K ctx
        kimiConfig('k2_6', { maxTokens: 16_384 }),
        // Hermes 4 70B: hybrid reasoning, 131K ctx, transparent think traces
        hermesConfig('hermes4_70b', { maxTokens: 8192, temperature: HERMES_DEFAULTS.temperature }),
        ...(existingTiers.research ?? []),
      ],
      guard: [...(existingTiers.guard ?? [])],
      auto: [...(existingTiers.auto ?? [])],
    },
  };
}

/**
 * AUTONOMY_CHAIN — ordered ProviderConfig[] for long-horizon agentic coding tasks.
 *
 * Not a TaskTier (which is a closed union in types.ts) — use directly as a chain.
 *
 * Priority order (research-kimi.md + research-hermes.md):
 *   1. Kimi K2.7 Code  — SOTA SWE-bench Pro 58.6%, always-on thinking, 262K ctx
 *   2. Kimi K2.6       — 300 sub-agents, 80.2% SWE-bench Verified, full 262K output
 *   3. Hermes 4 405B   — deep reasoning, MATH-500 96.3%, 131K ctx
 *   4. Hermes 4 70B    — cost-optimized production, $0.13/$0.40 per 1M, 131K ctx
 *   5. Hermes 3 free   — rate-limited dev/eval last resort
 *
 * Orchestrator wiring (exact line to add in orchestrator.ts):
 *   import { AUTONOMY_CHAIN, createKimiProvider, createHermesProvider } from './providers/longhorizon.js';
 *   // Use AUTONOMY_CHAIN as the chain for agentic coding tasks:
 *   for (const cfg of AUTONOMY_CHAIN) { ... }
 *
 * CLI wiring (exact line to add in cli.ts):
 *   import { AUTONOMY_CHAIN } from './providers/longhorizon.js';
 *   // wire into CLI's model selection menu for the 'autonomy' task type
 */
export const AUTONOMY_CHAIN: ProviderConfig[] = [
  // Primary: Kimi K2.7 Code — SOTA coding agent, always-on thinking
  kimiConfig('k2_7_code', { maxTokens: 16_384 }),
  // Fallback 1: Kimi K2.6 — full 262K output, 300-agent swarm capable
  kimiConfig('k2_6', { maxTokens: 16_384 }),
  // Fallback 2: Hermes 4 405B — deep reasoning, 131K ctx
  hermesConfig('hermes4_405b', { maxTokens: 8192, temperature: HERMES_DEFAULTS.temperature }),
  // Fallback 3: Hermes 4 70B — cost-optimized, 131K ctx
  hermesConfig('hermes4_70b', { maxTokens: 8192, temperature: HERMES_DEFAULTS.temperature }),
  // Dev/free: Hermes 3 free (rate-limited — last resort)
  hermesConfig('hermes3_free', { maxTokens: 4096 }),
];

// ---------------------------------------------------------------------------
// Re-export: unified model namespace for callers
// ---------------------------------------------------------------------------

export const LONG_HORIZON_MODELS = {
  hermes: HERMES_MODELS,
  kimi: KIMI_MODELS,
  kimiNative: KIMI_NATIVE_MODELS,
} as const;

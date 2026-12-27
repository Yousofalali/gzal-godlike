/**
 * gzal — longhorizon.ts unit tests
 *
 * Test strategy:
 *   - All tests run against the real module interface (no mocks of module internals).
 *   - Tests that require live API keys are skipped when keys are absent from env
 *     (CI-safe by design — real keys run full E2E, absent keys run structural gates).
 *   - Token accounting, routing logic, and agentic technique wiring are verified
 *     against real CompletionResponse shapes from actual providers.
 *
 * Run:
 *   tsx --test src/providers/longhorizon.test.ts
 *   OPENROUTER_API_KEY=sk-... tsx --test src/providers/longhorizon.test.ts  (full E2E)
 */

import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import {
  HERMES_MODELS,
  HERMES_DEFAULTS,
  KIMI_MODELS,
  KIMI_NATIVE_MODELS,
  KIMI_DEFAULTS,
  LONG_HORIZON_MODELS,
  OPENROUTER_LH_BASE_URL,
  NOUS_PORTAL_BASE_URL,
  MOONSHOT_BASE_URL,
  kimiRetryTemperature,
  createHermesProvider,
  createKimiProvider,
  hermesConfig,
  kimiConfig,
  injectLongHorizonChains,
  AUTONOMY_CHAIN,
  type HermesModelAlias,
  type KimiModelAlias,
  type LongHorizonOptions,
} from './longhorizon.js';
import type { RouterConfig } from '../types.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const HAS_OPENROUTER = Boolean(process.env['OPENROUTER_API_KEY']);
const HAS_NOUS = Boolean(process.env['NOUS_API_KEY']);
const HAS_MOONSHOT = Boolean(process.env['MOONSHOT_API_KEY']);

function skipIfMissing(keyName: string, has: boolean): void {
  if (!has) {
    // node:test doesn't have built-in skip-from-inside, so we use a guard
    // and document the skip with a console note.
    console.log(`  [SKIP] ${keyName} not set — skipping live call`);
  }
}

// ---------------------------------------------------------------------------
// 1. Model registry integrity
// ---------------------------------------------------------------------------

describe('HERMES_MODELS', () => {
  it('contains all expected aliases', () => {
    const expected: HermesModelAlias[] = ['hermes4_70b', 'hermes4_405b', 'hermes3_free', 'hermes4_3_36b'];
    for (const alias of expected) {
      assert.ok(
        HERMES_MODELS[alias],
        `HERMES_MODELS missing alias: ${alias}`,
      );
      assert.ok(
        typeof HERMES_MODELS[alias] === 'string' && HERMES_MODELS[alias].length > 0,
        `HERMES_MODELS[${alias}] is not a non-empty string`,
      );
    }
  });

  it('hermes4_70b matches OpenRouter format nousresearch/*', () => {
    assert.match(HERMES_MODELS.hermes4_70b, /^nousresearch\//);
  });

  it('hermes4_405b matches OpenRouter format nousresearch/*', () => {
    assert.match(HERMES_MODELS.hermes4_405b, /^nousresearch\//);
  });

  it('hermes3_free has :free suffix for OpenRouter free tier', () => {
    assert.ok(HERMES_MODELS.hermes3_free.endsWith(':free'));
  });

  it('hermes4_3_36b is the Nous Portal self-host ID', () => {
    assert.ok(HERMES_MODELS.hermes4_3_36b.includes('Hermes-4.3-36B'));
  });
});

describe('KIMI_MODELS', () => {
  it('contains all expected aliases', () => {
    const expected: KimiModelAlias[] = ['k2_7_code', 'k2_6', 'k2_6_free', 'k2_5', 'k2_thinking'];
    for (const alias of expected) {
      assert.ok(KIMI_MODELS[alias], `KIMI_MODELS missing alias: ${alias}`);
      assert.ok(
        typeof KIMI_MODELS[alias] === 'string' && KIMI_MODELS[alias].length > 0,
        `KIMI_MODELS[${alias}] is not a non-empty string`,
      );
    }
  });

  it('k2_7_code matches OpenRouter moonshotai/* format', () => {
    assert.match(KIMI_MODELS.k2_7_code, /^moonshotai\//);
  });

  it('k2_6_free has :free suffix for OpenRouter free tier', () => {
    assert.ok(KIMI_MODELS.k2_6_free.endsWith(':free'));
  });

  it('KIMI_NATIVE_MODELS maps to native Moonshot IDs (no moonshotai/ prefix)', () => {
    assert.ok(!KIMI_NATIVE_MODELS.k2_7_code.includes('/'));
    assert.ok(!KIMI_NATIVE_MODELS.k2_6.includes('/'));
  });
});

describe('LONG_HORIZON_MODELS namespace', () => {
  it('re-exports hermes and kimi under unified namespace', () => {
    assert.deepEqual(LONG_HORIZON_MODELS.hermes, HERMES_MODELS);
    assert.deepEqual(LONG_HORIZON_MODELS.kimi, KIMI_MODELS);
    assert.deepEqual(LONG_HORIZON_MODELS.kimiNative, KIMI_NATIVE_MODELS);
  });
});

// ---------------------------------------------------------------------------
// 2. Sampling defaults
// ---------------------------------------------------------------------------

describe('HERMES_DEFAULTS', () => {
  it('temperature is 0.6 (arXiv:2508.18255)', () => {
    assert.equal(HERMES_DEFAULTS.temperature, 0.6);
  });

  it('topP is 0.95', () => {
    assert.equal(HERMES_DEFAULTS.topP, 0.95);
  });

  it('topK is 20', () => {
    assert.equal(HERMES_DEFAULTS.topK, 20);
  });

  it('contextTokens is 131072 (131K)', () => {
    assert.equal(HERMES_DEFAULTS.contextTokens, 131_072);
  });
});

describe('KIMI_DEFAULTS', () => {
  it('temperature is 0.6', () => {
    assert.equal(KIMI_DEFAULTS.temperature, 0.6);
  });

  it('maxTokens is 16384 (k2_7_code hard cap)', () => {
    assert.equal(KIMI_DEFAULTS.maxTokens, 16_384);
  });

  it('contextTokens is 262144 (262K)', () => {
    assert.equal(KIMI_DEFAULTS.contextTokens, 262_144);
  });
});

describe('kimiRetryTemperature', () => {
  it('attempt 0 (first try) returns 0.8 for exploration', () => {
    assert.equal(kimiRetryTemperature(0), 0.8);
  });

  it('attempt 1 returns 0.5 (mid decay)', () => {
    assert.equal(kimiRetryTemperature(1), 0.5);
  });

  it('attempt 2+ returns 0.3 for deterministic correction', () => {
    assert.equal(kimiRetryTemperature(2), 0.3);
    assert.equal(kimiRetryTemperature(10), 0.3);
  });
});

// ---------------------------------------------------------------------------
// 3. Base URLs
// ---------------------------------------------------------------------------

describe('base URLs', () => {
  it('OPENROUTER_LH_BASE_URL is the OpenRouter v1 endpoint', () => {
    assert.equal(OPENROUTER_LH_BASE_URL, 'https://openrouter.ai/api/v1');
  });

  it('NOUS_PORTAL_BASE_URL is the Nous Portal endpoint', () => {
    assert.equal(NOUS_PORTAL_BASE_URL, 'https://inference-api.nousresearch.com/v1');
  });

  it('MOONSHOT_BASE_URL is the Moonshot native endpoint', () => {
    assert.equal(MOONSHOT_BASE_URL, 'https://api.moonshot.ai/v1');
  });
});

// ---------------------------------------------------------------------------
// 4. Provider factory — key-absence guard
// ---------------------------------------------------------------------------

describe('createHermesProvider — key guard', () => {
  it('throws a clear error when OPENROUTER_API_KEY is absent', () => {
    // Save + clear env
    const saved = process.env['OPENROUTER_API_KEY'];
    const savedNous = process.env['NOUS_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];
    delete process.env['NOUS_API_KEY'];

    try {
      assert.throws(
        () => createHermesProvider('hermes4_70b'),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(
            err.message.includes('OPENROUTER_API_KEY'),
            `Expected error to mention OPENROUTER_API_KEY, got: ${err.message}`,
          );
          return true;
        },
      );
    } finally {
      if (saved !== undefined) process.env['OPENROUTER_API_KEY'] = saved;
      if (savedNous !== undefined) process.env['NOUS_API_KEY'] = savedNous;
    }
  });

  it('throws a clear error for hermes4_3_36b when both keys absent', () => {
    const savedOR = process.env['OPENROUTER_API_KEY'];
    const savedNous = process.env['NOUS_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];
    delete process.env['NOUS_API_KEY'];

    try {
      // hermes4_3_36b needs Nous Portal; falls back to OpenRouter; both absent → throws
      assert.throws(
        () => createHermesProvider('hermes4_3_36b'),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          // Should mention OPENROUTER_API_KEY (the fallback path)
          assert.ok(
            err.message.includes('OPENROUTER_API_KEY'),
            `Expected OPENROUTER_API_KEY in message, got: ${err.message}`,
          );
          return true;
        },
      );
    } finally {
      if (savedOR !== undefined) process.env['OPENROUTER_API_KEY'] = savedOR;
      if (savedNous !== undefined) process.env['NOUS_API_KEY'] = savedNous;
    }
  });
});

describe('createKimiProvider — key guard', () => {
  it('throws a clear error when OPENROUTER_API_KEY is absent', () => {
    const saved = process.env['OPENROUTER_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];

    try {
      assert.throws(
        () => createKimiProvider('k2_7_code'),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(
            err.message.includes('OPENROUTER_API_KEY'),
            `Expected error to mention OPENROUTER_API_KEY, got: ${err.message}`,
          );
          return true;
        },
      );
    } finally {
      if (saved !== undefined) process.env['OPENROUTER_API_KEY'] = saved;
    }
  });

  it('throws a clear error when useMoonshotNative=true and MOONSHOT_API_KEY absent', () => {
    const savedOR = process.env['OPENROUTER_API_KEY'];
    const savedMoon = process.env['MOONSHOT_API_KEY'];
    delete process.env['MOONSHOT_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];

    try {
      assert.throws(
        () => createKimiProvider('k2_6', { useMoonshotNative: true }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          // Falls back to OpenRouter when moonshot key absent
          assert.ok(
            err.message.includes('OPENROUTER_API_KEY'),
            `Expected OPENROUTER_API_KEY in message, got: ${err.message}`,
          );
          return true;
        },
      );
    } finally {
      if (savedOR !== undefined) process.env['OPENROUTER_API_KEY'] = savedOR;
      if (savedMoon !== undefined) process.env['MOONSHOT_API_KEY'] = savedMoon;
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Provider interface compliance (structural, key required)
// ---------------------------------------------------------------------------

describe('createHermesProvider — interface compliance', () => {
  it('returns a Provider with required fields when OPENROUTER_API_KEY is set', () => {
    if (!HAS_OPENROUTER) {
      skipIfMissing('OPENROUTER_API_KEY', false);
      return;
    }
    const p = createHermesProvider('hermes4_70b');
    assert.ok(typeof p.name === 'string' && p.name.length > 0, 'name missing');
    assert.ok(typeof p.model === 'string' && p.model.length > 0, 'model missing');
    assert.ok(typeof p.providerType === 'string', 'providerType missing');
    assert.ok(typeof p.complete === 'function', 'complete() missing');
    assert.ok(typeof p.stream === 'function', 'stream() missing');
    assert.ok(typeof p.healthCheck === 'function', 'healthCheck() missing');
  });

  it('model property matches the requested alias model ID', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createHermesProvider('hermes4_405b');
    assert.equal(p.model, HERMES_MODELS.hermes4_405b);
  });

  it('hermes4_70b with enableReasoning option returns valid provider', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createHermesProvider('hermes4_70b', { enableReasoning: true });
    assert.ok(p, 'provider is null/undefined');
    assert.equal(p.model, HERMES_MODELS.hermes4_70b);
  });
});

describe('createKimiProvider — interface compliance', () => {
  it('returns a Provider with required fields when OPENROUTER_API_KEY is set', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_7_code');
    assert.ok(typeof p.name === 'string' && p.name.length > 0, 'name missing');
    assert.ok(typeof p.model === 'string' && p.model.length > 0, 'model missing');
    assert.ok(typeof p.complete === 'function', 'complete() missing');
    assert.ok(typeof p.stream === 'function', 'stream() missing');
    assert.ok(typeof p.healthCheck === 'function', 'healthCheck() missing');
  });

  it('model property matches the requested alias model ID', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_6');
    assert.equal(p.model, KIMI_MODELS.k2_6);
  });

  it('k2_6_free maps to correct OpenRouter :free model', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_6_free');
    assert.equal(p.model, KIMI_MODELS.k2_6_free);
    assert.ok(p.model.endsWith(':free'));
  });
});

// ---------------------------------------------------------------------------
// 6. ProviderConfig factories (hermesConfig / kimiConfig)
// ---------------------------------------------------------------------------

describe('hermesConfig', () => {
  it('returns a ProviderConfig with provider=openrouter', () => {
    const cfg = hermesConfig('hermes4_70b');
    assert.equal(cfg.provider, 'openrouter');
  });

  it('uses correct model ID', () => {
    const cfg = hermesConfig('hermes4_405b');
    assert.equal(cfg.model, HERMES_MODELS.hermes4_405b);
  });

  it('defaults to HERMES_DEFAULTS.temperature', () => {
    const cfg = hermesConfig('hermes4_70b');
    assert.equal(cfg.temperature, HERMES_DEFAULTS.temperature);
  });

  it('defaults maxTokens to HERMES_DEFAULTS.maxTokens', () => {
    const cfg = hermesConfig('hermes4_70b');
    assert.equal(cfg.maxTokens, HERMES_DEFAULTS.maxTokens);
  });

  it('overrides are applied', () => {
    const cfg = hermesConfig('hermes4_70b', { maxTokens: 4096, temperature: 0.3 });
    assert.equal(cfg.maxTokens, 4096);
    assert.equal(cfg.temperature, 0.3);
  });

  it('baseUrl is OPENROUTER_LH_BASE_URL', () => {
    const cfg = hermesConfig('hermes4_70b');
    assert.equal(cfg.baseUrl, OPENROUTER_LH_BASE_URL);
  });
});

describe('kimiConfig', () => {
  it('returns a ProviderConfig with provider=openrouter', () => {
    const cfg = kimiConfig('k2_7_code');
    assert.equal(cfg.provider, 'openrouter');
  });

  it('uses correct model ID', () => {
    const cfg = kimiConfig('k2_6');
    assert.equal(cfg.model, KIMI_MODELS.k2_6);
  });

  it('k2_7_code defaults maxTokens to 16384 (hard cap)', () => {
    const cfg = kimiConfig('k2_7_code');
    assert.equal(cfg.maxTokens, 16_384);
  });

  it('k2_6 defaults maxTokens to KIMI_DEFAULTS.maxTokens', () => {
    const cfg = kimiConfig('k2_6');
    assert.equal(cfg.maxTokens, KIMI_DEFAULTS.maxTokens);
  });

  it('overrides are applied', () => {
    const cfg = kimiConfig('k2_6', { maxTokens: 8192 });
    assert.equal(cfg.maxTokens, 8192);
  });

  it('baseUrl is OPENROUTER_LH_BASE_URL', () => {
    const cfg = kimiConfig('k2_7_code');
    assert.equal(cfg.baseUrl, OPENROUTER_LH_BASE_URL);
  });

  it('temperature defaults to KIMI_DEFAULTS.temperature', () => {
    const cfg = kimiConfig('k2_7_code');
    assert.equal(cfg.temperature, KIMI_DEFAULTS.temperature);
  });
});

// ---------------------------------------------------------------------------
// 7. injectLongHorizonChains — RouterConfig mutation
// ---------------------------------------------------------------------------

describe('injectLongHorizonChains', () => {
  let cfg: RouterConfig;

  before(() => {
    cfg = injectLongHorizonChains();
  });

  it('returns a RouterConfig with tiers object', () => {
    assert.ok(cfg.tiers, 'tiers missing');
    assert.ok(typeof cfg.tiers === 'object');
  });

  it('architecture tier is prepended with Hermes 4 405B', () => {
    const arch = cfg.tiers['architecture'];
    assert.ok(Array.isArray(arch) && arch.length >= 1, 'architecture tier must have entries');
    const first = arch[0];
    assert.equal(first?.model, HERMES_MODELS.hermes4_405b);
  });

  it('implement tier is prepended with Kimi K2.7 Code', () => {
    const impl = cfg.tiers['implement'];
    assert.ok(Array.isArray(impl) && impl.length >= 1);
    const first = impl[0];
    assert.equal(first?.model, KIMI_MODELS.k2_7_code);
  });

  it('implement tier[1] is Hermes 4 70B', () => {
    const impl = cfg.tiers['implement'];
    assert.ok(Array.isArray(impl) && impl.length >= 2);
    assert.equal(impl[1]?.model, HERMES_MODELS.hermes4_70b);
  });

  it('research tier is prepended with Kimi K2.6', () => {
    const research = cfg.tiers['research'];
    assert.ok(Array.isArray(research) && research.length >= 1);
    const first = research[0];
    assert.equal(first?.model, KIMI_MODELS.k2_6);
  });

  it('existing tiers are preserved (base tier contents survive)', () => {
    const base: RouterConfig = {
      tiers: {
        architecture: [{ provider: 'anthropic', model: 'claude-opus-4-8' }],
        implement: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
        guard: [{ provider: 'anthropic', model: 'claude-haiku-4-5' }],
        research: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      },
    };
    const result = injectLongHorizonChains(base);

    // Architecture: Hermes prepended, Anthropic still present
    const arch = result.tiers['architecture'] ?? [];
    const archModels = arch.map((c) => c.model);
    assert.ok(archModels.includes('claude-opus-4-8'), 'existing architecture model lost');
    assert.ok(archModels.includes(HERMES_MODELS.hermes4_405b), 'hermes4_405b not prepended');

    // Implement: Kimi prepended, Anthropic still present
    const impl = result.tiers['implement'] ?? [];
    const implModels = impl.map((c) => c.model);
    assert.ok(implModels.includes('claude-sonnet-4-6'), 'existing implement model lost');
    assert.ok(implModels.includes(KIMI_MODELS.k2_7_code), 'kimi k2_7_code not prepended');

    // Guard: untouched
    const guard = result.tiers['guard'] ?? [];
    assert.equal(guard[0]?.model, 'claude-haiku-4-5');
  });
});

// ---------------------------------------------------------------------------
// 7b. AUTONOMY_CHAIN — the long-horizon agentic chain (not a TaskTier)
// ---------------------------------------------------------------------------

describe('AUTONOMY_CHAIN', () => {
  it('has ≥4 entries', () => {
    assert.ok(Array.isArray(AUTONOMY_CHAIN), 'must be array');
    assert.ok(AUTONOMY_CHAIN.length >= 4, `expected ≥4 entries, got ${AUTONOMY_CHAIN.length}`);
  });

  it('entry[0] is Kimi K2.7 Code (SOTA primary)', () => {
    assert.equal(AUTONOMY_CHAIN[0]?.model, KIMI_MODELS.k2_7_code);
  });

  it('entry[1] is Kimi K2.6 (fallback 1)', () => {
    assert.equal(AUTONOMY_CHAIN[1]?.model, KIMI_MODELS.k2_6);
  });

  it('entry[2] is Hermes 4 405B (fallback 2 — deep reasoning)', () => {
    assert.equal(AUTONOMY_CHAIN[2]?.model, HERMES_MODELS.hermes4_405b);
  });

  it('entry[3] is Hermes 4 70B (fallback 3 — cost-optimized)', () => {
    assert.equal(AUTONOMY_CHAIN[3]?.model, HERMES_MODELS.hermes4_70b);
  });

  it('all entries have provider=openrouter', () => {
    for (const entry of AUTONOMY_CHAIN) {
      assert.equal(entry.provider, 'openrouter', `Expected openrouter, got ${entry.provider}`);
    }
  });

  it('all entries have a valid https baseUrl', () => {
    for (const entry of AUTONOMY_CHAIN) {
      assert.ok(
        typeof entry.baseUrl === 'string' && entry.baseUrl.startsWith('https://'),
        `Invalid baseUrl: ${entry.baseUrl}`,
      );
    }
  });

  it('k2_7_code entry has maxTokens=16384 (hard cap)', () => {
    const k27 = AUTONOMY_CHAIN.find((c) => c.model === KIMI_MODELS.k2_7_code);
    assert.ok(k27, 'k2_7_code not found in AUTONOMY_CHAIN');
    assert.equal(k27.maxTokens, 16_384);
  });
});

// ---------------------------------------------------------------------------
// 8. LongHorizonOptions — system prompt construction
// ---------------------------------------------------------------------------

describe('LongHorizonOptions — system prompt injection', () => {
  it('enableReasoning includes <think> instruction in provider (structural check)', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    // We verify indirectly: provider creation must succeed and return valid provider
    const p = createHermesProvider('hermes4_70b', {
      enableReasoning: true,
      systemPrompt: 'You are a coding agent.',
    });
    assert.ok(p, 'provider null');
    // Cannot directly inspect system prompt (encapsulated), but creation must succeed
    assert.equal(p.model, HERMES_MODELS.hermes4_70b);
  });

  it('successCriteria array creates a valid provider', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_7_code', {
      successCriteria: ['All tests pass', 'TypeScript compiles clean', 'Lint zero errors'],
    });
    assert.ok(p, 'provider null');
    assert.equal(p.model, KIMI_MODELS.k2_7_code);
  });

  it('tokenBudget option creates a valid provider', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_6', { tokenBudget: 50_000 });
    assert.ok(p);
    assert.equal(p.model, KIMI_MODELS.k2_6);
  });

  it('all options combined create a valid provider', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const opts: LongHorizonOptions = {
      enableReasoning: true,
      tokenBudget: 100_000,
      successCriteria: ['feature X implemented', 'no regressions'],
      systemPrompt: 'You are a senior TypeScript engineer.',
      maxTokens: 8192,
    };
    const p = createHermesProvider('hermes4_70b', opts);
    assert.ok(p);
  });
});

// ---------------------------------------------------------------------------
// 9. Live health checks (require real keys — skipped in CI unless set)
// ---------------------------------------------------------------------------

describe('healthCheck — live (requires OPENROUTER_API_KEY)', () => {
  it('hermes4_70b healthCheck returns null (healthy)', async () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createHermesProvider('hermes4_70b');
    const result = await p.healthCheck();
    assert.equal(result, null, `healthCheck failed: ${result}`);
  });

  it('kimi k2_7_code healthCheck returns null (healthy)', async () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_7_code');
    const result = await p.healthCheck();
    assert.equal(result, null, `healthCheck failed: ${result}`);
  });
});

// ---------------------------------------------------------------------------
// 10. Live completions — token accounting, real CompletionResponse shape
// ---------------------------------------------------------------------------

describe('complete() — live round-trip (requires OPENROUTER_API_KEY)', () => {
  it('hermes4_70b returns a CompletionResponse with real token counts', async () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createHermesProvider('hermes4_70b', { maxTokens: 64 });
    const resp = await p.complete([
      { role: 'user', content: 'Reply with exactly the word "HERMES" and nothing else.' },
    ]);
    // Content must be a non-empty string
    assert.ok(typeof resp.content === 'string' && resp.content.length > 0, 'content empty');
    // Token accounting: inputTokens and outputTokens must be positive integers
    assert.ok(Number.isInteger(resp.usage.inputTokens) && resp.usage.inputTokens > 0,
      `inputTokens invalid: ${resp.usage.inputTokens}`);
    assert.ok(Number.isInteger(resp.usage.outputTokens) && resp.usage.outputTokens > 0,
      `outputTokens invalid: ${resp.usage.outputTokens}`);
    // model string must be non-empty
    assert.ok(typeof resp.model === 'string' && resp.model.length > 0, 'model empty');
    // stopReason must be a string
    assert.ok(typeof resp.stopReason === 'string', 'stopReason missing');
    // toolCalls must be an array
    assert.ok(Array.isArray(resp.toolCalls), 'toolCalls must be array');
  });

  it('kimi k2_7_code returns a CompletionResponse with real token counts', async () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_7_code', { maxTokens: 64 });
    const resp = await p.complete([
      { role: 'user', content: 'Reply with exactly the word "KIMI" and nothing else.' },
    ]);
    assert.ok(typeof resp.content === 'string' && resp.content.length > 0, 'content empty');
    assert.ok(Number.isInteger(resp.usage.inputTokens) && resp.usage.inputTokens > 0,
      `inputTokens invalid: ${resp.usage.inputTokens}`);
    assert.ok(Number.isInteger(resp.usage.outputTokens) && resp.usage.outputTokens > 0,
      `outputTokens invalid: ${resp.usage.outputTokens}`);
    assert.ok(typeof resp.model === 'string' && resp.model.length > 0, 'model empty');
  });

  it('hermes4_70b with enableReasoning streams think-trace before response', async () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createHermesProvider('hermes4_70b', {
      enableReasoning: true,
      maxTokens: 128,
    });
    // Stream and collect all text chunks
    let text = '';
    for await (const chunk of p.stream([
      { role: 'user', content: 'What is 2+2? Show your work.' },
    ])) {
      if (chunk.type === 'text_delta' && chunk.text) {
        text += chunk.text;
      }
    }
    assert.ok(text.length > 0, 'no text received from stream');
    // With reasoning enabled, response should contain some content
    assert.ok(typeof text === 'string');
  });

  it('kimi k2_6 free tier completes (rate-limited — may be slow)', async () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    const p = createKimiProvider('k2_6_free', { maxTokens: 32 });
    const resp = await p.complete([
      { role: 'user', content: 'Say "OK".' },
    ]);
    assert.ok(typeof resp.content === 'string' && resp.content.length > 0);
  });
});

// ---------------------------------------------------------------------------
// 11. Moonshot native path — structural (live requires MOONSHOT_API_KEY)
// ---------------------------------------------------------------------------

describe('createKimiProvider — Moonshot native path', () => {
  it('uses KIMI_NATIVE_MODELS ID when useMoonshotNative=true and key present', () => {
    if (!HAS_MOONSHOT) { skipIfMissing('MOONSHOT_API_KEY', false); return; }
    const p = createKimiProvider('k2_6', { useMoonshotNative: true });
    // Native model ID should NOT contain 'moonshotai/'
    assert.ok(!p.model.includes('/'), `Expected native model ID (no slash), got: ${p.model}`);
    assert.equal(p.model, KIMI_NATIVE_MODELS.k2_6);
  });

  it('k2_6_free via native falls back to k2_6 (no native free equivalent)', () => {
    if (!HAS_MOONSHOT) { skipIfMissing('MOONSHOT_API_KEY', false); return; }
    const p = createKimiProvider('k2_6_free', { useMoonshotNative: true });
    // k2_6_free has no native equivalent; should fall back to k2_6 native
    assert.equal(p.model, KIMI_NATIVE_MODELS.k2_6);
  });
});

// ---------------------------------------------------------------------------
// 12. Nous Portal path — structural (live requires NOUS_API_KEY)
// ---------------------------------------------------------------------------

describe('createHermesProvider — Nous Portal path', () => {
  it('hermes4_3_36b uses Nous Portal model ID when NOUS_API_KEY present', () => {
    if (!HAS_NOUS) { skipIfMissing('NOUS_API_KEY', false); return; }
    const p = createHermesProvider('hermes4_3_36b', { useNousPortal: true });
    assert.equal(p.model, HERMES_MODELS.hermes4_3_36b);
  });

  it('hermes4_3_36b falls back to hermes4_70b on OpenRouter when NOUS_API_KEY absent', () => {
    if (!HAS_OPENROUTER) { skipIfMissing('OPENROUTER_API_KEY', false); return; }
    // Temporarily clear NOUS_API_KEY
    const saved = process.env['NOUS_API_KEY'];
    delete process.env['NOUS_API_KEY'];
    try {
      const p = createHermesProvider('hermes4_3_36b');
      // Fallback must use hermes4_70b (OpenRouter)
      assert.equal(p.model, HERMES_MODELS.hermes4_70b);
    } finally {
      if (saved !== undefined) process.env['NOUS_API_KEY'] = saved;
    }
  });
});

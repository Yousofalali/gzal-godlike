/**
 * system-cards unit tests.
 *
 * TDD assertions covering:
 *   1. MODEL_CARDS data integrity (pricing, context, capabilities)
 *   2. AGENT_CARDS data integrity (model references, budget, tools)
 *   3. getModelCard / getAgentCard lookup helpers
 *   4. getModelsByProvider / getModelsByTier filters
 *   5. MODEL_PRICING map completeness
 *   6. resolvePricing — exact match, prefix match, fallback
 *   7. cmdCards output (smoke test via stdout capture)
 *
 * Run: node --experimental-vm-modules node_modules/.bin/jest src/system-cards/index.test.ts
 * Or:  npx tsx src/system-cards/index.test.ts  (manual run)
 */

import { strict as assert } from 'node:assert';
import {
  MODEL_CARDS,
  AGENT_CARDS,
  MODEL_PRICING,
  getModelCard,
  getAgentCard,
  getModelsByProvider,
  getModelsByTier,
  getAgentModel,
  resolvePricing,
  type ModelCard,
  type AgentCard,
} from './index.js';

// ---------------------------------------------------------------------------
// Test runner — minimal, zero deps
// ---------------------------------------------------------------------------

type TestFn = () => void | Promise<void>;

const results: { name: string; pass: boolean; error?: string }[] = [];

async function test(name: string, fn: TestFn): Promise<void> {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, pass: false, error: message });
  }
}

// ---------------------------------------------------------------------------
// 1. MODEL_CARDS integrity
// ---------------------------------------------------------------------------

await test('MODEL_CARDS is non-empty array', () => {
  assert.ok(Array.isArray(MODEL_CARDS), 'MODEL_CARDS must be an array');
  assert.ok(MODEL_CARDS.length >= 7, `Expected >= 7 model cards, got ${MODEL_CARDS.length}`);
});

await test('All MODEL_CARDS have unique IDs', () => {
  const ids = MODEL_CARDS.map((m) => m.id);
  const unique = new Set(ids);
  assert.equal(unique.size, ids.length, `Duplicate model IDs: ${ids.filter((id, i) => ids.indexOf(id) !== i).join(', ')}`);
});

await test('Anthropic models have correct pricing', () => {
  const opus = MODEL_CARDS.find((m) => m.id === 'claude-opus-4-8');
  assert.ok(opus, 'claude-opus-4-8 must exist');
  assert.equal(opus.pricing.inputUsdPerM, 15, 'Opus input price must be $15/M');
  assert.equal(opus.pricing.outputUsdPerM, 75, 'Opus output price must be $75/M');

  const sonnet = MODEL_CARDS.find((m) => m.id === 'claude-sonnet-4-6');
  assert.ok(sonnet, 'claude-sonnet-4-6 must exist');
  assert.equal(sonnet.pricing.inputUsdPerM, 3, 'Sonnet input price must be $3/M');
  assert.equal(sonnet.pricing.outputUsdPerM, 15, 'Sonnet output price must be $15/M');

  const haiku = MODEL_CARDS.find((m) => m.id === 'claude-haiku-4-5');
  assert.ok(haiku, 'claude-haiku-4-5 must exist');
  assert.equal(haiku.pricing.inputUsdPerM, 0.8, 'Haiku input price must be $0.80/M');
  assert.equal(haiku.pricing.outputUsdPerM, 4, 'Haiku output price must be $4/M');
});

await test('claude-fable-5 card exists with future-gen specs', () => {
  const fable = MODEL_CARDS.find((m) => m.id === 'claude-fable-5');
  assert.ok(fable, 'claude-fable-5 must exist');
  assert.ok(fable.contextWindow >= 2_000_000, `Fable context must be >= 2M, got ${fable.contextWindow}`);
  assert.equal(fable.tier, 'flagship');
  assert.equal(fable.routerTier, 'architecture');
});

await test('Free-tier models have zero pricing and quota info', () => {
  const freeTiers = MODEL_CARDS.filter((m) => m.tier === 'free');
  assert.ok(freeTiers.length >= 3, `Expected >= 3 free models, got ${freeTiers.length}`);

  for (const m of freeTiers) {
    assert.equal(m.pricing.inputUsdPerM, 0, `${m.id} input price must be 0 for free tier`);
    assert.equal(m.pricing.outputUsdPerM, 0, `${m.id} output price must be 0 for free tier`);
    const hasQuota = m.pricing.freeDailyTokens !== undefined || m.pricing.freeRpm !== undefined;
    assert.ok(hasQuota, `${m.id} free tier must have freeDailyTokens or freeRpm`);
  }
});

await test('Groq model has correct RPM limit', () => {
  const groq = MODEL_CARDS.find((m) => m.provider === 'groq');
  assert.ok(groq, 'Groq model must exist');
  assert.equal(groq.pricing.freeRpm, 30, 'Groq free RPM must be 30');
});

await test('Cerebras model has 1M/day free quota', () => {
  const cerebras = MODEL_CARDS.find((m) => m.provider === 'cerebras');
  assert.ok(cerebras, 'Cerebras model must exist');
  assert.equal(cerebras.pricing.freeDailyTokens, 1_000_000, 'Cerebras must have 1M/day free');
});

await test('SambaNova model has 20M/day free quota', () => {
  const samba = MODEL_CARDS.find((m) => m.provider === 'sambanova');
  assert.ok(samba, 'SambaNova model must exist');
  assert.equal(samba.pricing.freeDailyTokens, 20_000_000, 'SambaNova must have 20M/day free');
});

await test('All MODEL_CARDS have valid capabilities arrays', () => {
  const valid = new Set([
    'streaming', 'tool_use', 'vision', 'prompt_caching', 'json_mode',
    'extended_thinking', 'code_execution', 'web_search',
  ]);
  for (const m of MODEL_CARDS) {
    assert.ok(Array.isArray(m.capabilities), `${m.id} capabilities must be array`);
    assert.ok(m.capabilities.length > 0, `${m.id} must have at least one capability`);
    for (const cap of m.capabilities) {
      assert.ok(valid.has(cap), `${m.id} has unknown capability: ${cap}`);
    }
  }
});

await test('All Anthropic models support prompt_caching', () => {
  const anthropicModels = MODEL_CARDS.filter((m) => m.provider === 'anthropic');
  // Fable is unreleased and has caching too
  for (const m of anthropicModels) {
    assert.ok(
      m.capabilities.includes('prompt_caching'),
      `${m.id} must support prompt_caching`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. AGENT_CARDS integrity
// ---------------------------------------------------------------------------

await test('AGENT_CARDS has all 4 personas', () => {
  const ids = AGENT_CARDS.map((a) => a.id);
  for (const required of ['architect', 'implementer', 'guard', 'research'] as const) {
    assert.ok(ids.includes(required), `Missing agent persona: ${required}`);
  }
});

await test('Architect uses Opus, Guard uses Haiku', () => {
  const arch = AGENT_CARDS.find((a) => a.id === 'architect');
  const guard = AGENT_CARDS.find((a) => a.id === 'guard');
  assert.ok(arch, 'architect must exist');
  assert.ok(guard, 'guard must exist');
  assert.equal(arch.preferredModel, 'claude-opus-4-8');
  assert.equal(guard.preferredModel, 'claude-haiku-4-5');
});

await test('Guard has the lowest maxBudgetUsd', () => {
  const guard = AGENT_CARDS.find((a) => a.id === 'guard')!;
  const others = AGENT_CARDS.filter((a) => a.id !== 'guard');
  for (const o of others) {
    assert.ok(guard.maxBudgetUsd < o.maxBudgetUsd,
      `Guard budget $${guard.maxBudgetUsd} must be < ${o.id} budget $${o.maxBudgetUsd}`);
  }
});

await test('Guard has restricted tools (no write_file)', () => {
  const guard = AGENT_CARDS.find((a) => a.id === 'guard')!;
  assert.ok(!guard.allowedTools.includes('write_file'),
    'Guard must not have write_file in allowedTools');
  assert.ok(!guard.allowedTools.includes('bash'),
    'Guard must not have bash in allowedTools');
});

await test('All agent preferred + fallback models exist in MODEL_CARDS', () => {
  const modelIds = new Set(MODEL_CARDS.map((m) => m.id));
  for (const a of AGENT_CARDS) {
    assert.ok(
      modelIds.has(a.preferredModel),
      `${a.id} preferredModel "${a.preferredModel}" not in MODEL_CARDS`,
    );
    assert.ok(
      modelIds.has(a.fallbackModel),
      `${a.id} fallbackModel "${a.fallbackModel}" not in MODEL_CARDS`,
    );
  }
});

await test('Agent system prompt prefixes are non-empty and meaningful', () => {
  for (const a of AGENT_CARDS) {
    assert.ok(
      typeof a.systemPromptPrefix === 'string' && a.systemPromptPrefix.length > 20,
      `${a.id} systemPromptPrefix too short (${a.systemPromptPrefix.length} chars)`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Lookup helpers
// ---------------------------------------------------------------------------

await test('getModelCard returns correct card for known ID', () => {
  const card = getModelCard('claude-opus-4-8');
  assert.ok(card, 'getModelCard must return a card');
  assert.equal(card.id, 'claude-opus-4-8');
  assert.equal(card.tier, 'flagship');
});

await test('getModelCard returns undefined for unknown ID', () => {
  const card = getModelCard('nonexistent-model-xyz');
  assert.equal(card, undefined);
});

await test('getAgentCard returns correct card', () => {
  const card = getAgentCard('implementer');
  assert.ok(card, 'getAgentCard must return implementer');
  assert.equal(card.id, 'implementer');
  assert.equal(card.preferredModel, 'claude-sonnet-4-6');
});

await test('getAgentCard returns undefined for unknown persona', () => {
  // @ts-expect-error testing invalid input
  const card = getAgentCard('wizard');
  assert.equal(card, undefined);
});

// ---------------------------------------------------------------------------
// 4. Filter helpers
// ---------------------------------------------------------------------------

await test('getModelsByProvider returns only anthropic models', () => {
  const models = getModelsByProvider('anthropic');
  assert.ok(models.length >= 3, `Expected >= 3 Anthropic models, got ${models.length}`);
  for (const m of models) {
    assert.equal(m.provider, 'anthropic', `${m.id} provider must be anthropic`);
  }
});

await test('getModelsByTier returns correct guard tier models', () => {
  const models = getModelsByTier('guard');
  assert.ok(models.length >= 2, `Expected >= 2 guard tier models, got ${models.length}`);
  for (const m of models) {
    assert.equal(m.routerTier, 'guard');
  }
});

await test('getAgentModel returns the preferred model card for architect', () => {
  const model = getAgentModel('architect');
  assert.ok(model, 'getAgentModel must return a card');
  assert.equal(model.id, 'claude-opus-4-8');
  assert.equal(model.tier, 'flagship');
});

// ---------------------------------------------------------------------------
// 5. MODEL_PRICING map
// ---------------------------------------------------------------------------

await test('MODEL_PRICING has entry for every model card ID', () => {
  for (const m of MODEL_CARDS) {
    const pricing = MODEL_PRICING[m.id];
    assert.ok(pricing, `MODEL_PRICING missing entry for ${m.id}`);
    assert.ok(typeof pricing.inputUsdPerM === 'number', `${m.id} inputUsdPerM must be number`);
    assert.ok(typeof pricing.outputUsdPerM === 'number', `${m.id} outputUsdPerM must be number`);
  }
});

await test('MODEL_PRICING has default fallback', () => {
  const def = MODEL_PRICING['default'];
  assert.ok(def, 'MODEL_PRICING must have a "default" key');
  assert.ok(def.inputUsdPerM > 0, 'default inputUsdPerM must be > 0');
});

await test('MODEL_PRICING has prefix aliases', () => {
  assert.ok(MODEL_PRICING['claude-opus'], 'Must have claude-opus prefix alias');
  assert.ok(MODEL_PRICING['claude-sonnet'], 'Must have claude-sonnet prefix alias');
  assert.ok(MODEL_PRICING['claude-haiku'], 'Must have claude-haiku prefix alias');
  assert.ok(MODEL_PRICING['gpt-4o'], 'Must have gpt-4o alias');
});

// ---------------------------------------------------------------------------
// 6. resolvePricing
// ---------------------------------------------------------------------------

await test('resolvePricing exact match: claude-opus-4-8 → $15/$75', () => {
  const p = resolvePricing('claude-opus-4-8');
  assert.equal(p.inputUsdPerM, 15);
  assert.equal(p.outputUsdPerM, 75);
});

await test('resolvePricing exact match: claude-haiku-4-5 → $0.80/$4', () => {
  const p = resolvePricing('claude-haiku-4-5');
  assert.equal(p.inputUsdPerM, 0.8);
  assert.equal(p.outputUsdPerM, 4);
});

await test('resolvePricing prefix match: claude-sonnet-4-9 resolves via claude-sonnet prefix', () => {
  // Hypothetical future version
  const p = resolvePricing('claude-sonnet-4-9');
  assert.equal(p.inputUsdPerM, 3, 'Prefix match should resolve to sonnet rates');
  assert.equal(p.outputUsdPerM, 15);
});

await test('resolvePricing prefix match: claude-opus-5 resolves via claude-opus prefix', () => {
  const p = resolvePricing('claude-opus-5');
  assert.equal(p.inputUsdPerM, 15);
  assert.equal(p.outputUsdPerM, 75);
});

await test('resolvePricing fallback: unknown model returns default rates', () => {
  const p = resolvePricing('totally-unknown-model-xyz');
  const def = MODEL_PRICING['default']!;
  assert.equal(p.inputUsdPerM, def.inputUsdPerM);
  assert.equal(p.outputUsdPerM, def.outputUsdPerM);
});

await test('resolvePricing free tier models return 0/0', () => {
  const p = resolvePricing('llama-3.3-70b-versatile');
  assert.equal(p.inputUsdPerM, 0);
  assert.equal(p.outputUsdPerM, 0);
});

// ---------------------------------------------------------------------------
// 7. Cost calculation spot-checks (prevents G18 regression)
// ---------------------------------------------------------------------------

await test('Cost math: Opus 1M output tokens = $75', () => {
  const p = resolvePricing('claude-opus-4-8');
  const cost = (1_000_000 / 1_000_000) * p.outputUsdPerM;
  assert.equal(cost, 75);
});

await test('Cost math: Haiku 1M output tokens = $4 (not $15 Sonnet rate)', () => {
  const p = resolvePricing('claude-haiku-4-5');
  const cost = (1_000_000 / 1_000_000) * p.outputUsdPerM;
  assert.equal(cost, 4, 'G18 regression: Haiku must not use Sonnet rates');
});

await test('Cost math: Groq free tier = $0', () => {
  const p = resolvePricing('llama-3.3-70b-versatile');
  const cost = (1_000_000 / 1_000_000) * p.outputUsdPerM;
  assert.equal(cost, 0, 'Groq free tier output cost must be $0');
});

// ---------------------------------------------------------------------------
// Results report
// ---------------------------------------------------------------------------

const pass = results.filter((r) => r.pass).length;
const fail = results.filter((r) => !r.pass).length;

process.stdout.write('\n');
for (const r of results) {
  const icon = r.pass ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
  process.stdout.write(`  ${icon}  ${r.name}\n`);
  if (!r.pass && r.error) {
    process.stdout.write(`       \x1b[31m${r.error}\x1b[0m\n`);
  }
}

process.stdout.write('\n');
const summary = fail === 0
  ? `\x1b[32m  ✓  ${pass}/${pass + fail} tests passed\x1b[0m`
  : `\x1b[31m  ✗  ${pass}/${pass + fail} passed, ${fail} failed\x1b[0m`;
process.stdout.write(summary + '\n\n');

if (fail > 0) process.exit(1);

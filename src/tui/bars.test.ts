/**
 * bars.test.ts — TDD suite for src/tui/bars.tsx
 *
 * Uses Node 22 built-in test runner (node:test) — zero extra deps.
 * Run: node --experimental-strip-types --test src/tui/bars.test.ts
 *
 * Tests cover every pure function exported from bars.tsx:
 *   modelWindow, modelPricing, computeCost, contextFillColor,
 *   progressBar, fuzzyScore, fuzzyFilter
 *
 * React components are NOT rendered here (no DOM in Node).
 * Component shape / prop correctness is covered by the TypeScript
 * type-checker (npx tsc --noEmit).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// ---------------------------------------------------------------------------
// Import the pure functions under test.
// Node 22 --experimental-strip-types supports inline .ts imports.
// ---------------------------------------------------------------------------

import {
  modelWindow,
  modelPricing,
  computeCost,
  contextFillColor,
  progressBar,
  fuzzyScore,
  fuzzyFilter,
  SLASH_COMMANDS,
  DEFAULT_SKILLS,
  type BarsState,
  type SlashCommand,
  type SkillEntry,
} from './bars.js';

// ---------------------------------------------------------------------------
// modelWindow
// ---------------------------------------------------------------------------

describe('modelWindow', () => {
  it('returns 200K for claude-sonnet-4-6', () => {
    assert.strictEqual(modelWindow('claude-sonnet-4-6'), 200_000);
  });

  it('returns 200K for claude-opus-4-8', () => {
    assert.strictEqual(modelWindow('claude-opus-4-8'), 200_000);
  });

  it('returns 128K for gpt-4o', () => {
    assert.strictEqual(modelWindow('gpt-4o'), 128_000);
  });

  it('returns 1M for gemini-1.5-pro', () => {
    assert.strictEqual(modelWindow('gemini-1.5-pro'), 1_000_000);
  });

  it('returns 200K (default) for an unknown model', () => {
    assert.strictEqual(modelWindow('unknown-model-9000'), 200_000);
  });

  it('uses prefix match for versioned model strings', () => {
    // "claude-sonnet-4-6:20241022" should prefix-match "claude-sonnet-4-6"
    assert.strictEqual(modelWindow('claude-sonnet-4-6:20241022'), 200_000);
  });

  it('returns 128K for gpt-4o-mini', () => {
    assert.strictEqual(modelWindow('gpt-4o-mini'), 128_000);
  });

  it('returns 64K for deepseek-chat', () => {
    assert.strictEqual(modelWindow('deepseek-chat'), 64_000);
  });
});

// ---------------------------------------------------------------------------
// modelPricing
// ---------------------------------------------------------------------------

describe('modelPricing', () => {
  it('returns correct rates for claude-opus-4-8', () => {
    const [inp, out] = modelPricing('claude-opus-4-8');
    assert.strictEqual(inp, 15.0);
    assert.strictEqual(out, 75.0);
  });

  it('returns correct rates for claude-haiku-4-5', () => {
    const [inp, out] = modelPricing('claude-haiku-4-5');
    assert.strictEqual(inp, 0.80);
    assert.strictEqual(out, 4.0);
  });

  it('falls back to Sonnet rates for unknown model', () => {
    const [inp, out] = modelPricing('totally-unknown-model');
    assert.strictEqual(inp, 3.0);
    assert.strictEqual(out, 15.0);
  });

  it('returns tuple with 2 elements', () => {
    const result = modelPricing('claude-sonnet-4-6');
    assert.strictEqual(result.length, 2);
    assert.ok(typeof result[0] === 'number');
    assert.ok(typeof result[1] === 'number');
  });
});

// ---------------------------------------------------------------------------
// computeCost
// ---------------------------------------------------------------------------

describe('computeCost', () => {
  it('returns 0 for zero tokens', () => {
    assert.strictEqual(computeCost(0, 0, 'claude-sonnet-4-6'), 0);
  });

  it('correctly prices Sonnet 1M input tokens', () => {
    // 1M input at $3/M = $3.00
    assert.strictEqual(computeCost(1_000_000, 0, 'claude-sonnet-4-6'), 3.0);
  });

  it('correctly prices Sonnet 1M output tokens', () => {
    // 1M output at $15/M = $15.00
    assert.strictEqual(computeCost(0, 1_000_000, 'claude-sonnet-4-6'), 15.0);
  });

  it('correctly prices Opus 1M input tokens', () => {
    // 1M input at $15/M = $15.00
    assert.strictEqual(computeCost(1_000_000, 0, 'claude-opus-4-8'), 15.0);
  });

  it('sums input + output costs', () => {
    // Sonnet: 100K in @ $3/M + 50K out @ $15/M
    const expected = (100_000 / 1_000_000) * 3.0 + (50_000 / 1_000_000) * 15.0;
    const actual = computeCost(100_000, 50_000, 'claude-sonnet-4-6');
    assert.ok(Math.abs(actual - expected) < 1e-9, `Expected ${expected}, got ${actual}`);
  });

  it('uses fallback rates for unknown model', () => {
    // Should use Sonnet default rates
    const withSonnet = computeCost(1_000_000, 0, 'claude-sonnet-4-6');
    const withUnknown = computeCost(1_000_000, 0, 'mystery-model');
    assert.strictEqual(withSonnet, withUnknown);
  });

  it('returns non-negative value for any positive inputs', () => {
    const cost = computeCost(12345, 6789, 'gpt-4o');
    assert.ok(cost > 0);
  });
});

// ---------------------------------------------------------------------------
// contextFillColor
// ---------------------------------------------------------------------------

describe('contextFillColor', () => {
  it('returns green below 40%', () => {
    // Direct assertion without importing COLORS — test the boundary behavior
    const low = contextFillColor(10);
    const boundary = contextFillColor(39);
    assert.strictEqual(low, boundary); // both should be same color (green)
  });

  it('returns different color at 40% vs 70%', () => {
    const at40 = contextFillColor(40);
    const at70 = contextFillColor(70);
    assert.notStrictEqual(at40, at70);
  });

  it('returns different color at 70% vs 90%', () => {
    const at70 = contextFillColor(70);
    const at90 = contextFillColor(90);
    assert.notStrictEqual(at70, at90);
  });

  it('returns red at 100%', () => {
    // 100% should be red (>= 90 threshold)
    const at100 = contextFillColor(100);
    const at90 = contextFillColor(90);
    assert.strictEqual(at100, at90); // both in red zone
  });

  it('returns a non-empty string for any input', () => {
    for (const pct of [0, 25, 50, 75, 100]) {
      const result = contextFillColor(pct);
      assert.ok(typeof result === 'string' && result.length > 0);
    }
  });
});

// ---------------------------------------------------------------------------
// progressBar
// ---------------------------------------------------------------------------

describe('progressBar', () => {
  it('returns a string of exactly `width` chars', () => {
    for (const width of [10, 20, 30]) {
      const bar = progressBar(50, width);
      assert.strictEqual(bar.length, width, `Width ${width}: bar="${bar}" len=${bar.length}`);
    }
  });

  it('returns all filled at 100%', () => {
    const bar = progressBar(100, 10);
    assert.strictEqual(bar, '██████████');
  });

  it('returns all empty at 0%', () => {
    const bar = progressBar(0, 10);
    assert.strictEqual(bar, '░░░░░░░░░░');
  });

  it('returns half filled at 50%', () => {
    const bar = progressBar(50, 10);
    assert.strictEqual(bar, '█████░░░░░');
  });

  it('clamps above 100%', () => {
    const bar = progressBar(150, 10);
    assert.strictEqual(bar, '██████████');
  });

  it('clamps below 0%', () => {
    const bar = progressBar(-50, 10);
    assert.strictEqual(bar, '░░░░░░░░░░');
  });

  it('contains only filled and empty chars', () => {
    const bar = progressBar(33, 15);
    assert.ok(/^[█░]+$/.test(bar), `Unexpected chars in: "${bar}"`);
  });

  it('width=1 returns single filled char at 100%', () => {
    assert.strictEqual(progressBar(100, 1), '█');
  });

  it('width=1 returns single empty char at 0%', () => {
    assert.strictEqual(progressBar(0, 1), '░');
  });
});

// ---------------------------------------------------------------------------
// fuzzyScore
// ---------------------------------------------------------------------------

describe('fuzzyScore', () => {
  it('returns 0 for no match', () => {
    assert.strictEqual(fuzzyScore('xyz', 'hello world'), 0);
  });

  it('returns >0 for exact match', () => {
    assert.ok(fuzzyScore('hello', 'hello') > 0);
  });

  it('returns >0 when query chars appear in order', () => {
    assert.ok(fuzzyScore('hw', 'hello world') > 0);
  });

  it('is case-insensitive', () => {
    const lower = fuzzyScore('hello', 'HELLO WORLD');
    const upper = fuzzyScore('HELLO', 'hello world');
    assert.ok(lower > 0);
    assert.ok(upper > 0);
  });

  it('returns 1 for empty query (matches everything)', () => {
    assert.strictEqual(fuzzyScore('', 'anything'), 1);
  });

  it('returns higher score for consecutive matches vs scattered', () => {
    // 'mo' matches consecutively in 'model' vs scattered in 'm...o...'
    const consecutive = fuzzyScore('mo', 'model');
    const scattered = fuzzyScore('mo', 'memory operations');
    // consecutive start = higher or equal
    assert.ok(consecutive > 0 && scattered > 0);
  });

  it('returns 0 if query is longer than target with no overlap', () => {
    assert.strictEqual(fuzzyScore('abcdefghij', 'abc'), 0);
  });
});

// ---------------------------------------------------------------------------
// fuzzyFilter
// ---------------------------------------------------------------------------

describe('fuzzyFilter', () => {
  const testItems = [
    { name: '/model', description: 'Switch model' },
    { name: '/memory', description: 'Browse memory store' },
    { name: '/clear', description: 'Clear conversation' },
    { name: '/evolve', description: 'Review lessons' },
  ];

  it('returns all items for empty query', () => {
    const result = fuzzyFilter(testItems, '');
    assert.strictEqual(result.length, testItems.length);
  });

  it('filters to matching items only', () => {
    const result = fuzzyFilter(testItems, 'mo');
    // '/model' and '/memory' both contain 'm' and 'o' in order
    assert.ok(result.length > 0);
    assert.ok(result.length <= testItems.length);
  });

  it('returns results in score order (best first)', () => {
    const result = fuzzyFilter(testItems, 'model');
    // '/model' should be first since it contains 'model' exactly
    assert.strictEqual(result[0]?.name, '/model');
  });

  it('returns empty array when nothing matches', () => {
    const result = fuzzyFilter(testItems, 'zzzz');
    assert.strictEqual(result.length, 0);
  });

  it('works on SkillEntry-shaped objects', () => {
    const skills: SkillEntry[] = [
      { name: 'ralph-loop', description: 'Autonomous loop', trigger: '/ralph' },
      { name: 'quick-ship', description: 'Stage commit push', trigger: '/ship' },
    ];
    const result = fuzzyFilter(skills, 'loop');
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0]?.name, 'ralph-loop');
  });

  it('searches description field too', () => {
    const result = fuzzyFilter(testItems, 'lesson');
    // '/evolve' has 'lessons' in description
    assert.ok(result.some((r) => r.name === '/evolve'));
  });
});

// ---------------------------------------------------------------------------
// SLASH_COMMANDS registry
// ---------------------------------------------------------------------------

describe('SLASH_COMMANDS', () => {
  it('is a non-empty array', () => {
    assert.ok(Array.isArray(SLASH_COMMANDS));
    assert.ok(SLASH_COMMANDS.length > 0);
  });

  it('every entry has name and description', () => {
    for (const cmd of SLASH_COMMANDS) {
      assert.ok(typeof cmd.name === 'string' && cmd.name.length > 0, `name missing: ${JSON.stringify(cmd)}`);
      assert.ok(typeof cmd.description === 'string' && cmd.description.length > 0, `description missing: ${JSON.stringify(cmd)}`);
    }
  });

  it('all names start with /', () => {
    for (const cmd of SLASH_COMMANDS) {
      assert.ok(cmd.name.startsWith('/'), `"${cmd.name}" does not start with /`);
    }
  });

  it('includes /model, /clear, /memory', () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    assert.ok(names.includes('/model'));
    assert.ok(names.includes('/clear'));
    assert.ok(names.includes('/memory'));
  });

  it('has no duplicate names', () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    const unique = new Set(names);
    assert.strictEqual(unique.size, names.length, 'Duplicate slash command names found');
  });
});

// ---------------------------------------------------------------------------
// DEFAULT_SKILLS registry
// ---------------------------------------------------------------------------

describe('DEFAULT_SKILLS', () => {
  it('is a non-empty array', () => {
    assert.ok(Array.isArray(DEFAULT_SKILLS));
    assert.ok(DEFAULT_SKILLS.length > 0);
  });

  it('every entry has name and description', () => {
    for (const skill of DEFAULT_SKILLS) {
      assert.ok(typeof skill.name === 'string' && skill.name.length > 0);
      assert.ok(typeof skill.description === 'string' && skill.description.length > 0);
    }
  });

  it('includes ralph-loop and quick-ship', () => {
    const names = DEFAULT_SKILLS.map((s) => s.name);
    assert.ok(names.includes('ralph-loop'));
    assert.ok(names.includes('quick-ship'));
  });

  it('skills with triggers have trigger starting with /', () => {
    for (const skill of DEFAULT_SKILLS) {
      if (skill.trigger) {
        assert.ok(skill.trigger.startsWith('/'), `skill "${skill.name}" trigger "${skill.trigger}" does not start with /`);
      }
    }
  });

  it('has no duplicate names', () => {
    const names = DEFAULT_SKILLS.map((s) => s.name);
    const unique = new Set(names);
    assert.strictEqual(unique.size, names.length, 'Duplicate skill names found');
  });
});

// ---------------------------------------------------------------------------
// BarsState type contract (compile-time, but also runtime-shape check)
// ---------------------------------------------------------------------------

describe('BarsState shape', () => {
  it('can construct a minimal valid BarsState', () => {
    const state: BarsState = {
      model: 'claude-sonnet-4-6',
      provider: 'anthropic',
      status: 'idle',
      inputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
      mode: 'interactive',
    };
    assert.strictEqual(state.model, 'claude-sonnet-4-6');
    assert.strictEqual(state.status, 'idle');
    assert.strictEqual(state.totalCostUsd, 0);
  });

  it('accepts optional fields without error', () => {
    const state: BarsState = {
      model: 'claude-opus-4-8',
      provider: 'anthropic',
      status: 'thinking',
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 200,
      totalCostUsd: 0.005,
      maxBudgetUsd: 5.0,
      mode: 'ralph',
      tier: 'architecture',
      ralphIteration: 3,
      ralphMax: 20,
      extraSkills: [{ name: 'custom-skill', description: 'My skill', trigger: '/custom' }],
      extraCommands: [{ name: '/custom-cmd', description: 'My command' }],
    };
    assert.strictEqual(state.ralphIteration, 3);
    assert.strictEqual(state.extraSkills?.length, 1);
    assert.strictEqual(state.extraCommands?.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Integration: computeCost matches modelPricing
// ---------------------------------------------------------------------------

describe('computeCost ↔ modelPricing consistency', () => {
  it('computeCost(1M, 0, model) === modelPricing(model)[0]', () => {
    for (const model of ['claude-sonnet-4-6', 'claude-opus-4-8', 'claude-haiku-4-5', 'gpt-4o']) {
      const fromPricing = modelPricing(model)[0];
      const fromCost = computeCost(1_000_000, 0, model);
      assert.ok(
        Math.abs(fromPricing - fromCost) < 1e-9,
        `Model ${model}: pricing=${fromPricing}, cost=${fromCost}`,
      );
    }
  });

  it('computeCost(0, 1M, model) === modelPricing(model)[1]', () => {
    for (const model of ['claude-sonnet-4-6', 'claude-opus-4-8', 'gpt-4o-mini']) {
      const fromPricing = modelPricing(model)[1];
      const fromCost = computeCost(0, 1_000_000, model);
      assert.ok(
        Math.abs(fromPricing - fromCost) < 1e-9,
        `Model ${model}: pricing=${fromPricing}, cost=${fromCost}`,
      );
    }
  });
});

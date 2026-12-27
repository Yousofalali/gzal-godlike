/**
 * gzal tiers — unit tests.
 * Runner: node --test (Node 22 built-in test runner, no deps).
 *
 * Run: node --loader tsx --test src/tiers/index.test.ts
 * Or:  npx tsx --test src/tiers/index.test.ts
 *
 * Tests cover:
 *   - TIER_RANK ordering (free < pro < max < godlike)
 *   - resolveTier: env > sovereign file > config > default
 *   - TierGuard.check: free feature allowed on all tiers
 *   - TierGuard.check: godlike-only feature denied on free/pro/max
 *   - TierGuard.check: unknown feature allowed (future-compatible)
 *   - TierGuard.assert: throws EntitlementError on locked feature
 *   - TierGuard.unlockedFeatures / lockedFeatures counts
 *   - TierGuard.maxLanes / maxBudgetUsd per tier
 *   - TierGuard.isSovereign: only godlike returns true
 *   - EntitlementError shape (featureId, requiredTier, currentTier)
 *   - renderTierOutput: contains tier name, unlocked/locked counts (no ANSI)
 *   - getTierGuard singleton + resetTierGuard
 *   - MAX_LANES[godlike] is Infinity
 *   - FEATURE_REGISTRY has no duplicate IDs
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  TIER_RANK,
  MAX_LANES,
  MAX_BUDGET_USD,
  FEATURE_REGISTRY,
  TierGuard,
  EntitlementError,
  resolveTier,
  renderTierOutput,
  getTierGuard,
  resetTierGuard,
  sovereignMarkerPath,
  type GzalTier,
} from './index.js';

import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Save + restore GZAL_TIER between tests that mutate process.env. */
function withEnv(key: string, value: string | undefined, fn: () => void): void {
  const original = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  try {
    fn();
  } finally {
    if (original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = original;
    }
  }
}

// ---------------------------------------------------------------------------
// TIER_RANK ordering
// ---------------------------------------------------------------------------

describe('TIER_RANK ordering', () => {
  test('free < pro < max < godlike', () => {
    assert.ok(TIER_RANK.free < TIER_RANK.pro);
    assert.ok(TIER_RANK.pro < TIER_RANK.max);
    assert.ok(TIER_RANK.max < TIER_RANK.godlike);
  });

  test('free rank is 0', () => {
    assert.equal(TIER_RANK.free, 0);
  });

  test('godlike rank is 3', () => {
    assert.equal(TIER_RANK.godlike, 3);
  });
});

// ---------------------------------------------------------------------------
// FEATURE_REGISTRY integrity
// ---------------------------------------------------------------------------

describe('FEATURE_REGISTRY', () => {
  test('no duplicate IDs', () => {
    const ids = FEATURE_REGISTRY.map((f) => f.id);
    const unique = new Set(ids);
    assert.equal(unique.size, ids.length, `Duplicate IDs found: ${ids.filter((id, i) => ids.indexOf(id) !== i).join(', ')}`);
  });

  test('every entry has minTier that is a valid GzalTier', () => {
    const valid = new Set<string>(['free', 'pro', 'max', 'godlike']);
    for (const f of FEATURE_REGISTRY) {
      assert.ok(valid.has(f.minTier), `Feature ${f.id} has invalid minTier: ${f.minTier}`);
    }
  });

  test('at least one free, pro, max, godlike feature each', () => {
    const tiers = FEATURE_REGISTRY.map((f) => f.minTier);
    assert.ok(tiers.includes('free'));
    assert.ok(tiers.includes('pro'));
    assert.ok(tiers.includes('max'));
    assert.ok(tiers.includes('godlike'));
  });

  test('cmd:tier is free', () => {
    const f = FEATURE_REGISTRY.find((x) => x.id === 'cmd:tier');
    assert.ok(f, 'cmd:tier must be in registry');
    assert.equal(f!.minTier, 'free');
  });

  test('cmd:steadywrk requires godlike', () => {
    const f = FEATURE_REGISTRY.find((x) => x.id === 'cmd:steadywrk');
    assert.ok(f, 'cmd:steadywrk must be in registry');
    assert.equal(f!.minTier, 'godlike');
  });
});

// ---------------------------------------------------------------------------
// resolveTier
// ---------------------------------------------------------------------------

describe('resolveTier', () => {
  beforeEach(() => resetTierGuard());
  afterEach(() => resetTierGuard());

  test('default is free when no env or config', () => {
    withEnv('GZAL_TIER', undefined, () => {
      const tier = resolveTier();
      assert.equal(tier, 'free');
    });
  });

  test('GZAL_TIER=godlike wins over config', () => {
    withEnv('GZAL_TIER', 'godlike', () => {
      const tier = resolveTier('free');
      assert.equal(tier, 'godlike');
    });
  });

  test('GZAL_TIER=pro wins over config=free', () => {
    withEnv('GZAL_TIER', 'pro', () => {
      const tier = resolveTier('free');
      assert.equal(tier, 'pro');
    });
  });

  test('GZAL_TIER is case-insensitive (GODLIKE → godlike)', () => {
    withEnv('GZAL_TIER', 'GODLIKE', () => {
      const tier = resolveTier();
      assert.equal(tier, 'godlike');
    });
  });

  test('invalid GZAL_TIER falls through to config', () => {
    withEnv('GZAL_TIER', 'platinum', () => {
      const tier = resolveTier('max');
      assert.equal(tier, 'max');
    });
  });

  test('config tier=max is respected when no env override', () => {
    withEnv('GZAL_TIER', undefined, () => {
      const tier = resolveTier('max');
      // Only resolves to 'max' if sovereign file doesn't exist
      if (!existsSync(sovereignMarkerPath())) {
        assert.equal(tier, 'max');
      }
    });
  });
});

// ---------------------------------------------------------------------------
// TierGuard — check
// ---------------------------------------------------------------------------

describe('TierGuard.check', () => {
  test('free feature allowed on free tier', () => {
    const g = new TierGuard('free');
    const result = g.check('cmd:run');
    assert.equal(result.allowed, true);
  });

  test('free feature allowed on godlike tier', () => {
    const g = new TierGuard('godlike');
    const result = g.check('cmd:run');
    assert.equal(result.allowed, true);
  });

  test('pro feature denied on free tier', () => {
    const g = new TierGuard('free');
    const result = g.check('cmd:loop');
    assert.equal(result.allowed, false);
    if (!result.allowed) {
      assert.equal(result.requiredTier, 'pro');
      assert.equal(result.currentTier, 'free');
    }
  });

  test('pro feature allowed on pro tier', () => {
    const g = new TierGuard('pro');
    const result = g.check('cmd:loop');
    assert.equal(result.allowed, true);
  });

  test('pro feature allowed on max tier', () => {
    const g = new TierGuard('max');
    const result = g.check('cmd:loop');
    assert.equal(result.allowed, true);
  });

  test('godlike feature denied on max tier', () => {
    const g = new TierGuard('max');
    const result = g.check('cmd:steadywrk');
    assert.equal(result.allowed, false);
    if (!result.allowed) {
      assert.equal(result.requiredTier, 'godlike');
      assert.equal(result.currentTier, 'max');
    }
  });

  test('godlike feature allowed on godlike tier', () => {
    const g = new TierGuard('godlike');
    const result = g.check('cmd:steadywrk');
    assert.equal(result.allowed, true);
  });

  test('unknown feature ID returns allowed (future-compatible)', () => {
    const g = new TierGuard('free');
    const result = g.check('nonexistent:feature:xyz');
    assert.equal(result.allowed, true);
  });

  test('parallel:unlimited denied on pro', () => {
    const g = new TierGuard('pro');
    const result = g.check('parallel:unlimited');
    assert.equal(result.allowed, false);
  });

  test('parallel:unlimited allowed on godlike', () => {
    const g = new TierGuard('godlike');
    const result = g.check('parallel:unlimited');
    assert.equal(result.allowed, true);
  });
});

// ---------------------------------------------------------------------------
// TierGuard — assert + EntitlementError
// ---------------------------------------------------------------------------

describe('TierGuard.assert', () => {
  test('does not throw for unlocked feature', () => {
    const g = new TierGuard('pro');
    assert.doesNotThrow(() => g.assert('cmd:run'));
  });

  test('throws EntitlementError for locked feature', () => {
    const g = new TierGuard('free');
    assert.throws(
      () => g.assert('cmd:loop'),
      (err) => err instanceof EntitlementError,
    );
  });

  test('EntitlementError has correct featureId', () => {
    const g = new TierGuard('free');
    try {
      g.assert('cmd:loop');
      assert.fail('should have thrown');
    } catch (err) {
      assert.ok(err instanceof EntitlementError);
      assert.equal(err.featureId, 'cmd:loop');
    }
  });

  test('EntitlementError has correct requiredTier', () => {
    const g = new TierGuard('free');
    try {
      g.assert('cmd:loop');
    } catch (err) {
      assert.ok(err instanceof EntitlementError);
      assert.equal(err.requiredTier, 'pro');
    }
  });

  test('EntitlementError has correct currentTier', () => {
    const g = new TierGuard('free');
    try {
      g.assert('cmd:loop');
    } catch (err) {
      assert.ok(err instanceof EntitlementError);
      assert.equal(err.currentTier, 'free');
    }
  });

  test('EntitlementError message contains upgrade hint', () => {
    const g = new TierGuard('free');
    try {
      g.assert('cmd:steadywrk');
    } catch (err) {
      assert.ok(err instanceof EntitlementError);
      assert.ok(err.message.includes('sovereign') || err.message.includes('godlike'));
    }
  });
});

// ---------------------------------------------------------------------------
// TierGuard — unlockedFeatures / lockedFeatures
// ---------------------------------------------------------------------------

describe('TierGuard feature lists', () => {
  test('godlike unlocks ALL features', () => {
    const g = new TierGuard('godlike');
    assert.equal(g.lockedFeatures().length, 0);
    assert.equal(g.unlockedFeatures().length, FEATURE_REGISTRY.length);
  });

  test('free locks at least the godlike features', () => {
    const g = new TierGuard('free');
    const godlikeFeatures = FEATURE_REGISTRY.filter((f) => f.minTier === 'godlike');
    const locked = g.lockedFeatures();
    for (const f of godlikeFeatures) {
      assert.ok(
        locked.some((l) => l.id === f.id),
        `Expected ${f.id} to be locked on free tier`,
      );
    }
  });

  test('unlocked + locked = total', () => {
    for (const tier of ['free', 'pro', 'max', 'godlike'] as GzalTier[]) {
      const g = new TierGuard(tier);
      assert.equal(
        g.unlockedFeatures().length + g.lockedFeatures().length,
        FEATURE_REGISTRY.length,
        `Tier ${tier}: unlocked + locked !== total`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// TierGuard — maxLanes / maxBudgetUsd
// ---------------------------------------------------------------------------

describe('TierGuard resource limits', () => {
  test('free maxLanes is 1', () => {
    assert.equal(new TierGuard('free').maxLanes(), 1);
  });

  test('pro maxLanes is 4', () => {
    assert.equal(new TierGuard('pro').maxLanes(), 4);
  });

  test('max maxLanes is 16', () => {
    assert.equal(new TierGuard('max').maxLanes(), 16);
  });

  test('godlike maxLanes is Infinity', () => {
    assert.equal(new TierGuard('godlike').maxLanes(), Infinity);
    assert.equal(MAX_LANES.godlike, Infinity);
  });

  test('free maxBudgetUsd is 5', () => {
    assert.equal(new TierGuard('free').maxBudgetUsd(), 5);
  });

  test('pro maxBudgetUsd is 50', () => {
    assert.equal(new TierGuard('pro').maxBudgetUsd(), 50);
  });

  test('max maxBudgetUsd is Infinity', () => {
    assert.equal(new TierGuard('max').maxBudgetUsd(), Infinity);
  });

  test('godlike maxBudgetUsd is Infinity', () => {
    assert.equal(new TierGuard('godlike').maxBudgetUsd(), Infinity);
  });
});

// ---------------------------------------------------------------------------
// TierGuard — isSovereign
// ---------------------------------------------------------------------------

describe('TierGuard.isSovereign', () => {
  test('only godlike returns true', () => {
    assert.equal(new TierGuard('godlike').isSovereign(), true);
    assert.equal(new TierGuard('max').isSovereign(), false);
    assert.equal(new TierGuard('pro').isSovereign(), false);
    assert.equal(new TierGuard('free').isSovereign(), false);
  });
});

// ---------------------------------------------------------------------------
// renderTierOutput
// ---------------------------------------------------------------------------

describe('renderTierOutput', () => {
  test('output contains tier name in uppercase', () => {
    const out = renderTierOutput('pro', false);
    assert.ok(out.includes('PRO'), `Expected 'PRO' in: ${out.slice(0, 200)}`);
  });

  test('godlike output contains GODLIKE', () => {
    const out = renderTierOutput('godlike', false);
    assert.ok(out.includes('GODLIKE'));
  });

  test('godlike output mentions sovereign', () => {
    const out = renderTierOutput('godlike', false);
    assert.ok(out.toLowerCase().includes('sovereign'));
  });

  test('free output contains locked count > 0', () => {
    const out = renderTierOutput('free', false);
    // Should have "N locked" where N > 0
    const match = out.match(/(\d+) locked/);
    assert.ok(match, 'Expected locked count in output');
    const lockedCount = parseInt(match![1]!, 10);
    assert.ok(lockedCount > 0, `Expected locked > 0, got ${lockedCount}`);
  });

  test('godlike output has 0 locked', () => {
    const out = renderTierOutput('godlike', false);
    const match = out.match(/(\d+) locked/);
    assert.ok(match);
    assert.equal(parseInt(match![1]!, 10), 0);
  });

  test('free output shows upgrade hint to pro', () => {
    const out = renderTierOutput('free', false);
    assert.ok(out.includes('pro'), `Expected 'pro' upgrade hint in: ${out.slice(0, 300)}`);
  });

  test('output contains category headers', () => {
    const out = renderTierOutput('godlike', false);
    assert.ok(out.toUpperCase().includes('COMMANDS'));
    assert.ok(out.toUpperCase().includes('TOOLS'));
    assert.ok(out.toUpperCase().includes('MODELS'));
  });

  test('total in output matches FEATURE_REGISTRY length', () => {
    const out = renderTierOutput('free', false);
    const total = FEATURE_REGISTRY.length;
    assert.ok(out.includes(String(total)), `Expected total count ${total} in output`);
  });
});

// ---------------------------------------------------------------------------
// getTierGuard singleton
// ---------------------------------------------------------------------------

describe('getTierGuard singleton', () => {
  beforeEach(() => resetTierGuard());
  afterEach(() => resetTierGuard());

  test('returns same instance on repeated calls', () => {
    withEnv('GZAL_TIER', 'pro', () => {
      const g1 = getTierGuard();
      const g2 = getTierGuard();
      assert.strictEqual(g1, g2);
    });
  });

  test('configTier used on first call only', () => {
    withEnv('GZAL_TIER', undefined, () => {
      if (existsSync(sovereignMarkerPath())) return; // skip if sovereign file exists
      const g = getTierGuard('max');
      assert.equal(g.tier, 'max');
    });
  });

  test('resetTierGuard allows re-init with different tier', () => {
    withEnv('GZAL_TIER', undefined, () => {
      if (existsSync(sovereignMarkerPath())) return;
      getTierGuard('pro');
      resetTierGuard();
      const g2 = getTierGuard('free');
      assert.equal(g2.tier, 'free');
    });
  });
});

// ---------------------------------------------------------------------------
// Sovereign marker file (real fs — only if no sovereign file already exists)
// ---------------------------------------------------------------------------

describe('sovereign marker file', () => {
  const markerPath = sovereignMarkerPath();
  let createdMarker = false;

  beforeEach(() => {
    resetTierGuard();
    // Only create the marker if it doesn't already exist (V local = skip)
    if (!existsSync(markerPath)) {
      const dir = dirname(markerPath);
      mkdirSync(dir, { recursive: true });
      writeFileSync(markerPath, 'sovereign\n', 'utf-8');
      createdMarker = true;
    }
  });

  afterEach(() => {
    resetTierGuard();
    if (createdMarker && existsSync(markerPath)) {
      rmSync(markerPath);
      createdMarker = false;
    }
  });

  test('sovereign file resolves tier to godlike', () => {
    withEnv('GZAL_TIER', undefined, () => {
      const tier = resolveTier();
      assert.equal(tier, 'godlike');
    });
  });

  test('sovereign file gives godlike over config=free', () => {
    withEnv('GZAL_TIER', undefined, () => {
      const tier = resolveTier('free');
      assert.equal(tier, 'godlike');
    });
  });
});

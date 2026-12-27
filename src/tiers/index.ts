/**
 * gzal Tiers — tiered access (1000x ladder: free → pro → max → GODLIKE).
 *
 * Sovereign marker detection (highest-to-lowest priority):
 *   1. GZAL_TIER=godlike (env)
 *   2. ~/.gzal/sovereign (file exists)
 *   3. gzal.config.json tier field
 *   4. default → 'free'
 *
 * The feature-gating registry is a pure data structure — no side-effects.
 * TierGuard wraps it with entitlement checks.
 *
 * "gzal-for-V differs from gzal-for-everyone."
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ---------------------------------------------------------------------------
// Tier identifiers
// ---------------------------------------------------------------------------

export type GzalTier = 'free' | 'pro' | 'max' | 'godlike';

/**
 * Numeric rank — used for >= comparisons (is tier X at least pro?).
 */
export const TIER_RANK: Record<GzalTier, number> = {
  free:    0,
  pro:     1,
  max:     2,
  godlike: 3,
} as const;

// ---------------------------------------------------------------------------
// Feature registry
// ---------------------------------------------------------------------------

/**
 * A gzal feature gate entry.
 * `minTier` = minimum tier required.
 * `description` = shown in `gzal tier` unlock matrix.
 */
export interface FeatureGate {
  readonly id: string;
  readonly minTier: GzalTier;
  readonly description: string;
  /** Feature category for grouped display. */
  readonly category: 'commands' | 'tools' | 'models' | 'modes' | 'parallelism' | 'access';
}

/**
 * The canonical feature registry.
 * Every capability that differs by tier is listed here.
 * DO NOT gate: core read/write/bash tools (always available on any tier).
 */
export const FEATURE_REGISTRY: readonly FeatureGate[] = [
  // --- commands ---
  { id: 'cmd:run',          minTier: 'free',    category: 'commands',     description: 'gzal run <task> — headless one-shot' },
  { id: 'cmd:tui',          minTier: 'free',    category: 'commands',     description: 'gzal tui — Ink terminal dashboard' },
  { id: 'cmd:status',       minTier: 'free',    category: 'commands',     description: 'gzal status — live health check' },
  { id: 'cmd:memory',       minTier: 'free',    category: 'commands',     description: 'gzal memory — store management' },
  { id: 'cmd:loop',         minTier: 'pro',     category: 'commands',     description: 'gzal loop — autonomous PROMPT.md loop' },
  { id: 'cmd:dispatch',     minTier: 'pro',     category: 'commands',     description: 'gzal dispatch — parallel worktree lanes' },
  { id: 'cmd:evolve',       minTier: 'max',     category: 'commands',     description: 'gzal evolve — self-evolution ingestion' },
  { id: 'cmd:serve',        minTier: 'max',     category: 'commands',     description: 'gzal serve — HTTP REST+SSE API server' },
  { id: 'cmd:steadywrk',    minTier: 'godlike', category: 'commands',     description: 'gzal steadywrk — SteadyWrk brain control plane' },
  { id: 'cmd:tier',         minTier: 'free',    category: 'commands',     description: 'gzal tier — show current tier + unlock matrix' },

  // --- tools ---
  { id: 'tool:read',        minTier: 'free',    category: 'tools',        description: 'read_file — file read with offset/limit' },
  { id: 'tool:write',       minTier: 'free',    category: 'tools',        description: 'write_file — create/overwrite files' },
  { id: 'tool:edit',        minTier: 'free',    category: 'tools',        description: 'edit_file — surgical old→new string replace' },
  { id: 'tool:bash',        minTier: 'free',    category: 'tools',        description: 'bash — shell execution (scoped allow-list)' },
  { id: 'tool:glob',        minTier: 'free',    category: 'tools',        description: 'glob — pattern file matching' },
  { id: 'tool:grep',        minTier: 'free',    category: 'tools',        description: 'grep — regex content search' },
  { id: 'tool:webfetch',    minTier: 'pro',     category: 'tools',        description: 'WebFetch — fetch URL contents' },
  { id: 'tool:websearch',   minTier: 'pro',     category: 'tools',        description: 'WebSearch — web search query' },
  { id: 'tool:todo',        minTier: 'pro',     category: 'tools',        description: 'TodoRead/TodoWrite — session task list' },
  { id: 'tool:mcp',         minTier: 'max',     category: 'tools',        description: 'MCP proxy — any connected MCP server tool' },
  { id: 'tool:task',        minTier: 'max',     category: 'tools',        description: 'Task/Agent — spawn sub-agent with own context' },

  // --- models ---
  { id: 'model:haiku',      minTier: 'free',    category: 'models',       description: 'claude-haiku-4-5 (guard + research)' },
  { id: 'model:sonnet',     minTier: 'free',    category: 'models',       description: 'claude-sonnet-4-6 (implement + auto)' },
  { id: 'model:opus',       minTier: 'pro',     category: 'models',       description: 'claude-opus-4-8 (architecture)' },
  { id: 'model:openai',     minTier: 'pro',     category: 'models',       description: 'OpenAI GPT-4o / GPT-4o-mini' },
  { id: 'model:openrouter', minTier: 'pro',     category: 'models',       description: 'OpenRouter multi-provider routing' },
  { id: 'model:ollama',     minTier: 'pro',     category: 'models',       description: 'Ollama local model inference' },
  { id: 'model:any',        minTier: 'godlike', category: 'models',       description: 'Unrestricted model selection — all providers' },

  // --- modes ---
  { id: 'mode:interactive', minTier: 'free',    category: 'modes',        description: 'interactive TUI REPL mode' },
  { id: 'mode:headless',    minTier: 'free',    category: 'modes',        description: 'headless CI / scripted mode' },
  { id: 'mode:ralph',       minTier: 'pro',     category: 'modes',        description: 'ralph autonomous loop mode' },
  { id: 'mode:logicizer',   minTier: 'max',     category: 'modes',        description: 'Logicizer extended-reasoning mode' },
  { id: 'mode:dryrun',      minTier: 'free',    category: 'modes',        description: '--dry-run safe preview mode' },
  { id: 'mode:godlike',     minTier: 'godlike', category: 'modes',        description: 'GODLIKE sovereign mode — all limits lifted' },

  // --- parallelism ---
  { id: 'parallel:lanes:1',  minTier: 'free',    category: 'parallelism',  description: 'max 1 dispatch lane (single-threaded)' },
  { id: 'parallel:lanes:4',  minTier: 'pro',     category: 'parallelism',  description: 'up to 4 dispatch lanes' },
  { id: 'parallel:lanes:16', minTier: 'max',     category: 'parallelism',  description: 'up to 16 dispatch lanes' },
  { id: 'parallel:unlimited', minTier: 'godlike', category: 'parallelism', description: 'unlimited parallel lanes — swarm scale' },

  // --- access ---
  { id: 'access:sessions',  minTier: 'free',    category: 'access',       description: 'session storage + replay' },
  { id: 'access:budget:5',  minTier: 'free',    category: 'access',       description: '$5 max budget cap' },
  { id: 'access:budget:50', minTier: 'pro',     category: 'access',       description: '$50 max budget cap' },
  { id: 'access:budget:unlimited', minTier: 'max', category: 'access',    description: 'unlimited budget' },
  { id: 'access:sovereign', minTier: 'godlike', category: 'access',       description: 'sovereign identity — ~/.gzal/sovereign marker' },
] as const;

// ---------------------------------------------------------------------------
// Max dispatch lanes per tier
// ---------------------------------------------------------------------------

export const MAX_LANES: Record<GzalTier, number> = {
  free:    1,
  pro:     4,
  max:     16,
  godlike: Infinity,
} as const;

// ---------------------------------------------------------------------------
// Max budget per tier (USD)
// ---------------------------------------------------------------------------

export const MAX_BUDGET_USD: Record<GzalTier, number> = {
  free:    5,
  pro:     50,
  max:     Infinity,
  godlike: Infinity,
} as const;

// ---------------------------------------------------------------------------
// Sovereign marker detection
// ---------------------------------------------------------------------------

/**
 * Detect the sovereign marker file path.
 * Exported for testing.
 */
export function sovereignMarkerPath(): string {
  return join(homedir(), '.gzal', 'sovereign');
}

/**
 * Resolve the current tier using the priority chain:
 *   GZAL_TIER env → ~/.gzal/sovereign file → configTier → 'free'
 *
 * @param configTier  Optional tier from gzal.config.json
 */
export function resolveTier(configTier?: string): GzalTier {
  // 1. GZAL_TIER env override (highest priority)
  const envTier = process.env['GZAL_TIER']?.toLowerCase();
  if (envTier && isValidTier(envTier)) {
    return envTier;
  }

  // 2. ~/.gzal/sovereign file marker
  if (existsSync(sovereignMarkerPath())) {
    return 'godlike';
  }

  // 3. config-level tier
  if (configTier && isValidTier(configTier)) {
    return configTier;
  }

  // 4. default
  return 'free';
}

function isValidTier(s: string): s is GzalTier {
  return s === 'free' || s === 'pro' || s === 'max' || s === 'godlike';
}

// ---------------------------------------------------------------------------
// TierGuard — entitlement checks
// ---------------------------------------------------------------------------

/**
 * TierGuard wraps a resolved tier and provides entitlement checks.
 *
 * Usage:
 *   const guard = new TierGuard('godlike');
 *   guard.check('cmd:dispatch')  → { allowed: true }
 *   guard.check('cmd:steadywrk') → { allowed: true }
 *
 *   const free = new TierGuard('free');
 *   free.check('cmd:loop')       → { allowed: false, requiredTier: 'pro', ... }
 */
export class TierGuard {
  readonly tier: GzalTier;
  readonly rank: number;

  constructor(tier: GzalTier) {
    this.tier = tier;
    this.rank = TIER_RANK[tier];
  }

  /**
   * Check if a feature is unlocked on the current tier.
   * Returns `{ allowed: true }` or `{ allowed: false, requiredTier, upgradeHint }`.
   */
  check(featureId: string): EntitlementResult {
    const gate = FEATURE_REGISTRY.find((f) => f.id === featureId);
    if (!gate) {
      // Unknown feature — allow (future-compatible, not restrictive)
      return { allowed: true };
    }

    const required = TIER_RANK[gate.minTier];
    if (this.rank >= required) {
      return { allowed: true };
    }

    return {
      allowed: false,
      featureId: gate.id,
      requiredTier: gate.minTier,
      currentTier: this.tier,
      upgradeHint: upgradeHint(this.tier, gate.minTier),
    };
  }

  /**
   * Assert a feature is allowed. Throws EntitlementError if not.
   * Use in command handlers for hard-fail enforcement.
   */
  assert(featureId: string): void {
    const result = this.check(featureId);
    if (!result.allowed) {
      throw new EntitlementError(result as EntitlementDenied);
    }
  }

  /**
   * Returns all features unlocked at the current tier.
   */
  unlockedFeatures(): FeatureGate[] {
    return FEATURE_REGISTRY.filter((f) => TIER_RANK[f.minTier] <= this.rank);
  }

  /**
   * Returns features locked at the current tier (require higher tier).
   */
  lockedFeatures(): FeatureGate[] {
    return FEATURE_REGISTRY.filter((f) => TIER_RANK[f.minTier] > this.rank);
  }

  /**
   * Max dispatch lanes for this tier.
   */
  maxLanes(): number {
    return MAX_LANES[this.tier];
  }

  /**
   * Max budget (USD) for this tier.
   */
  maxBudgetUsd(): number {
    return MAX_BUDGET_USD[this.tier];
  }

  /**
   * True if this tier is GODLIKE (everything unlocked, all limits lifted).
   */
  isSovereign(): boolean {
    return this.tier === 'godlike';
  }
}

// ---------------------------------------------------------------------------
// Entitlement result types
// ---------------------------------------------------------------------------

export interface EntitlementAllowed {
  allowed: true;
  featureId?: string;
}

export interface EntitlementDenied {
  allowed: false;
  featureId: string;
  requiredTier: GzalTier;
  currentTier: GzalTier;
  upgradeHint: string;
}

export type EntitlementResult = EntitlementAllowed | EntitlementDenied;

export class EntitlementError extends Error {
  readonly featureId: string;
  readonly requiredTier: GzalTier;
  readonly currentTier: GzalTier;

  constructor(denied: EntitlementDenied) {
    super(
      `Feature '${denied.featureId}' requires ${denied.requiredTier} tier (current: ${denied.currentTier}). ${denied.upgradeHint}`,
    );
    this.name = 'EntitlementError';
    this.featureId = denied.featureId;
    this.requiredTier = denied.requiredTier;
    this.currentTier = denied.currentTier;
  }
}

// ---------------------------------------------------------------------------
// Upgrade hint copy
// ---------------------------------------------------------------------------

function upgradeHint(current: GzalTier, required: GzalTier): string {
  if (required === 'godlike') {
    return 'Set GZAL_TIER=godlike or create ~/.gzal/sovereign to unlock.';
  }
  return `Upgrade to ${required} tier: set GZAL_TIER=${required} in your environment or gzal.config.json.`;
}

// ---------------------------------------------------------------------------
// cmdTier — `gzal tier` command renderer
// ---------------------------------------------------------------------------

/**
 * Render the `gzal tier` output.
 * Returns the formatted string so callers can pipe to stdout or assert in tests.
 *
 * @param tier      Resolved tier (from resolveTier())
 * @param isTTY     Whether to emit ANSI codes
 */
export function renderTierOutput(tier: GzalTier, isTTY = process.stdout.isTTY): string {
  const guard = new TierGuard(tier);

  const a = (hex: string, s: string) => isTTY ? ansi(hex, s) : s;
  const bold = (s: string) => isTTY ? `\x1b[1m${s}\x1b[0m` : s;
  const dim = (s: string) => isTTY ? `\x1b[2m${s}\x1b[0m` : s;
  const green = (s: string) => a('#27AE60', s);
  const red = (s: string) => a('#E74C3C', s);
  const amber = (s: string) => a('#E58A0F', s);
  const amberDim = (s: string) => a('#9A5C0A', s);
  const textSecondary = (s: string) => a('#9A9A8E', s);

  const tierLabel = tier.toUpperCase();
  const tierColor =
    tier === 'godlike' ? amber :
    tier === 'max'     ? (s: string) => a('#16A085', s) :
    tier === 'pro'     ? (s: string) => a('#8E44AD', s) :
    textSecondary;

  const lines: string[] = [];

  lines.push('');
  lines.push(`  ${bold(amber('⟡'))} ${bold(amber('gzal tier'))}  ${bold(tierColor(tierLabel))}`);
  if (guard.isSovereign()) {
    lines.push(`  ${dim('sovereign marker active — everything unlocked')}`);
  }
  lines.push(`  ${dim('━'.repeat(60))}`);

  // Group by category
  const categories: FeatureGate['category'][] = ['commands', 'tools', 'models', 'modes', 'parallelism', 'access'];

  for (const cat of categories) {
    const features = FEATURE_REGISTRY.filter((f) => f.category === cat);
    if (features.length === 0) continue;

    lines.push('');
    lines.push(`  ${amberDim(cat.toUpperCase())}`);

    for (const f of features) {
      const unlocked = guard.check(f.id).allowed;
      const icon = unlocked ? green('✓') : red('✗');
      const label = f.description.padEnd(52);
      const tierTag = unlocked
        ? dim(f.minTier === 'free' ? 'free' : `${f.minTier}+`)
        : amber(f.minTier);
      lines.push(`  ${icon}  ${unlocked ? label : dim(label)} ${tierTag}`);
    }
  }

  lines.push('');
  lines.push(`  ${dim('━'.repeat(60))}`);

  const unlockedCount = guard.unlockedFeatures().length;
  const totalCount = FEATURE_REGISTRY.length;
  const lockedCount = totalCount - unlockedCount;

  lines.push(
    `  ${green(`${unlockedCount} unlocked`)}  ${dim('/')}  ${red(`${lockedCount} locked`)}  ${dim('/')}  ${textSecondary(`${totalCount} total`)}`,
  );

  if (lockedCount > 0 && !guard.isSovereign()) {
    const next = nextTier(tier);
    if (next) {
      lines.push(`  ${dim(`next tier: `)}${amber(next)}${dim(' → set GZAL_TIER=' + next)}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

function nextTier(current: GzalTier): GzalTier | null {
  const order: GzalTier[] = ['free', 'pro', 'max', 'godlike'];
  const idx = order.indexOf(current);
  return idx >= 0 && idx < order.length - 1 ? (order[idx + 1] ?? null) : null;
}

function ansi(hex: string, s: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m`;
}

// ---------------------------------------------------------------------------
// Module-level singleton
// ---------------------------------------------------------------------------

let _guard: TierGuard | null = null;

/**
 * Get or create the process-level TierGuard singleton.
 * configTier is only used on first call.
 */
export function getTierGuard(configTier?: string): TierGuard {
  if (!_guard) {
    _guard = new TierGuard(resolveTier(configTier));
  }
  return _guard;
}

/**
 * Reset the singleton (for testing).
 */
export function resetTierGuard(): void {
  _guard = null;
}

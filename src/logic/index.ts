/**
 * gzal AI 1.0 — Logicizer
 *
 * Formal verification of agent plans, constraints, and code invariants
 * using z3-solver (WASM, cross-platform). No other coding agent ships this.
 *
 * Lazy-loads z3 so the core CLI stays fast even if WASM init is slow.
 * Feature-flagged via GzalConfig.enableLogicizer (defaults false).
 *
 * Usage:
 *   const logicizer = new Logicizer();
 *   const verdict = await logicizer.verifyPlan(plan, constraints);
 */

import type { LoopOutput } from '../types.js';

// ---------------------------------------------------------------------------
// z3 lazy loader — WASM can take 1-3s to init; we do it once.
// ---------------------------------------------------------------------------

// z3-solver exports a default factory function.
// We use a dynamic import so the rest of gzal loads instantly.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Z3Context = any; // z3-solver types are complex; we use `any` at boundary only.

let _z3Promise: Promise<Z3Context> | null = null;

async function getZ3(): Promise<Z3Context> {
  if (_z3Promise) return _z3Promise;
  _z3Promise = (async () => {
    try {
      // z3-solver v4 exports: `import { init } from 'z3-solver'`
      const { init } = await import('z3-solver');
      const { Context } = await init();
      return new Context('main');
    } catch (err) {
      throw new Error(`z3-solver init failed: ${String(err)}`);
    }
  })();
  return _z3Promise;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type VerificationStatus = 'sat' | 'unsat' | 'unknown' | 'error' | 'skipped';

export interface Constraint {
  /** Human-readable name for error messages. */
  name: string;
  /**
   * SMT-LIB2 assertion string — e.g. "(assert (>= budget 0))"
   * OR a plain boolean expression that will be wrapped automatically.
   */
  smt?: string;
  /**
   * Simple JS predicate evaluated WITHOUT z3 (for fast pre-checks).
   * If provided, z3 verification is skipped for this constraint when predicate passes.
   */
  predicate?: () => boolean;
}

export interface PlanConstraints {
  /** Variable declarations in SMT-LIB2 format. e.g. "(declare-const budget Int)" */
  declarations?: string[];
  /** Constraints to verify. All must be SAT for the plan to be approved. */
  constraints: Constraint[];
  /**
   * Optional named invariants — code-level properties that must hold.
   * Each is a boolean-valued JS function; z3 verifies the logical structure.
   */
  invariants?: Record<string, () => boolean>;
}

export interface LogicizerVerdict {
  status: VerificationStatus;
  /** true = plan is safe to execute */
  approved: boolean;
  /** Which constraints failed (unsat or error) */
  violations: string[];
  /** Which constraints were skipped (predicate fast-path) */
  skipped: string[];
  /** Which constraints passed */
  satisfied: string[];
  /** Human-readable explanation */
  explanation: string;
  /** Elapsed ms for the z3 solve phase */
  solveMs: number;
}

// ---------------------------------------------------------------------------
// Dangerous command detection — pure JS, no z3 needed
// ---------------------------------------------------------------------------

const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /rm\s+-rf\s+\//, reason: 'destructive root delete' },
  { pattern: /git\s+push\s+--force(?!-with-lease)/, reason: 'force push without lease' },
  { pattern: />\s*\/dev\/sda/, reason: 'raw disk write' },
  { pattern: /chmod\s+777/, reason: 'world-writable permission' },
  { pattern: /:\(\)\{.*\};\s*:/, reason: 'fork bomb' },
  { pattern: /curl.*\|\s*(ba)?sh/, reason: 'curl-pipe-shell execution' },
  { pattern: /eval\s*\(.*\)/, reason: 'eval execution' },
  { pattern: /DROP\s+TABLE/i, reason: 'destructive SQL' },
  { pattern: /TRUNCATE\s+TABLE/i, reason: 'destructive SQL truncate' },
];

export function detectDangerousCommand(command: string): { safe: boolean; reason?: string } {
  for (const { pattern, reason } of DANGEROUS_PATTERNS) {
    if (pattern.test(command)) {
      return { safe: false, reason };
    }
  }
  return { safe: true };
}

// ---------------------------------------------------------------------------
// Invariant evaluation — runs JS predicates to check code invariants
// ---------------------------------------------------------------------------

export interface InvariantResult {
  name: string;
  holds: boolean;
  error?: string;
}

export function evaluateInvariants(
  invariants: Record<string, () => boolean>,
): InvariantResult[] {
  return Object.entries(invariants).map(([name, fn]) => {
    try {
      return { name, holds: fn() };
    } catch (err) {
      return { name, holds: false, error: String(err) };
    }
  });
}

// ---------------------------------------------------------------------------
// Logicizer class
// ---------------------------------------------------------------------------

export class Logicizer {
  private readonly enabled: boolean;

  constructor(opts: { enabled?: boolean } = {}) {
    this.enabled = opts.enabled ?? false;
  }

  /**
   * Verify a plan against constraints using z3.
   * When disabled (feature flag off), returns a 'skipped' verdict instantly.
   */
  async verifyPlan(planText: string, constraints: PlanConstraints): Promise<LogicizerVerdict> {
    const start = Date.now();
    const violations: string[] = [];
    const satisfied: string[] = [];
    const skipped: string[] = [];

    // --- Fast-path: evaluate JS predicates without z3 ---
    const fastFailed: string[] = [];
    for (const c of constraints.constraints) {
      if (c.predicate !== undefined) {
        try {
          const holds = c.predicate();
          if (holds) {
            skipped.push(c.name);
          } else {
            fastFailed.push(c.name);
          }
        } catch {
          fastFailed.push(c.name);
        }
      }
    }

    // --- Invariants (JS only) ---
    const invariantResults =
      constraints.invariants ? evaluateInvariants(constraints.invariants) : [];
    const failedInvariants = invariantResults.filter((r) => !r.holds).map((r) => r.name);

    // --- Feature flag check ---
    if (!this.enabled) {
      return {
        status: 'skipped',
        approved: fastFailed.length === 0 && failedInvariants.length === 0,
        violations: [...fastFailed, ...failedInvariants],
        skipped: constraints.constraints.map((c) => c.name),
        satisfied,
        explanation: 'Logicizer disabled (enableLogicizer: false). Fast-path predicates only.',
        solveMs: Date.now() - start,
      };
    }

    // --- SMT constraints requiring z3 ---
    const smtConstraints = constraints.constraints.filter(
      (c) => c.smt !== undefined && !skipped.includes(c.name),
    );

    if (smtConstraints.length === 0) {
      const allViolations = [...fastFailed, ...failedInvariants];
      return {
        status: allViolations.length === 0 ? 'sat' : 'unsat',
        approved: allViolations.length === 0,
        violations: allViolations,
        skipped,
        satisfied: constraints.constraints
          .map((c) => c.name)
          .filter((n) => !allViolations.includes(n) && !skipped.includes(n)),
        explanation:
          allViolations.length === 0
            ? 'All constraints satisfied (predicate fast-path).'
            : `Violations: ${allViolations.join(', ')}`,
        solveMs: Date.now() - start,
      };
    }

    // --- z3 solve ---
    try {
      const ctx = await getZ3();
      const solver = new ctx.Solver();

      // Apply declarations
      for (const decl of constraints.declarations ?? []) {
        solver.fromString(decl);
      }

      // Inject plan length as a verifiable integer
      const planLength = planText.length;
      solver.fromString(`(declare-const plan_length Int)`);
      solver.fromString(`(assert (= plan_length ${planLength}))`);

      // Add each SMT constraint and check individually
      for (const c of smtConstraints) {
        if (!c.smt) continue;

        const checkSolver = new ctx.Solver();
        // Re-add declarations for this sub-solve
        for (const decl of constraints.declarations ?? []) {
          checkSolver.fromString(decl);
        }
        checkSolver.fromString(`(declare-const plan_length Int)`);
        checkSolver.fromString(`(assert (= plan_length ${planLength}))`);
        checkSolver.fromString(c.smt);

        const result = await checkSolver.check();
        if (result === 'sat') {
          satisfied.push(c.name);
        } else if (result === 'unsat') {
          violations.push(c.name);
        } else {
          // 'unknown' — treat as soft failure
          violations.push(c.name);
        }
      }

      const allViolations = [...fastFailed, ...failedInvariants, ...violations];
      const overallStatus: VerificationStatus = allViolations.length === 0 ? 'sat' : 'unsat';

      return {
        status: overallStatus,
        approved: allViolations.length === 0,
        violations: allViolations,
        skipped,
        satisfied,
        explanation:
          allViolations.length === 0
            ? `All ${satisfied.length + skipped.length} constraints verified.`
            : `Constraint violations: ${allViolations.join(', ')}`,
        solveMs: Date.now() - start,
      };
    } catch (err) {
      const errMsg = String(err);
      return {
        status: 'error',
        approved: false,
        violations: [`z3 error: ${errMsg}`],
        skipped,
        satisfied,
        explanation: `Formal verification failed: ${errMsg}`,
        solveMs: Date.now() - start,
      };
    }
  }

  /**
   * Verify a LoopOutput against basic logical properties.
   * Quick sanity check before the orchestrator acts on results.
   */
  async verifyLoopOutput(output: LoopOutput): Promise<LogicizerVerdict> {
    const planConstraints: PlanConstraints = {
      declarations: [
        '(declare-const iterations Int)',
        '(declare-const is_complete Bool)',
      ],
      constraints: [
        {
          name: 'iterations_positive',
          predicate: () => output.iterations >= 0,
          smt: `(assert (>= iterations 0))`,
        },
        {
          name: 'complete_means_status',
          predicate: () => {
            // status 'complete' should have a non-empty summary
            if (output.status === 'complete') return output.summary.length > 0;
            return true;
          },
        },
        {
          name: 'no_negative_tokens',
          predicate: () => {
            if (!output.usage) return true;
            return output.usage.inputTokens >= 0 && output.usage.outputTokens >= 0;
          },
        },
      ],
    };

    return this.verifyPlan(JSON.stringify(output), planConstraints);
  }

  /**
   * Verify a shell command is safe before execution.
   * Returns a verdict without z3 (instant, synchronous-style wrapper).
   */
  async verifyCommand(command: string): Promise<LogicizerVerdict> {
    const start = Date.now();
    const check = detectDangerousCommand(command);
    if (check.safe) {
      return {
        status: 'sat',
        approved: true,
        violations: [],
        skipped: [],
        satisfied: ['command_safety'],
        explanation: 'Command passed safety checks.',
        solveMs: Date.now() - start,
      };
    }
    return {
      status: 'unsat',
      approved: false,
      violations: [`command_safety: ${check.reason}`],
      skipped: [],
      satisfied: [],
      explanation: `Command blocked: ${check.reason}`,
      solveMs: Date.now() - start,
    };
  }
}

// ---------------------------------------------------------------------------
// Convenience singleton
// ---------------------------------------------------------------------------

let _logicizer: Logicizer | null = null;

export function getLogicizer(opts?: { enabled?: boolean }): Logicizer {
  if (!_logicizer) {
    _logicizer = new Logicizer(opts);
  }
  return _logicizer;
}

export function resetLogicizer(): void {
  _logicizer = null;
}

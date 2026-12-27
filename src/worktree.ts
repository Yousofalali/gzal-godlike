/**
 * gzal — WorktreeDispatcher
 *
 * Real git-worktree parallelism for `gzal dispatch`.
 *
 *   splitTask() → N disjoint sub-tasks → one git branch + worktree per lane
 *   → per-lane CWD isolation → concurrent Orchestrators → per-lane commit
 *   → worktree cleanup → lane branches preserved for review/merge.
 *
 * Lane work is never thrown away: every lane with changes is committed on its
 * own branch (`gzal/lane-<runId>-<n>`) before its worktree is removed. If a
 * commit fails, the worktree is preserved so the changes can be recovered.
 *
 * API:
 *   const d = new WorktreeDispatcher({ task, lanes, config, rootCwd });
 *   const plan = d.plan();            // dry-run: no git writes, no model calls
 *   const result = await d.run();     // real run
 *
 * Each lane runs in:
 *   <rootCwd>/.gzal-wt/<runId>/lane-<n>/
 *
 * Git calls and lane execution are injectable, which keeps tests hermetic:
 *   - `git`: a GitRunner (default: spawnSync('git', ...))
 *   - `runLane`: a LaneRunner (default: Orchestrator + provider router)
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Orchestrator } from './orchestrator.js';
import { createRouter } from './providers/index.js';
import type { GzalConfig } from './config.js';
import type { LoopOutput, TaskTier } from './types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Hard ceiling on parallel lanes for a single dispatch. */
export const MAX_LANES = 8;

/** Default branch prefix: `gzal/lane-<runId>-<lane>`. */
export const DEFAULT_BRANCH_PREFIX = 'gzal/lane';

/** Directory (inside the repo root) that holds worktrees for the duration of a run. */
export const WORKTREE_BASE_DIR = '.gzal-wt';

// ---------------------------------------------------------------------------
// Git runner abstraction
// ---------------------------------------------------------------------------

export interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: string[], cwd: string) => GitResult;

/** Default git runner — spawns `git` without a shell. */
export const runGit: GitRunner = (args, cwd) => {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf-8',
    windowsHide: true,
    shell: false,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error) {
    return {
      status: 127,
      stdout: '',
      stderr: result.error instanceof Error ? result.error.message : String(result.error),
    };
  }
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  };
};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface LanePlan {
  /** 1-based lane number. */
  lane: number;
  /** The sub-task this lane runs. */
  task: string;
  /** Branch created for the lane, based on the dispatch base commit. */
  branch: string;
  /** Isolated worktree path for the lane. */
  worktreePath: string;
}

export interface DispatchPlan {
  dryRun: true;
  runId: string;
  rootCwd: string;
  baseSha: string;
  baseBranch: string;
  task: string;
  lanesRequested: number;
  lanes: LanePlan[];
  maxIterationsPerLane: number;
  budgetPerLaneUsd?: number;
  taskTier: TaskTier;
  keepWorktrees: boolean;
  branchPrefix: string;
  worktreeBase: string;
}

export interface LaneResult extends LanePlan {
  output: LoopOutput;
  /** Files changed in the lane worktree (tracked + untracked). */
  changedFiles: string[];
  /** Commit SHA on the lane branch, when there was work to commit. */
  commit?: string;
  /** True when the lane worktree was removed. */
  cleaned: boolean;
  /** Harness-level problem (commit/status/cleanup failure), if any. */
  error?: string;
}

export interface DispatchResult {
  dryRun: false;
  runId: string;
  rootCwd: string;
  baseSha: string;
  baseBranch: string;
  task: string;
  lanes: LaneResult[];
  allComplete: boolean;
  totalIterations: number;
  keepWorktrees: boolean;
  worktreeBase: string;
}

export interface LaneRunContext {
  lane: number;
  lanes: number;
  task: string;
  cwd: string;
  worktreePath: string;
  branch: string;
  config: GzalConfig;
  signal?: AbortSignal;
  onIteration?: (summary: string) => void;
}

export type LaneRunner = (ctx: LaneRunContext) => Promise<LoopOutput>;

export interface WorktreeDispatchOptions {
  /** The top-level task description to decompose. */
  task: string;
  /** Number of parallel lanes (1–8). */
  lanes: number;
  /** Loaded gzal config (budget is divided per lane; iterations are per lane). */
  config: GzalConfig;
  /** The git repository root (must be inside a git repo with at least one commit). */
  rootCwd: string;
  /** When true, `run()` is not used; call `plan()` instead. */
  dryRun?: boolean;
  /** Override the generated run id (useful for deterministic tests). */
  runId?: string;
  /** Branch prefix. Default: `gzal/lane`. */
  branchPrefix?: string;
  /** Keep worktrees after the run (for inspection/debugging). */
  keepWorktrees?: boolean;
  /** AbortSignal — forwarded to each lane's Orchestrator. */
  signal?: AbortSignal;
  /** Injectable git runner (tests). */
  git?: GitRunner;
  /** Injectable lane runner (tests / custom executors). */
  runLane?: LaneRunner;
  /** Called on each iteration of any lane. */
  onLaneIteration?: (lane: number, lanes: number, summary: string) => void;
  /** Called once when a lane finishes (or throws). */
  onLaneComplete?: (lane: number, output: LoopOutput) => void;
}

// ---------------------------------------------------------------------------
// splitTask — decomposes a composite task string into N disjoint sub-tasks
// ---------------------------------------------------------------------------

/**
 * Decompose `task` into `n` disjoint sub-tasks.
 *
 * Strategy (in priority order):
 *   1. If the task contains " + " separating N-or-more components, use those.
 *   2. If the task contains "|" or ";" or newline-separated sections, use those.
 *   3. Fall back to tagging: each lane gets the full task with an explicit
 *      "Focus area N/n: <derived focus>" prefix so the model knows its scope.
 */
export function splitTask(task: string, n: number): string[] {
  if (n <= 1) return [task];

  // Strategy 1: explicit " + " compound tasks
  const plusParts = task
    .split(/\s+\+\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (plusParts.length >= n) {
    return plusParts.slice(0, n);
  }
  if (plusParts.length > 1 && plusParts.length < n) {
    const result: string[] = [...plusParts];
    while (result.length < n) {
      result.push(`[Overflow lane ${result.length + 1}/${n}] ${task}`);
    }
    return result;
  }

  // Strategy 2: pipe / semicolon / newline separators
  const altParts = task
    .split(/[|;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (altParts.length >= n) {
    return altParts.slice(0, n);
  }
  if (altParts.length > 1) {
    const result: string[] = [...altParts];
    while (result.length < n) {
      result.push(`[Overflow lane ${result.length + 1}/${n}] ${task}`);
    }
    return result;
  }

  // Strategy 3: focus-area tagging — each lane gets full task + its focus label
  const focusLabels = deriveFocusLabels(task, n);
  return Array.from({ length: n }, (_, i) => {
    const focus = focusLabels[i] ?? `area ${i + 1}/${n}`;
    return `[Focus area ${i + 1}/${n}: ${focus}]\n\n${task}`;
  });
}

/**
 * Derive N short focus labels from the task text for the tagging strategy.
 * Extracts noun-phrases from the task by splitting on action verbs.
 */
function deriveFocusLabels(task: string, n: number): string[] {
  const verbPattern = /\b(?:add|fix|implement|refactor|update|write|create|test|migrate|remove|build|improve)\s+(\S+(?:\s+\S+)?)/gi;
  const found: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = verbPattern.exec(task)) !== null && found.length < n) {
    if (match[1]) found.push(match[1].replace(/[,;.]$/, ''));
  }
  while (found.length < n) {
    found.push(`part ${found.length + 1}`);
  }
  return found.slice(0, n);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Generate a sortable, branch-safe run id, e.g. `20261227-034512-a1b2c3`. */
export function generateRunId(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, '')
    .replace(/[-:]/g, '')
    .replace('T', '-');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

/** Parse `git status --porcelain` output into a deduped list of paths. */
export function parsePorcelainStatus(output: string): string[] {
  const files: string[] = [];
  for (const raw of output.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let path = raw.slice(3).trim();
    if (path.includes(' -> ')) {
      path = path.split(' -> ').pop()!.trim();
    }
    if (path.startsWith('"') && path.endsWith('"')) {
      try {
        path = JSON.parse(path) as string;
      } catch {
        path = path.slice(1, -1);
      }
    }
    if (path) files.push(path);
  }
  return [...new Set(files)];
}

function sanitizeCommitSummary(summary: string, fallback: string): string {
  const oneLine = summary.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!oneLine) return fallback;
  return oneLine.length > 72 ? `${oneLine.slice(0, 69)}...` : oneLine;
}

function validateTaskAndLanes(task: string, lanes: number): void {
  if (!task || !task.trim()) {
    throw new Error('WorktreeDispatcher: task must be a non-empty string.');
  }
  if (!Number.isInteger(lanes) || lanes < 1 || lanes > MAX_LANES) {
    throw new Error(
      `WorktreeDispatcher: lanes must be an integer between 1 and ${MAX_LANES} (got ${String(lanes)}).`,
    );
  }
}

// ---------------------------------------------------------------------------
// WorktreeDispatcher
// ---------------------------------------------------------------------------

export class WorktreeDispatcher {
  private readonly opts: WorktreeDispatchOptions;
  private readonly gitRunner: GitRunner;
  private readonly branchPrefix: string;
  private readonly runId: string;

  constructor(opts: WorktreeDispatchOptions) {
    this.opts = opts;
    this.gitRunner = opts.git ?? runGit;
    this.branchPrefix = (opts.branchPrefix ?? DEFAULT_BRANCH_PREFIX).replace(/\/+$/, '');
    this.runId = opts.runId ?? generateRunId();
  }

  // -------------------------------------------------------------------------
  // plan — pure dry-run: validates git state, creates nothing, calls no model
  // -------------------------------------------------------------------------

  plan(): DispatchPlan {
    const { task, lanes, config } = this.opts;
    validateTaskAndLanes(task, lanes);

    const rootCwd = resolve(this.opts.rootCwd);
    this.assertGitRepo(rootCwd);

    const head = this.git(['rev-parse', '--verify', 'HEAD'], rootCwd);
    if (head.status !== 0) {
      throw new Error(
        `WorktreeDispatcher: "${rootCwd}" has no commits yet (git rev-parse HEAD failed). ` +
          'Create at least one commit before dispatching lanes.',
      );
    }
    const baseSha = head.stdout.trim();

    const branchRes = this.git(['rev-parse', '--abbrev-ref', 'HEAD'], rootCwd);
    const baseBranch = branchRes.status === 0 && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : 'HEAD';

    const subTasks = splitTask(task, lanes);
    const worktreeBase = join(rootCwd, WORKTREE_BASE_DIR, this.runId);
    const lanePlans: LanePlan[] = subTasks.map((laneTask, index) => {
      const lane = index + 1;
      return {
        lane,
        task: laneTask,
        branch: `${this.branchPrefix}-${this.runId}-${lane}`,
        worktreePath: join(worktreeBase, `lane-${lane}`),
      };
    });

    return {
      dryRun: true,
      runId: this.runId,
      rootCwd,
      baseSha,
      baseBranch,
      task,
      lanesRequested: lanes,
      lanes: lanePlans,
      maxIterationsPerLane: config.maxIterations,
      budgetPerLaneUsd: config.maxBudgetUsd !== undefined ? config.maxBudgetUsd / lanes : undefined,
      taskTier: config.taskTier,
      keepWorktrees: Boolean(this.opts.keepWorktrees),
      branchPrefix: this.branchPrefix,
      worktreeBase,
    };
  }

  // -------------------------------------------------------------------------
  // run — create worktrees, run lanes concurrently, commit + clean up
  // -------------------------------------------------------------------------

  async run(): Promise<DispatchResult> {
    if (this.opts.dryRun) {
      throw new Error(
        'WorktreeDispatcher.run(): dryRun is set — call plan() for a dry-run; run() executes lanes.',
      );
    }

    const plan = this.plan();
    const { config, signal } = this.opts;

    // Per-lane config: full iterations per lane, 1/N of the total budget.
    const laneConfig: GzalConfig = {
      ...config,
      dryRun: false,
      maxBudgetUsd: plan.budgetPerLaneUsd,
      maxIterations: plan.maxIterationsPerLane,
    };

    // 1. Create all worktrees up front (git worktree add is not concurrency-safe).
    const created: LanePlan[] = [];
    try {
      mkdirSync(plan.worktreeBase, { recursive: true });
      for (const lane of plan.lanes) {
        this.createWorktree(lane, plan);
        created.push(lane);
      }
    } catch (err) {
      for (const lane of created.reverse()) {
        this.git(['worktree', 'remove', '--force', lane.worktreePath], plan.rootCwd);
        this.git(['branch', '-D', lane.branch], plan.rootCwd);
      }
      this.removeEmptyBase(plan);
      throw err;
    }

    // 2. Run lanes concurrently. allSettled keeps one failing lane from
    //    cancelling the others; its error becomes a per-lane error output.
    const runner: LaneRunner = this.opts.runLane ?? ((ctx) => this.defaultLaneRunner(ctx));
    const settled = await Promise.allSettled(
      plan.lanes.map((lane) =>
        runner({
          lane: lane.lane,
          lanes: plan.lanes.length,
          task: lane.task,
          cwd: lane.worktreePath,
          worktreePath: lane.worktreePath,
          branch: lane.branch,
          config: laneConfig,
          signal,
          onIteration: (summary) => {
            this.opts.onLaneIteration?.(lane.lane, plan.lanes.length, summary);
          },
        }).then((output) => ({ output })),
      ),
    );

    // 3. Commit whatever each lane produced, then clean up its worktree.
    const results: LaneResult[] = [];
    for (let i = 0; i < settled.length; i++) {
      const lane = plan.lanes[i]!;
      const outcome = settled[i]!;
      let output: LoopOutput;
      if (outcome.status === 'fulfilled') {
        output = outcome.value.output;
      } else {
        output = this.errorOutput(lane, outcome.reason, config);
      }
      try {
        this.opts.onLaneComplete?.(lane.lane, output);
      } catch {
        // Callback errors must not abort dispatch or skip cleanup.
      }
      results.push(this.finalizeLane(lane, plan, output));
    }

    if (!plan.keepWorktrees) this.removeEmptyBase(plan);

    const allComplete = results.every((r) => r.output.status === 'complete' && !r.error);
    return {
      dryRun: false,
      runId: plan.runId,
      rootCwd: plan.rootCwd,
      baseSha: plan.baseSha,
      baseBranch: plan.baseBranch,
      task: plan.task,
      lanes: results,
      allComplete,
      totalIterations: results.reduce((sum, r) => sum + r.output.iterations, 0),
      keepWorktrees: plan.keepWorktrees,
      worktreeBase: plan.worktreeBase,
    };
  }

  // -------------------------------------------------------------------------
  // Lane execution (default: real Orchestrator, routed provider)
  // -------------------------------------------------------------------------

  private async defaultLaneRunner(ctx: LaneRunContext): Promise<LoopOutput> {
    let provider: Awaited<ReturnType<ReturnType<typeof createRouter>['select']>>['provider'] | undefined;
    try {
      const router = createRouter({ tiers: ctx.config.router.tiers });
      const decision = await router.select(ctx.config.taskTier ?? 'implement');
      provider = decision.provider;
    } catch {
      // Fall through to the Orchestrator's headless subprocess fallback.
      provider = undefined;
    }

    const orchestrator = new Orchestrator({
      config: ctx.config,
      cwd: ctx.cwd,
      task: ctx.task,
      provider,
      signal: ctx.signal,
      onIteration: (state) => {
        const summary = state.lastAssistantText.slice(0, 60).replace(/\n/g, ' ');
        ctx.onIteration?.(summary);
      },
    });
    return orchestrator.run();
  }

  // -------------------------------------------------------------------------
  // Git worktree lifecycle
  // -------------------------------------------------------------------------

  private createWorktree(lane: LanePlan, plan: DispatchPlan): void {
    if (existsSync(lane.worktreePath)) {
      // Stale dir from a crashed run with the same runId — clear it before reuse.
      try {
        rmSync(lane.worktreePath, { recursive: true, force: true });
      } catch {
        // Let `git worktree add` report the real problem.
      }
    }

    const res = this.git(
      ['worktree', 'add', '-b', lane.branch, lane.worktreePath, plan.baseSha],
      plan.rootCwd,
    );
    if (res.status !== 0) {
      throw new Error(
        `git worktree add failed for lane ${lane.lane} (${lane.worktreePath}): ${res.stderr.trim() || res.stdout.trim() || `exit ${String(res.status)}`}`,
      );
    }
  }

  private finalizeLane(lane: LanePlan, plan: DispatchPlan, output: LoopOutput): LaneResult {
    const errors: string[] = [];
    let changedFiles: string[] = [];
    let commit: string | undefined;
    let cleaned = false;

    const statusRes = this.git(['status', '--porcelain', '--untracked-files=all'], lane.worktreePath);
    if (statusRes.status !== 0) {
      errors.push(
        `git status failed in lane worktree: ${statusRes.stderr.trim() || `exit ${String(statusRes.status)}`}`,
      );
    } else {
      changedFiles = parsePorcelainStatus(statusRes.stdout);
    }

    if (changedFiles.length > 0 && statusRes.status === 0) {
      const addRes = this.git(['add', '-A'], lane.worktreePath);
      if (addRes.status !== 0) {
        errors.push(`git add failed: ${addRes.stderr.trim() || `exit ${String(addRes.status)}`}`);
      } else {
        const summary = sanitizeCommitSummary(
          output.summary,
          `lane ${lane.lane}/${plan.lanes.length} ${output.status}`,
        );
        const commitRes = this.git(
          [
            '-c',
            'user.name=gzal',
            '-c',
            'user.email=gzal@localhost',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '--no-verify',
            '-m',
            `gzal(lane ${lane.lane}/${plan.lanes.length}): ${summary}`,
          ],
          lane.worktreePath,
        );
        if (commitRes.status !== 0) {
          errors.push(
            `git commit failed (lane worktree preserved): ${commitRes.stderr.trim() || commitRes.stdout.trim() || `exit ${String(commitRes.status)}`}`,
          );
        } else {
          const shaRes = this.git(['rev-parse', 'HEAD'], lane.worktreePath);
          if (shaRes.status === 0 && shaRes.stdout.trim()) {
            commit = shaRes.stdout.trim();
          } else {
            errors.push('could not read lane commit SHA after commit');
          }
        }
      }
    }

    // Preserve the worktree whenever there is a harness error (so uncommitted
    // work is never lost) or when the caller explicitly asked to keep it.
    const preserve = Boolean(this.opts.keepWorktrees) || errors.length > 0;
    if (preserve) {
      cleaned = false;
      return {
        ...lane,
        output,
        changedFiles,
        commit,
        cleaned,
        error: errors.length > 0 ? errors.join('; ') : undefined,
      };
    }

    const removeRes = this.git(['worktree', 'remove', '--force', lane.worktreePath], plan.rootCwd);
    if (removeRes.status === 0) {
      cleaned = true;
    } else {
      // Fall back to removing the directory and pruning admin refs.
      try {
        rmSync(lane.worktreePath, { recursive: true, force: true });
      } catch {
        // Reported below via existsSync.
      }
      this.git(['worktree', 'prune'], plan.rootCwd);
      cleaned = !existsSync(lane.worktreePath);
      if (!cleaned) {
        errors.push(
          `git worktree remove failed: ${removeRes.stderr.trim() || `exit ${String(removeRes.status)}`}`,
        );
      }
    }

    return {
      ...lane,
      output,
      changedFiles,
      commit,
      cleaned,
      error: errors.length > 0 ? errors.join('; ') : undefined,
    };
  }

  /** Remove empty worktree directories left behind after cleanup. */
  private removeEmptyBase(plan: DispatchPlan): void {
    try {
      rmdirSync(plan.worktreeBase);
    } catch {
      // Not empty (e.g. preserved worktree) or already gone.
    }
    try {
      rmdirSync(join(plan.rootCwd, WORKTREE_BASE_DIR));
    } catch {
      // Not empty or already gone.
    }
  }

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  private assertGitRepo(dir: string): void {
    const res = this.git(['rev-parse', '--git-dir'], dir);
    if (res.status !== 0) {
      throw new Error(
        `WorktreeDispatcher: "${dir}" is not inside a git repository.\n` +
          'Run `git init` or use a repo root as --cwd.',
      );
    }
  }

  private git(args: string[], cwd: string): GitResult {
    return this.gitRunner(args, cwd);
  }

  private errorOutput(lane: LanePlan, reason: unknown, config: GzalConfig): LoopOutput {
    const message = reason instanceof Error ? reason.message : String(reason);
    return {
      status: 'error',
      summary: `Lane ${lane.lane} failed: ${message}`,
      iterations: 0,
      model: config.model,
    };
  }
}

// ---------------------------------------------------------------------------
// Convenience functions
// ---------------------------------------------------------------------------

/** Dry-run helper: validates the repo and returns the dispatch plan without side effects. */
export function planWorktreeDispatch(opts: WorktreeDispatchOptions): DispatchPlan {
  return new WorktreeDispatcher(opts).plan();
}

/**
 * Dispatch a task across N isolated git worktrees concurrently.
 * Prefer `new WorktreeDispatcher(opts).plan()` for `--dry-run`.
 */
export async function dispatchWorktree(opts: WorktreeDispatchOptions): Promise<DispatchResult> {
  if (opts.dryRun) {
    throw new Error(
      'dispatchWorktree: dryRun is set — call planWorktreeDispatch() for a dry-run plan.',
    );
  }
  return new WorktreeDispatcher(opts).run();
}

/**
 * WorktreeDispatcher tests (P0 Slice A).
 *
 * Two layers:
 *   1. Hermetic unit tests with injected fake git runner + fake lane runner —
 *      no real git, no provider, no API calls ("mocked spawns").
 *   2. Real-git integration test in a temp repo with an injected lane runner —
 *      proves worktrees, lane branches, commits, and cleanup actually happen.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_LANES,
  WorktreeDispatcher,
  dispatchWorktree,
  generateRunId,
  parsePorcelainStatus,
  planWorktreeDispatch,
  runGit,
  splitTask,
  type GitResult,
  type GitRunner,
  type LaneRunContext,
} from './worktree.js';
import type { GzalConfig } from './config.js';
import type { LoopOutput } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function makeTempDir(prefix = 'gzal-wt-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
}

process.on('exit', cleanupTempDirs);

function makeConfig(overrides: Partial<GzalConfig> = {}): GzalConfig {
  return {
    model: 'claude-sonnet-4-6',
    provider: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    maxIterations: 20,
    maxBudgetUsd: 5,
    completionToken: 'COMPLETE',
    promptFile: 'PROMPT.md',
    planFile: 'plan.md',
    activityFile: 'activity.md',
    allowedTools: [],
    structuredOutput: false,
    modelFallback: true,
    taskTier: 'implement',
    dryRun: false,
    verbose: false,
    enableLogicizer: false,
    router: { tiers: {}, defaultTier: 'implement', autoFallback: true, maxFallbacks: 2 },
    ...overrides,
  };
}

function completeOutput(summary = 'done', iterations = 1): LoopOutput {
  return {
    status: 'complete',
    summary,
    iterations,
    model: 'fake-model',
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

function ok(stdout = ''): GitResult {
  return { status: 0, stdout, stderr: '' };
}

function fail(stderr = 'failed', status = 1): GitResult {
  return { status, stdout: '', stderr };
}

/**
 * Fake git runner with just enough state to exercise worktree add/status/
 * commit/remove. Changes are reported for all lanes except `emptyLanes`.
 */
function makeFakeGit(options: { emptyLanes?: number[]; failCommitLanes?: number[]; failStatusLanes?: number[]; failRemove?: boolean; nonRepo?: boolean } = {}) {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const commitShas = new Map<string, string>();
  let commitSeq = 0;

  const runner: GitRunner = (args, cwd) => {
    calls.push({ args: [...args], cwd });
    if (options.nonRepo && args[0] === 'rev-parse' && args[1] === '--git-dir') {
      return fail('not a git repository');
    }
    if (args[0] === 'rev-parse' && args[1] === '--git-dir') return ok('.git\n');
    if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'HEAD') {
      return ok(`${'a'.repeat(39)}1\n`);
    }
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return ok('main\n');
    if (args[0] === 'worktree' && args[1] === 'add') return ok('Preparing worktree\n');
    if (args[0] === 'worktree' && args[1] === 'remove') {
      return options.failRemove ? fail('remove failed') : ok();
    }
    if (args[0] === 'worktree' && args[1] === 'prune') return ok();
    if (args[0] === 'status') {
      const lane = laneFromPath(cwd);
      if (lane !== null && options.failStatusLanes?.includes(lane)) return fail('status failed');
      if (lane !== null && options.emptyLanes?.includes(lane)) return ok('');
      return ok(' M src/a.ts\n?? new.txt\nR  old.ts -> new.ts\n');
    }
    if (args[0] === 'add') return ok();
    if (args[0] === 'branch') return ok();
    if (args.includes('commit')) {
      const lane = laneFromPath(cwd);
      if (lane !== null && options.failCommitLanes?.includes(lane)) {
        return fail('commit rejected by fake');
      }
      commitSeq++;
      commitShas.set(cwd, `${String(commitSeq).padStart(40, '0')}`);
      return ok('[main (root-commit)] fake commit\n');
    }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return ok(`${commitShas.get(cwd) ?? `${'a'.repeat(39)}1`}\n`);
    }
    return ok();
  };
  return { runner, calls, commitShas };
}

function laneFromPath(path: string): number | null {
  const match = /lane-(\d+)/.exec(path.replace(/\\/g, '/'));
  return match ? Number(match[1]) : null;
}

function git(repo: string, args: string[]): GitResult {
  return runGit(args, repo);
}

function gitOk(repo: string, args: string[]): string {
  const res = git(repo, args);
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('worktree helpers', () => {
  test('splitTask prefers " + " components, then | ; newline, then focus tags', () => {
    assert.deepEqual(splitTask('a + b + c', 3), ['a', 'b', 'c']);
    assert.deepEqual(splitTask('a + b + c + d', 2), ['a', 'b']);
    assert.deepEqual(splitTask('one | two ; three', 3), ['one', 'two', 'three']);
    assert.deepEqual(splitTask('line one\nline two', 2), ['line one', 'line two']);
    assert.deepEqual(splitTask('single task', 1), ['single task']);

    const focused = splitTask('fix the auth bug', 2);
    assert.equal(focused.length, 2);
    assert.match(focused[0]!, /^\[Focus area 1\/2:/);
    assert.match(focused[1]!, /^\[Focus area 2\/2:/);
    assert.match(focused[0]!, /fix the auth bug/);
  });

  test('splitTask pads overflow lanes when fewer components than lanes', () => {
    const tasks = splitTask('a + b', 4);
    assert.equal(tasks.length, 4);
    assert.equal(tasks[0], 'a');
    assert.equal(tasks[1], 'b');
    assert.match(tasks[2]!, /^\[Overflow lane 3\/4\]/);
    assert.match(tasks[3]!, /^\[Overflow lane 4\/4\]/);
  });

  test('generateRunId is a sortable, branch-safe id', () => {
    const id = generateRunId(new Date('2026-12-27T03:45:12.345Z'));
    assert.match(id, /^20261227-034512-[0-9a-f]{6}$/);
    assert.notEqual(generateRunId(), generateRunId());
  });

  test('parsePorcelainStatus handles modified, untracked, renamed, quoted paths and dedupes', () => {
    assert.deepEqual(
      parsePorcelainStatus(' M src/a.ts\n?? new.txt\nR  old.ts -> new.ts\nA  "file with space.ts"\n'),
      ['src/a.ts', 'new.txt', 'new.ts', 'file with space.ts'],
    );
    assert.deepEqual(parsePorcelainStatus(' M same.txt\nM  same.txt\n'), ['same.txt']);
    assert.deepEqual(parsePorcelainStatus(''), []);
  });
});

// ---------------------------------------------------------------------------
// Dry-run plan (mocked git)
// ---------------------------------------------------------------------------

describe('WorktreeDispatcher.plan (dry-run)', () => {
  test('returns the full lane plan and performs only read-only git calls', () => {
    const root = makeTempDir();
    const fake = makeFakeGit();
    const dispatcher = new WorktreeDispatcher({
      task: 'implement auth + write tests + update docs + add migration',
      lanes: 4,
      config: makeConfig({ maxBudgetUsd: 10, maxIterations: 7 }),
      rootCwd: root,
      runId: 'run-fixed',
      git: fake.runner,
      runLane: async () => {
        throw new Error('lane runner must not run during a dry-run plan');
      },
    });

    const plan = dispatcher.plan();

    assert.equal(plan.dryRun, true);
    assert.equal(plan.runId, 'run-fixed');
    assert.equal(plan.baseSha, `${'a'.repeat(39)}1`);
    assert.equal(plan.baseBranch, 'main');
    assert.equal(plan.lanes.length, 4);
    assert.equal(plan.maxIterationsPerLane, 7);
    assert.equal(plan.budgetPerLaneUsd, 2.5);
    assert.equal(plan.taskTier, 'implement');
    assert.deepEqual(
      plan.lanes.map((lane) => lane.task),
      ['implement auth', 'write tests', 'update docs', 'add migration'],
    );
    assert.deepEqual(
      plan.lanes.map((lane) => lane.branch),
      [
        'gzal/lane-run-fixed-1',
        'gzal/lane-run-fixed-2',
        'gzal/lane-run-fixed-3',
        'gzal/lane-run-fixed-4',
      ],
    );
    for (const lane of plan.lanes) {
      assert.equal(lane.worktreePath, join(root, '.gzal-wt', 'run-fixed', `lane-${lane.lane}`));
    }

    // Only read-only rev-parse calls, no worktree add / branch / commit writes.
    assert.ok(fake.calls.length >= 3);
    for (const call of fake.calls) {
      assert.equal(call.args[0], 'rev-parse', `unexpected git call in plan(): ${call.args.join(' ')}`);
    }
    assert.equal(existsSync(join(root, '.gzal-wt')), false, 'plan() must not create directories');
  });

  test('rejects invalid lane counts and empty tasks', () => {
    const root = makeTempDir();
    const fake = makeFakeGit();
    const make = (lanes: number, task: string) =>
      new WorktreeDispatcher({ task, lanes, config: makeConfig(), rootCwd: root, git: fake.runner });

    assert.throws(() => make(0, 'task').plan(), /lanes must be an integer between 1 and 8/);
    assert.throws(() => make(MAX_LANES + 1, 'task').plan(), /lanes must be an integer between 1 and 8/);
    assert.throws(() => make(1.5, 'task').plan(), /lanes must be an integer/);
    assert.throws(() => make(1, '   ').plan(), /task must be a non-empty string/);
  });

  test('rejects a directory that is not a git repository', () => {
    const root = makeTempDir();
    const fake = makeFakeGit({ nonRepo: true });
    const dispatcher = new WorktreeDispatcher({
      task: 'task',
      lanes: 2,
      config: makeConfig(),
      rootCwd: root,
      git: fake.runner,
    });
    assert.throws(() => dispatcher.plan(), /is not inside a git repository/);
  });

  test('rejects a repository with no commits', () => {
    const root = makeTempDir();
    const runner: GitRunner = (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--git-dir') return ok('.git\n');
      if (args[0] === 'rev-parse' && args[1] === '--verify') return fail('unknown revision HEAD', 128);
      return ok();
    };
    const dispatcher = new WorktreeDispatcher({
      task: 'task',
      lanes: 1,
      config: makeConfig(),
      rootCwd: root,
      git: runner,
    });
    assert.throws(() => dispatcher.plan(), /has no commits yet/);
  });
});

// ---------------------------------------------------------------------------
// run() with mocked git + mocked lane runner
// ---------------------------------------------------------------------------

describe('WorktreeDispatcher.run (mocked spawns)', () => {
  test('creates per-lane worktrees, commits lane work, and cleans up', async () => {
    const root = makeTempDir();
    const fake = makeFakeGit({ emptyLanes: [2] });
    const contexts: LaneRunContext[] = [];
    const completed: Array<{ lane: number; output: LoopOutput }> = [];

    const dispatcher = new WorktreeDispatcher({
      task: 'build api + write tests',
      lanes: 2,
      config: makeConfig({ maxBudgetUsd: 10, maxIterations: 5 }),
      rootCwd: root,
      runId: 'run-mock',
      git: fake.runner,
      onLaneComplete: (lane, output) => completed.push({ lane, output }),
      runLane: async (ctx) => {
        contexts.push(ctx);
        ctx.onIteration?.(`lane ${ctx.lane} thinking`);
        return completeOutput(`lane ${ctx.lane} shipped the work`, ctx.lane === 1 ? 2 : 1);
      },
    });

    const result = await dispatcher.run();

    // Lane runners got isolated cwds, branches, budget-shared config.
    assert.equal(contexts.length, 2);
    assert.notEqual(contexts[0]!.cwd, contexts[1]!.cwd);
    assert.deepEqual(
      contexts.map((ctx) => ctx.cwd),
      [join(root, '.gzal-wt', 'run-mock', 'lane-1'), join(root, '.gzal-wt', 'run-mock', 'lane-2')],
    );
    assert.deepEqual(
      contexts.map((ctx) => ctx.branch),
      ['gzal/lane-run-mock-1', 'gzal/lane-run-mock-2'],
    );
    for (const ctx of contexts) {
      assert.equal(ctx.config.maxBudgetUsd, 5, 'budget is divided per lane');
      assert.equal(ctx.config.maxIterations, 5, 'iterations are per lane, not divided');
      assert.equal(ctx.lanes, 2);
    }

    // Two worktrees created, then removed.
    const addCalls = fake.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'add');
    assert.equal(addCalls.length, 2);
    assert.deepEqual(
      addCalls.map((call) => call.args[2]),
      ['-b', '-b'],
    );
    const removeCalls = fake.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'remove');
    assert.equal(removeCalls.length, 2);

    // Lane 1 had changes -> add + commit. Lane 2 had none -> no commit.
    const addIndexCalls = fake.calls.filter((call) => call.args[0] === 'add');
    assert.equal(addIndexCalls.length, 1);
    assert.equal(laneFromPath(addIndexCalls[0]!.cwd), 1);
    const commitCalls = fake.calls.filter((call) => call.args.includes('commit'));
    assert.equal(commitCalls.length, 1);
    const commitArgs = commitCalls[0]!.args;
    assert.ok(commitArgs.includes('gzal(lane 1/2): lane 1 shipped the work'));
    assert.ok(commitArgs.includes('--no-verify'));
    assert.ok(commitArgs.includes('user.name=gzal'));

    // Result assembly.
    assert.equal(result.dryRun, false);
    assert.equal(result.runId, 'run-mock');
    assert.equal(result.allComplete, true);
    assert.equal(result.totalIterations, 3);
    assert.equal(result.lanes.length, 2);
    const lane1 = result.lanes[0]!;
    const lane2 = result.lanes[1]!;
    assert.equal(lane1.cleaned, true);
    assert.equal(lane2.cleaned, true);
    assert.equal(lane1.commit, String(1).padStart(40, '0'));
    assert.equal(lane2.commit, undefined);
    assert.deepEqual(lane1.changedFiles, ['src/a.ts', 'new.txt', 'new.ts']);
    assert.deepEqual(lane2.changedFiles, []);
    assert.equal(lane1.error, undefined);
    assert.equal(lane2.error, undefined);
    assert.equal(completed.length, 2);
    assert.equal(existsSync(join(root, '.gzal-wt')), false, 'empty worktree base should be removed');
  });

  test('a throwing lane becomes an error output without cancelling the other lanes', async () => {
    const root = makeTempDir();
    const fake = makeFakeGit({ emptyLanes: [2] });
    const seen: number[] = [];

    const dispatcher = new WorktreeDispatcher({
      task: 'task one + task two',
      lanes: 2,
      config: makeConfig(),
      rootCwd: root,
      runId: 'run-fail',
      git: fake.runner,
      runLane: async (ctx) => {
        seen.push(ctx.lane);
        if (ctx.lane === 2) throw new Error('boom in lane 2');
        return completeOutput('lane 1 ok');
      },
    });

    const result = await dispatcher.run();
    assert.deepEqual(seen.sort(), [1, 2]);
    assert.equal(result.allComplete, false);
    assert.equal(result.lanes[0]!.output.status, 'complete');
    assert.equal(result.lanes[1]!.output.status, 'error');
    assert.match(result.lanes[1]!.output.summary, /Lane 2 failed: boom in lane 2/);
    assert.equal(result.lanes[1]!.output.iterations, 0);
    assert.equal(result.lanes[0]!.cleaned, true);
    assert.equal(result.lanes[1]!.cleaned, true);
  });

  test('commit failure preserves the worktree and reports a harness error', async () => {
    const root = makeTempDir();
    const fake = makeFakeGit({ failCommitLanes: [1], emptyLanes: [2] });
    const dispatcher = new WorktreeDispatcher({
      task: 'task one + task two',
      lanes: 2,
      config: makeConfig(),
      rootCwd: root,
      runId: 'run-commit-fail',
      git: fake.runner,
      runLane: async () => completeOutput('done'),
    });

    const result = await dispatcher.run();
    const lane1 = result.lanes[0]!;
    assert.equal(lane1.cleaned, false);
    assert.equal(lane1.commit, undefined);
    assert.match(lane1.error ?? '', /git commit failed \(lane worktree preserved\)/);
    assert.equal(result.allComplete, false);

    // Lane 1's worktree was not removed; lane 2's was.
    const removeCalls = fake.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'remove');
    assert.equal(removeCalls.length, 1);
    assert.equal(laneFromPath(removeCalls[0]!.args.join(' ')), 2);
  });

  test('keepWorktrees skips cleanup', async () => {
    const root = makeTempDir();
    const fake = makeFakeGit();
    const dispatcher = new WorktreeDispatcher({
      task: 'one + two',
      lanes: 2,
      config: makeConfig(),
      rootCwd: root,
      runId: 'run-keep',
      keepWorktrees: true,
      git: fake.runner,
      runLane: async () => completeOutput('done'),
    });

    const result = await dispatcher.run();
    assert.equal(result.keepWorktrees, true);
    assert.equal(result.lanes.every((lane) => lane.cleaned === false), true);
    const removeCalls = fake.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'remove');
    assert.equal(removeCalls.length, 0);
  });

  test('worktree-add failure rolls back lanes already created and throws', async () => {
    const root = makeTempDir();
    let addCount = 0;
    const calls: string[][] = [];
    const runner: GitRunner = (args) => {
      calls.push([...args]);
      if (args[0] === 'rev-parse' && args[1] === '--git-dir') return ok('.git\n');
      if (args[0] === 'rev-parse' && args[1] === '--verify') return ok(`${'a'.repeat(39)}1\n`);
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return ok('main\n');
      if (args[0] === 'worktree' && args[1] === 'add') {
        addCount++;
        return addCount === 2 ? fail('worktree add exploded') : ok();
      }
      return ok();
    };
    const dispatcher = new WorktreeDispatcher({
      task: 'one + two',
      lanes: 2,
      config: makeConfig(),
      rootCwd: root,
      runId: 'run-add-fail',
      git: runner,
      runLane: async () => {
        throw new Error('lane runner must not be called when worktree creation fails');
      },
    });

    await assert.rejects(() => dispatcher.run(), /git worktree add failed for lane 2/);
    const removeCalls = calls.filter((args) => args[0] === 'worktree' && args[1] === 'remove');
    assert.equal(removeCalls.length, 1, 'lane 1 worktree should be rolled back');
    const branchDeletes = calls.filter((args) => args[0] === 'branch' && args[1] === '-D');
    assert.equal(branchDeletes.length, 1);
  });

  test('run() refuses dryRun and convenience helpers mirror the contract', async () => {
    const root = makeTempDir();
    const fake = makeFakeGit();
    const base = {
      task: 'one + two',
      lanes: 2,
      config: makeConfig(),
      rootCwd: root,
      runId: 'run-api',
      git: fake.runner,
    };
    await assert.rejects(
      () => new WorktreeDispatcher({ ...base, dryRun: true }).run(),
      /dryRun is set/,
    );
    await assert.rejects(() => dispatchWorktree({ ...base, dryRun: true }), /dryRun is set/);

    const plan = planWorktreeDispatch({ ...base, runLane: async () => completeOutput() });
    assert.equal(plan.dryRun, true);
    assert.equal(plan.lanes.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Real git integration (temp repo; lane runner still mocked)
// ---------------------------------------------------------------------------

describe('WorktreeDispatcher real git integration', () => {
  function initRepo(): string {
    const repo = makeTempDir('gzal-wt-repo-');
    assert.equal(git(repo, ['init']).status, 0, 'git init failed');
    gitOk(repo, ['config', 'user.name', 'gzal-test']);
    gitOk(repo, ['config', 'user.email', 'gzal-test@example.com']);
    gitOk(repo, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(join(repo, 'README.md'), '# temp repo\n', 'utf-8');
    gitOk(repo, ['add', '-A']);
    gitOk(repo, ['commit', '-m', 'initial commit']);
    return repo;
  }

  test('plan() is side-effect free on a real repo', () => {
    const repo = initRepo();
    const plan = planWorktreeDispatch({
      task: 'add a + add b',
      lanes: 2,
      config: makeConfig(),
      rootCwd: repo,
      runId: 'run-real-plan',
    });
    assert.equal(plan.lanes.length, 2);
    assert.equal(plan.baseSha, gitOk(repo, ['rev-parse', 'HEAD']));
    assert.equal(existsSync(join(repo, '.gzal-wt')), false);
    assert.equal(gitOk(repo, ['branch', '--list', 'gzal/lane-run-real-plan-*']), '');
  });

  test('runs lanes in isolated worktrees, commits each lane branch, and cleans up', async () => {
    const repo = initRepo();
    const baseSha = gitOk(repo, ['rev-parse', 'HEAD']);
    const seenCwds: string[] = [];

    const dispatcher = new WorktreeDispatcher({
      task: 'add lane one + add lane two',
      lanes: 2,
      config: makeConfig({ maxBudgetUsd: 4 }),
      rootCwd: repo,
      runId: 'run-real',
      runLane: async (ctx) => {
        seenCwds.push(ctx.cwd);
        // Prove isolation: each lane writes a different file in its worktree.
        writeFileSync(join(ctx.cwd, `lane-${ctx.lane}.txt`), `lane ${ctx.lane} work\n`, 'utf-8');
        return completeOutput(`lane ${ctx.lane} added its file`, 1);
      },
    });

    const result = await dispatcher.run();
    assert.equal(seenCwds.length, 2);
    assert.equal(new Set(seenCwds).size, 2, 'lanes must run in distinct worktrees');
    assert.equal(result.allComplete, true);
    assert.equal(result.totalIterations, 2);
    assert.equal(result.baseSha, baseSha);

    for (const lane of result.lanes) {
      assert.equal(lane.cleaned, true);
      assert.ok(lane.commit, `lane ${lane.lane} should have a commit`);
      assert.deepEqual(lane.changedFiles, [`lane-${lane.lane}.txt`]);
      assert.equal(lane.error, undefined);
      // The commit exists on the lane branch with the written file.
      assert.equal(gitOk(repo, ['rev-parse', '--verify', lane.branch]).length, lane.commit!.length);
      assert.equal(
        gitOk(repo, ['show', `${lane.branch}:lane-${lane.lane}.txt`]).trim(),
        `lane ${lane.lane} work`,
      );
    }

    // Worktrees and base dir removed; main checkout untouched.
    assert.equal(existsSync(join(repo, '.gzal-wt')), false);
    assert.equal(existsSync(join(repo, 'lane-1.txt')), false);
    assert.equal(existsSync(join(repo, 'lane-2.txt')), false);
    assert.equal(gitOk(repo, ['status', '--porcelain']), '');
    assert.equal(gitOk(repo, ['rev-parse', 'HEAD']), baseSha, 'main HEAD must not move');
  });

  test('lane commits land on distinct branches and can be merged independently', async () => {
    const repo = initRepo();
    const result = await new WorktreeDispatcher({
      task: 'feature a + feature b',
      lanes: 2,
      config: makeConfig(),
      rootCwd: repo,
      runId: 'run-merge',
      runLane: async (ctx) => {
        writeFileSync(join(ctx.cwd, `feature-${ctx.lane}.txt`), `feature ${ctx.lane}\n`, 'utf-8');
        return completeOutput(`feature ${ctx.lane}`, 1);
      },
    }).run();

    const [lane1, lane2] = result.lanes;
    assert.notEqual(lane1!.branch, lane2!.branch);
    assert.notEqual(lane1!.commit, lane2!.commit);

    // Merge only lane 1 into main; lane 2 stays isolated on its branch.
    gitOk(repo, ['merge', '--no-ff', '-m', 'merge lane 1', lane1!.branch]);
    assert.equal(existsSync(join(repo, 'feature-1.txt')), true);
    assert.equal(existsSync(join(repo, 'feature-2.txt')), false);
    assert.equal(gitOk(repo, ['show', `${lane2!.branch}:feature-2.txt`]).trim(), 'feature 2');
  });
});

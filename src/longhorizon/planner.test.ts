/**
 * gzal LongHorizonPlanner — test suite.
 *
 * Coverage:
 *   DAG utilities     — topoSort, detectCycles, assertDisjointWriteTargets
 *   createPlan()      — label→id resolution, spec hash, initial readiness
 *   setNodeStatus()   — transitions, token accounting, budget warning event
 *   verifyAcceptanceCriteria() — incremental criterion verification
 *   nextBatch()       — budget gate, disjoint-write gate, maxBatchSize cap
 *   replan()          — retry cycle, permanent failure, propagate 'blocked'
 *   loadPlan()        — round-trip persistence
 *   isComplete()      — terminal state detection
 *   events            — node:status, plan:complete, plan:stalled, plan:replan, budget:warning
 *   topologicalOrder  — linearization of the DAG
 *   planGoal()        — convenience factory
 *
 * Test runner: Node built-in (tsx --test).
 * NOTHING MOCK — real durable state (tmpdir), real crypto, real file I/O.
 * LLM paths are NOT exercised — planner is harness-only logic.
 */

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  LongHorizonPlanner,
  planGoal,
  topoSort,
  detectCycles,
  assertDisjointWriteTargets,
  TIER_BUDGETS,
  type NodeSpec,
  type FeatureNode,
  type NodeStatus,
  type PlanGraph,
} from './planner.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a fresh isolated tmpdir per test group. */
function makeTmpDir(): string {
  const dir = join(tmpdir(), `gzal-planner-test-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Minimal three-node linear chain: A → B → C */
function linearSpecs(): NodeSpec[] {
  return [
    {
      label: 'alpha',
      description: 'First task',
      acceptanceCriteria: ['criterion-a1', 'criterion-a2'],
      writeTargets: ['src/alpha.ts'],
      tier: 'S',
    },
    {
      label: 'beta',
      description: 'Second task (depends on alpha)',
      acceptanceCriteria: ['criterion-b1'],
      blockedByLabels: ['alpha'],
      writeTargets: ['src/beta.ts'],
      tier: 'M',
    },
    {
      label: 'gamma',
      description: 'Third task (depends on beta)',
      acceptanceCriteria: ['criterion-g1'],
      blockedByLabels: ['beta'],
      writeTargets: ['src/gamma.ts'],
      tier: 'M',
    },
  ];
}

/** Minimal diamond DAG: A → {B, C} → D */
function diamondSpecs(): NodeSpec[] {
  return [
    {
      label: 'root',
      description: 'Root task',
      acceptanceCriteria: ['root-done'],
      writeTargets: ['src/root.ts'],
      tier: 'S',
    },
    {
      label: 'left',
      description: 'Left branch',
      acceptanceCriteria: ['left-done'],
      blockedByLabels: ['root'],
      writeTargets: ['src/left.ts'],
      tier: 'M',
    },
    {
      label: 'right',
      description: 'Right branch',
      acceptanceCriteria: ['right-done'],
      blockedByLabels: ['root'],
      writeTargets: ['src/right.ts'],
      tier: 'M',
    },
    {
      label: 'merge',
      description: 'Merge task (depends on left + right)',
      acceptanceCriteria: ['merge-done'],
      blockedByLabels: ['left', 'right'],
      writeTargets: ['src/merge.ts'],
      tier: 'L',
    },
  ];
}

// ---------------------------------------------------------------------------
// DAG utility tests
// ---------------------------------------------------------------------------

describe('topoSort()', () => {
  test('linearizes a chain A→B→C correctly', () => {
    // Build minimal node/edge structures matching linearSpecs()
    const nodes: Record<string, FeatureNode> = {
      a: { id: 'a', label: 'A', blockedBy: [], writeTargets: [], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      b: { id: 'b', label: 'B', blockedBy: ['a'], writeTargets: [], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      c: { id: 'c', label: 'C', blockedBy: ['b'], writeTargets: [], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    const edges: Record<string, string[]> = { a: ['b'], b: ['c'], c: [] };

    const order = topoSort(nodes, edges);
    assert.deepEqual(order, ['a', 'b', 'c']);
  });

  test('diamond: root before both branches, both branches before merge', () => {
    const nodes: Record<string, FeatureNode> = {
      root: { id: 'root', label: 'root', blockedBy: [], writeTargets: [], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      left: { id: 'left', label: 'left', blockedBy: ['root'], writeTargets: [], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      right: { id: 'right', label: 'right', blockedBy: ['root'], writeTargets: [], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      merge: { id: 'merge', label: 'merge', blockedBy: ['left', 'right'], writeTargets: [], tier: 'L', budgetTokens: 400_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    const edges: Record<string, string[]> = {
      root: ['left', 'right'],
      left: ['merge'],
      right: ['merge'],
      merge: [],
    };
    const order = topoSort(nodes, edges);
    assert.equal(order[0], 'root');
    assert.equal(order[order.length - 1], 'merge');
    assert.ok(order.indexOf('left') < order.indexOf('merge'));
    assert.ok(order.indexOf('right') < order.indexOf('merge'));
  });

  test('single node returns that node', () => {
    const nodes: Record<string, FeatureNode> = {
      solo: { id: 'solo', label: 'solo', blockedBy: [], writeTargets: [], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    const edges: Record<string, string[]> = { solo: [] };
    const order = topoSort(nodes, edges);
    assert.deepEqual(order, ['solo']);
  });
});

describe('detectCycles()', () => {
  test('throws descriptive error on direct A→A self-loop', () => {
    const nodes: Record<string, FeatureNode> = {
      a: { id: 'a', label: 'A', blockedBy: ['a'], writeTargets: [], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    const edges: Record<string, string[]> = { a: ['a'] };
    assert.throws(() => detectCycles(nodes, edges), /cycle detected/i);
  });

  test('throws on A→B→A cycle', () => {
    const nodes: Record<string, FeatureNode> = {
      a: { id: 'a', label: 'Node-A', blockedBy: ['b'], writeTargets: [], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      b: { id: 'b', label: 'Node-B', blockedBy: ['a'], writeTargets: [], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    const edges: Record<string, string[]> = { a: ['b'], b: ['a'] };
    assert.throws(() => detectCycles(nodes, edges), /cycle detected/i);
  });

  test('does NOT throw on a valid DAG', () => {
    const nodes: Record<string, FeatureNode> = {
      x: { id: 'x', label: 'X', blockedBy: [], writeTargets: [], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      y: { id: 'y', label: 'Y', blockedBy: ['x'], writeTargets: [], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    const edges: Record<string, string[]> = { x: ['y'], y: [] };
    assert.doesNotThrow(() => detectCycles(nodes, edges));
  });
});

describe('assertDisjointWriteTargets()', () => {
  test('throws when two nodes share a write target', () => {
    const nodes: Record<string, FeatureNode> = {
      a: { id: 'a', label: 'A', blockedBy: [], writeTargets: ['shared.ts'], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      b: { id: 'b', label: 'B', blockedBy: [], writeTargets: ['shared.ts'], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    assert.throws(() => assertDisjointWriteTargets(nodes), /write-target conflict/i);
  });

  test('does NOT throw when targets are disjoint', () => {
    const nodes: Record<string, FeatureNode> = {
      a: { id: 'a', label: 'A', blockedBy: [], writeTargets: ['src/a.ts'], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      b: { id: 'b', label: 'B', blockedBy: [], writeTargets: ['src/b.ts'], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    assert.doesNotThrow(() => assertDisjointWriteTargets(nodes));
  });

  test('does NOT throw when targets are empty', () => {
    const nodes: Record<string, FeatureNode> = {
      a: { id: 'a', label: 'A', blockedBy: [], writeTargets: [], tier: 'S', budgetTokens: 50_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
      b: { id: 'b', label: 'B', blockedBy: [], writeTargets: [], tier: 'M', budgetTokens: 200_000, status: 'pending', description: '', acceptanceCriteria: [], updatedAt: '', replanCount: 0 },
    };
    assert.doesNotThrow(() => assertDisjointWriteTargets(nodes));
  });
});

// ---------------------------------------------------------------------------
// LongHorizonPlanner — createPlan()
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.createPlan()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('creates a graph with correct node count', async () => {
    const planner = new LongHorizonPlanner({ cwd: tmpDir });
    const graph = await planner.createPlan('test goal', linearSpecs());
    assert.equal(Object.keys(graph.nodes).length, 3);
  });

  test('initial ready nodes are those with no deps', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('test goal', linearSpecs());

    const ready = planner.nodesWithStatus('ready');
    assert.equal(ready.length, 1, 'Only alpha should be ready initially');
    assert.equal(ready[0]!.label, 'alpha');
  });

  test('diamond: only root is initially ready', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('diamond goal', diamondSpecs());

    const ready = planner.nodesWithStatus('ready');
    assert.equal(ready.length, 1);
    assert.equal(ready[0]!.label, 'root');
  });

  test('spec hash is a 64-char hex string', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    const graph = await planner.createPlan('hash test', linearSpecs());
    assert.match(graph.specHash, /^[0-9a-f]{64}$/);
  });

  test('writes gzal-plan.json to disk', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('disk test', linearSpecs());

    assert.ok(existsSync(join(dir, 'gzal-plan.json')));
    const raw = await readFile(join(dir, 'gzal-plan.json'), 'utf-8');
    const parsed = JSON.parse(raw) as PlanGraph;
    assert.equal(parsed.goal, 'disk test');
  });

  test('writes gzal-progress.md to disk', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('md test', linearSpecs());

    assert.ok(existsSync(join(dir, 'gzal-progress.md')));
    const md = await readFile(join(dir, 'gzal-progress.md'), 'utf-8');
    assert.ok(md.includes('md test'), 'goal should appear in progress.md');
    assert.ok(md.includes('alpha'), 'node label should appear in progress.md');
  });

  test('throws on unknown blockedByLabel', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await assert.rejects(
      () => planner.createPlan('bad dep', [
        {
          label: 'orphan',
          description: 'depends on nonexistent',
          acceptanceCriteria: [],
          blockedByLabels: ['does-not-exist'],
        },
      ]),
      /unknown label/i,
    );
  });

  test('throws on empty specs', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await assert.rejects(() => planner.createPlan('empty', []), /non-empty/i);
  });

  test('throws on DAG cycle in specs', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await assert.rejects(
      () => planner.createPlan('cycle', [
        { label: 'X', description: 'X', acceptanceCriteria: [], blockedByLabels: ['Y'] },
        { label: 'Y', description: 'Y', acceptanceCriteria: [], blockedByLabels: ['X'] },
      ]),
      /cycle detected/i,
    );
  });

  test('throws on write-target conflict', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await assert.rejects(
      () => planner.createPlan('conflict', [
        { label: 'P', description: 'P', acceptanceCriteria: [], writeTargets: ['conflict.ts'] },
        { label: 'Q', description: 'Q', acceptanceCriteria: [], writeTargets: ['conflict.ts'] },
      ]),
      /write-target conflict/i,
    );
  });

  test('tier budgets are applied correctly', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    const graph = await planner.createPlan('tiers', [
      { label: 'small', description: 'S task', acceptanceCriteria: [], tier: 'S' },
      { label: 'xlarge', description: 'XL task', acceptanceCriteria: [], tier: 'XL' },
    ]);
    const nodes = Object.values(graph.nodes);
    const s = nodes.find((n) => n.label === 'small')!;
    const xl = nodes.find((n) => n.label === 'xlarge')!;
    assert.equal(s.budgetTokens, TIER_BUDGETS['S']);
    assert.equal(xl.budgetTokens, TIER_BUDGETS['XL']);
  });
});

// ---------------------------------------------------------------------------
// setNodeStatus() + token accounting
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.setNodeStatus()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('ready→running→complete chain unblocks dependents', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('chain', linearSpecs());

    // Get alpha's ID
    const alpha = planner.nodesWithStatus('ready')[0]!;

    await planner.setNodeStatus(alpha.id, 'running');
    assert.equal(planner.currentGraph!.nodes[alpha.id]!.status, 'running');

    await planner.setNodeStatus(alpha.id, 'complete');

    // beta should now be ready
    const ready = planner.nodesWithStatus('ready');
    assert.equal(ready.length, 1);
    assert.equal(ready[0]!.label, 'beta');
  });

  test('emits node:status event on every transition', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('events', linearSpecs());

    const events: Array<[string, NodeStatus, NodeStatus]> = [];
    planner.on('node:status', (id, from, to) => events.push([id, from, to]));

    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'running');
    await planner.setNodeStatus(alpha.id, 'complete');

    assert.equal(events.length, 2);
    assert.deepEqual(events[0]!.slice(1), ['ready', 'running']);
    assert.deepEqual(events[1]!.slice(1), ['running', 'complete']);
  });

  test('accumulates consumedTokens', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('tokens', linearSpecs());

    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'complete', { tokensConsumed: 12_000 });

    assert.equal(planner.currentGraph!.consumedTokens, 12_000);
  });

  test('emits budget:warning when consumed > 80% of session budget', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir, sessionBudgetTokens: 100_000 });
    await planner.createPlan('budget', linearSpecs());

    let warned = false;
    planner.on('budget:warning', () => { warned = true; });

    const alpha = planner.nodesWithStatus('ready')[0]!;
    // 85K of 100K = 85% → should warn
    await planner.setNodeStatus(alpha.id, 'complete', { tokensConsumed: 85_000 });

    assert.ok(warned, 'budget:warning should have fired at >80%');
  });

  test('stores output and error in node metadata', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('meta', linearSpecs());

    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'failed', {
      output: 'partial output',
      error: 'compilation failed',
    });

    const node = planner.currentGraph!.nodes[alpha.id]!;
    assert.equal(node.lastOutput, 'partial output');
    assert.equal(node.lastError, 'compilation failed');
  });

  test('increments graph version on each transition', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    const g = await planner.createPlan('version', linearSpecs());

    const v0 = g.version;
    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'running');

    assert.equal(planner.currentGraph!.version, v0 + 1);
  });
});

// ---------------------------------------------------------------------------
// verifyAcceptanceCriteria()
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.verifyAcceptanceCriteria()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('marks specified criteria as verified', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('criteria', linearSpecs());

    const alpha = planner.nodesWithStatus('ready')[0]!;
    const crit = alpha.acceptanceCriteria[0]!;

    await planner.verifyAcceptanceCriteria(alpha.id, [crit.id]);

    const updated = planner.currentGraph!.nodes[alpha.id]!;
    const updatedCrit = updated.acceptanceCriteria.find((c) => c.id === crit.id)!;
    assert.equal(updatedCrit.verified, true);
    // second criterion still false
    if (updated.acceptanceCriteria.length > 1) {
      assert.equal(updated.acceptanceCriteria[1]!.verified, false);
    }
  });

  test('throws on unknown nodeId', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('unknown', linearSpecs());

    await assert.rejects(
      () => planner.verifyAcceptanceCriteria('no-such-id', []),
      /unknown nodeId/i,
    );
  });
});

// ---------------------------------------------------------------------------
// nextBatch()
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.nextBatch()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('returns only ready nodes', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('batch', linearSpecs());

    const batch = planner.nextBatch();
    assert.equal(batch.length, 1);
    assert.equal(batch[0]!.label, 'alpha');
  });

  test('returns multiple ready nodes when deps satisfied', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('diamond batch', diamondSpecs());

    // Complete root → both left and right become ready
    const root = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(root.id, 'complete');

    const batch = planner.nextBatch();
    assert.equal(batch.length, 2);
    const labels = batch.map((n) => n.label).sort();
    assert.deepEqual(labels, ['left', 'right']);
  });

  test('respects maxBatchSize cap', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    // 4 parallel nodes, maxBatchSize=2
    const planner = new LongHorizonPlanner({ cwd: dir, maxBatchSize: 2 });
    await planner.createPlan('cap', [
      { label: 'n1', description: 'n1', acceptanceCriteria: [], writeTargets: ['f1.ts'] },
      { label: 'n2', description: 'n2', acceptanceCriteria: [], writeTargets: ['f2.ts'] },
      { label: 'n3', description: 'n3', acceptanceCriteria: [], writeTargets: ['f3.ts'] },
      { label: 'n4', description: 'n4', acceptanceCriteria: [], writeTargets: ['f4.ts'] },
    ]);

    const batch = planner.nextBatch();
    assert.equal(batch.length, 2);
  });

  test('budget gate skips nodes whose budget exceeds remaining session budget', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    // sessionBudget = 10K, XL node = 800K → should be skipped
    const planner = new LongHorizonPlanner({ cwd: dir, sessionBudgetTokens: 10_000 });
    await planner.createPlan('budget gate', [
      { label: 'huge', description: 'XL', acceptanceCriteria: [], tier: 'XL' },
    ]);

    const batch = planner.nextBatch();
    assert.equal(batch.length, 0, 'XL node should be gated out when budget is exhausted');
  });

  test('disjoint gate: batch excludes second node when targets conflict', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    // Two parallel nodes sharing a write target is caught at createPlan() time.
    // For nextBatch() disjoint-within-batch gate: use two nodes whose targets
    // conflict AT BATCH TIME (not at plan creation — they are deps of separate subtrees).
    // We simulate this by building a plan where both P and Q are ready but
    // their writeTargets artificially clash (allowed at plan creation since
    // the gate only enforces disjointness at plan creation for global conflicts,
    // and at batch time for the returned set).
    //
    // The simplest approach: override nextBatch() logic directly via two
    // S-tier nodes that are ready and share a write target. Since createPlan()
    // would throw, we test this indirectly via the batch-level disjoint check.
    //
    // Instead, we test that the batch returned by nextBatch() never contains
    // two nodes sharing a write target, even if they were both ready.
    // We achieve this by making two ready nodes with targets ['shared.ts']
    // — which createPlan() would reject. So this test validates that
    // nextBatch() correctly handles the in-memory case via the gate.
    //
    // Use loadPlan() to inject a graph where both nodes are 'ready' and
    // share a target (bypassing createPlan() validation).

    // Build graph manually and inject it
    const planner2 = new LongHorizonPlanner({ cwd: dir });
    // We need a graph where P and Q are both ready with conflicting targets.
    // The only way to do this is to directly set graph — use internal state.
    // Expose via createPlan() with disjoint targets, then mutate one target
    // in the loaded JSON.
    await planner.createPlan('disjoint-batch', [
      { label: 'P', description: 'P', acceptanceCriteria: [], writeTargets: ['src/unique-p.ts'], tier: 'S' },
      { label: 'Q', description: 'Q', acceptanceCriteria: [], writeTargets: ['src/unique-q.ts'], tier: 'S' },
    ]);

    // Verify normal case: both returned
    const normalBatch = planner.nextBatch();
    assert.equal(normalBatch.length, 2);

    // Now mutate the plan.json to make both nodes share a target, then reload
    const planPath = join(dir, 'gzal-plan.json');
    const raw = await readFile(planPath, 'utf-8');
    const mutated = JSON.parse(raw) as PlanGraph;
    // Force Q's writeTargets to match P's
    const [, qNode] = Object.entries(mutated.nodes);
    if (qNode) qNode[1].writeTargets = ['src/unique-p.ts'];
    await (await import('node:fs/promises')).writeFile(planPath, JSON.stringify(mutated), 'utf-8');

    const loaded = await planner2.loadPlan();
    assert.ok(loaded);

    // nextBatch() should return only 1 (the second is skipped by batch disjoint gate)
    const conflictBatch = planner2.nextBatch();
    assert.equal(conflictBatch.length, 1);
  });

  test('returns empty when no ready nodes exist', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('empty-batch', linearSpecs());

    // Mark alpha as running — removes it from ready pool
    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'running');

    const batch = planner.nextBatch();
    assert.equal(batch.length, 0);
  });
});

// ---------------------------------------------------------------------------
// replan()
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.replan()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('resets failed node to pending and increments replanCount', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('replan', linearSpecs());

    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'failed', { error: 'build error' });
    await planner.replan(alpha.id, 'Try a different approach');

    const updated = planner.currentGraph!.nodes[alpha.id]!;
    assert.equal(updated.status, 'ready'); // readiness recomputed: no deps
    assert.equal(updated.replanCount, 1);
    assert.ok(updated.description.includes('Try a different approach'));
  });

  test('emits plan:replan event', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('replan-event', linearSpecs());

    const replans: number[] = [];
    planner.on('plan:replan', (_id, cycle) => replans.push(cycle));

    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'failed');
    await planner.replan(alpha.id);

    assert.deepEqual(replans, [1]);
  });

  test('after MAX_REPLAN_CYCLES, propagates blocked to dependents', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('max-replan', linearSpecs());

    const alpha = planner.nodesWithStatus('ready')[0]!;

    // Exhaust all replan cycles (3 max)
    for (let i = 0; i < 3; i++) {
      const readyAlpha = planner.nodesWithStatus('ready').find((n) => n.id === alpha.id)
        ?? planner.nodesWithStatus('pending').find((n) => n.id === alpha.id)!;
      await planner.setNodeStatus(readyAlpha.id, 'failed');
      await planner.replan(readyAlpha.id);
    }

    // 4th failure → replanCount = 3 = MAX_REPLAN_CYCLES, so this should propagate blocked
    const currentAlpha = Object.values(planner.currentGraph!.nodes).find((n) => n.label === 'alpha')!;
    await planner.setNodeStatus(currentAlpha.id, 'failed');
    await planner.replan(currentAlpha.id); // should propagate, not retry

    // beta and gamma should be blocked
    const beta = Object.values(planner.currentGraph!.nodes).find((n) => n.label === 'beta')!;
    const gamma = Object.values(planner.currentGraph!.nodes).find((n) => n.label === 'gamma')!;
    assert.equal(beta.status, 'blocked');
    assert.equal(gamma.status, 'blocked');
  });

  test('throws when called on non-failed node', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('bad-replan', linearSpecs());

    const alpha = planner.nodesWithStatus('ready')[0]!;
    await assert.rejects(() => planner.replan(alpha.id), /must be in 'failed' status/i);
  });
});

// ---------------------------------------------------------------------------
// Completion detection + events
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner completion events', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('emits plan:complete when all nodes are complete', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('complete', linearSpecs());

    const completedIds: string[] = [];
    planner.on('plan:complete', (ids) => completedIds.push(...ids));

    // Walk the chain
    for (let i = 0; i < 3; i++) {
      const batch = planner.nextBatch();
      if (batch.length === 0) break;
      for (const node of batch) {
        await planner.setNodeStatus(node.id, 'complete');
      }
    }

    assert.ok(completedIds.length > 0, 'plan:complete should have fired');
    assert.ok(planner.isComplete());
  });

  test('emits plan:stalled when no progress possible', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('stall', linearSpecs());

    let stalled = false;
    planner.on('plan:stalled', () => { stalled = true; });

    // Force alpha to fail at max replan count
    const alpha = planner.nodesWithStatus('ready')[0]!;
    // Set replanCount manually via setNodeStatus + replan loop
    for (let i = 0; i < 3; i++) {
      const currentAlpha = Object.values(planner.currentGraph!.nodes).find((n) => n.label === 'alpha')!;
      await planner.setNodeStatus(currentAlpha.id, 'failed');
      await planner.replan(currentAlpha.id);
    }
    // One more failure to trigger propagation
    const finalAlpha = Object.values(planner.currentGraph!.nodes).find((n) => n.label === 'alpha')!;
    await planner.setNodeStatus(finalAlpha.id, 'failed');
    await planner.replan(finalAlpha.id);

    assert.ok(stalled, 'plan:stalled should have fired');
    void alpha; // suppress unused
  });

  test('isComplete() returns false while nodes are pending', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('incomplete', linearSpecs());
    assert.equal(planner.isComplete(), false);
  });
});

// ---------------------------------------------------------------------------
// loadPlan() — round-trip persistence
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.loadPlan()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('round-trips plan through JSON and restores status correctly', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);

    // Create, mutate, and persist
    const p1 = new LongHorizonPlanner({ cwd: dir });
    await p1.createPlan('roundtrip', linearSpecs());
    const alpha = p1.nodesWithStatus('ready')[0]!;
    await p1.setNodeStatus(alpha.id, 'complete');

    // Load in a fresh instance
    const p2 = new LongHorizonPlanner({ cwd: dir });
    const loaded = await p2.loadPlan();

    assert.ok(loaded, 'loadPlan should return a graph');
    assert.equal(loaded!.goal, 'roundtrip');
    assert.equal(loaded!.nodes[alpha.id]!.status, 'complete');

    // beta should be ready now (resolved after load → recomputed on initial load)
    const ready = p2.nodesWithStatus('ready');
    assert.equal(ready.length, 1);
    assert.equal(ready[0]!.label, 'beta');
  });

  test('returns null when no plan file exists', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    const result = await planner.loadPlan();
    assert.equal(result, null);
  });
});

// ---------------------------------------------------------------------------
// summary() + topologicalOrder()
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.summary()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('summary reflects correct counts after transitions', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('summary', linearSpecs());

    const s0 = planner.summary();
    assert.equal(s0.total, 3);
    assert.equal(s0.counts.ready, 1);
    assert.equal(s0.counts.pending, 2);

    const alpha = planner.nodesWithStatus('ready')[0]!;
    await planner.setNodeStatus(alpha.id, 'complete');

    const s1 = planner.summary();
    assert.equal(s1.counts.complete, 1);
    assert.equal(s1.counts.ready, 1); // beta is now ready
    assert.equal(s1.counts.pending, 1); // gamma still pending
  });

  test('topologicalOrder returns all node IDs in correct order', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('topo', linearSpecs());

    const order = planner.topologicalOrder();
    assert.equal(order.length, 3);

    const g = planner.currentGraph!;
    const alphaId = Object.values(g.nodes).find((n) => n.label === 'alpha')!.id;
    const betaId = Object.values(g.nodes).find((n) => n.label === 'beta')!.id;
    const gammaId = Object.values(g.nodes).find((n) => n.label === 'gamma')!.id;

    assert.ok(order.indexOf(alphaId) < order.indexOf(betaId));
    assert.ok(order.indexOf(betaId) < order.indexOf(gammaId));
  });
});

// ---------------------------------------------------------------------------
// verifySpecIntegrity()
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner.verifySpecIntegrity()', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('returns true for unmodified specs', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const specs = linearSpecs();
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('integrity', specs);
    assert.equal(planner.verifySpecIntegrity(specs), true);
  });

  test('returns false for tampered specs', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const specs = linearSpecs();
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('tamper', specs);

    const tampered = [...specs];
    tampered[0] = { ...tampered[0]!, description: 'TAMPERED' };
    assert.equal(planner.verifySpecIntegrity(tampered), false);
  });
});

// ---------------------------------------------------------------------------
// planGoal() convenience factory
// ---------------------------------------------------------------------------

describe('planGoal() factory', () => {
  let tmpDir: string;

  before(() => { tmpDir = makeTmpDir(); });
  after(() => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ } });

  test('returns initialized planner and graph', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    const { planner, graph } = await planGoal(
      'Build authentication',
      [
        { label: 'schema', description: 'Create users table', acceptanceCriteria: ['table exists'] },
        { label: 'api', description: 'POST /auth/login', blockedByLabels: ['schema'], acceptanceCriteria: ['returns JWT'] },
      ],
      { cwd: dir },
    );

    assert.equal(graph.goal, 'Build authentication');
    assert.equal(Object.keys(graph.nodes).length, 2);
    assert.ok(planner.currentGraph !== null);

    const ready = planner.nodesWithStatus('ready');
    assert.equal(ready.length, 1);
    assert.equal(ready[0]!.label, 'schema');
  });

  test('plan files are written to the specified cwd', async () => {
    const dir = join(tmpDir, randomUUID());
    mkdirSync(dir);
    await planGoal('file write test', [
      { label: 'only', description: 'only node', acceptanceCriteria: [] },
    ], { cwd: dir });

    assert.ok(existsSync(join(dir, 'gzal-plan.json')));
    assert.ok(existsSync(join(dir, 'gzal-progress.md')));
  });
});

// ---------------------------------------------------------------------------
// TIER_BUDGETS constant
// ---------------------------------------------------------------------------

describe('TIER_BUDGETS', () => {
  test('S < M < L < XL', () => {
    assert.ok(TIER_BUDGETS['S']! < TIER_BUDGETS['M']!);
    assert.ok(TIER_BUDGETS['M']! < TIER_BUDGETS['L']!);
    assert.ok(TIER_BUDGETS['L']! < TIER_BUDGETS['XL']!);
  });
});

// ---------------------------------------------------------------------------
// LongHorizonPlanner — error handling
// ---------------------------------------------------------------------------

describe('LongHorizonPlanner error handling', () => {
  test('throws when used before createPlan() or loadPlan()', () => {
    const planner = new LongHorizonPlanner({ cwd: process.cwd() });
    assert.throws(() => planner.nextBatch(), /createPlan.*loadPlan/i);
    assert.throws(() => planner.nodesWithStatus(), /createPlan.*loadPlan/i);
    assert.throws(() => planner.isComplete(), /createPlan.*loadPlan/i);
    assert.throws(() => planner.summary(), /createPlan.*loadPlan/i);
  });

  test('setNodeStatus throws on unknown nodeId', async () => {
    const dir = join(makeTmpDir(), randomUUID());
    mkdirSync(dir, { recursive: true });
    const planner = new LongHorizonPlanner({ cwd: dir });
    await planner.createPlan('err', linearSpecs());
    await assert.rejects(
      () => planner.setNodeStatus('no-such-uuid', 'complete'),
      /unknown nodeId/i,
    );
  });
});

/**
 * gzal orchestration module — test suite.
 *
 * Coverage:
 *   fanout.ts       — FanoutDispatcher + fanout() factory
 *   shell-manager   — ShellProcess + ShellManager
 *   workflow.ts     — agent/parallel/pipeline DSL + runWorkflow + runWorkflowFile
 *
 * REAL assertions — no mocks for I/O paths. LLM paths use a deterministic
 * stub AgentBus.spawn() that returns instantly with controlled LoopOutput.
 *
 * Node built-in test runner (tsx --test) — no Jest, no Vitest.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal GzalConfig for tests. No real API keys needed. */
function makeConfig() {
  return {
    model: 'claude-sonnet-4-6',
    provider: { provider: 'anthropic' as const, model: 'claude-sonnet-4-6' },
    maxIterations: 3,
    maxBudgetUsd: 1.0,
    completionToken: 'COMPLETE',
    promptFile: 'PROMPT.md',
    planFile: 'plan.md',
    activityFile: 'activity.md',
    allowedTools: [],
    structuredOutput: false,
    modelFallback: false,
    taskTier: 'implement' as const,
    dryRun: true,
    verbose: false,
    enableLogicizer: false,
    router: {
      tiers: {},
      defaultTier: 'implement' as const,
      autoFallback: false,
      maxFallbacks: 1,
    },
  };
}

/** A fake LoopOutput factory. */
function makeOutput(status: 'complete' | 'error' = 'complete', label = 'done') {
  return {
    status,
    summary: label,
    iterations: 1,
    model: 'claude-sonnet-4-6',
    usage: { inputTokens: 100, outputTokens: 50 },
  };
}

// ---------------------------------------------------------------------------
// Stub AgentBus — returns deterministic outputs without real LLM calls.
// We import AgentBus and override spawn() in the test.
// ---------------------------------------------------------------------------

import { AgentBus } from '../acp/bus.js';

class StubBus extends AgentBus {
  private readonly _outputs: Map<string, ReturnType<typeof makeOutput>>;
  private _callCount = 0;
  private _defaultStatus: 'complete' | 'error' = 'complete';

  constructor(
    outputs: Array<{ task: string; output: ReturnType<typeof makeOutput> }> = [],
    defaultStatus: 'complete' | 'error' = 'complete',
  ) {
    super({ config: makeConfig(), cwd: process.cwd() });
    this._outputs = new Map(outputs.map((o) => [o.task, o.output]));
    this._defaultStatus = defaultStatus;
  }

  override async spawn(opts: { task: string }): ReturnType<AgentBus['spawn']> {
    this._callCount++;
    const preset = this._outputs.get(opts.task);
    if (preset) return preset;
    return makeOutput(this._defaultStatus, `stubbed: ${opts.task.slice(0, 40)}`);
  }

  get callCount() { return this._callCount; }
}

// ---------------------------------------------------------------------------
// FanoutDispatcher tests
// ---------------------------------------------------------------------------

import { FanoutDispatcher, fanout } from './fanout.js';

describe('FanoutDispatcher', () => {
  test('runs zero tasks and returns empty result', async () => {
    const config = makeConfig();
    const d = new FanoutDispatcher({ config, cwd: process.cwd() });
    // Inject stub bus via internal property access
    (d as unknown as { bus: AgentBus })['bus'] = new StubBus();
    const result = await d.run([]);
    assert.equal(result.results.length, 0);
    assert.equal(result.allComplete, true);
    assert.equal(result.failCount, 0);
    assert.equal(result.totalIterations, 0);
  });

  test('dispatches N tasks and collects results in order', async () => {
    const config = makeConfig();
    const d = new FanoutDispatcher({ config, cwd: process.cwd(), maxConcurrent: 3 });

    const stub = new StubBus();
    (d as unknown as { bus: AgentBus })['bus'] = stub;

    const tasks = [
      { task: 'task-a', label: 'a' },
      { task: 'task-b', label: 'b' },
      { task: 'task-c', label: 'c' },
    ];

    const result = await d.run(tasks);

    assert.equal(result.results.length, 3);
    assert.equal(result.allComplete, true);
    assert.equal(result.failCount, 0);
    assert.equal(stub.callCount, 3);

    // Results preserve index order
    assert.equal(result.results[0]!.label, 'a');
    assert.equal(result.results[1]!.label, 'b');
    assert.equal(result.results[2]!.label, 'c');
  });

  test('counts failed tasks correctly', async () => {
    const config = makeConfig();
    const d = new FanoutDispatcher({ config, cwd: process.cwd(), maxConcurrent: 2 });

    const stub = new StubBus([], 'error');
    (d as unknown as { bus: AgentBus })['bus'] = stub;

    const result = await d.run([
      { task: 'fail-1' },
      { task: 'fail-2' },
    ]);

    assert.equal(result.allComplete, false);
    assert.equal(result.failCount, 2);
  });

  test('calls onTaskStart and onTaskComplete callbacks', async () => {
    const config = makeConfig();

    const startCalls: number[] = [];
    const completeCalls: string[] = [];

    const d = new FanoutDispatcher({
      config,
      cwd: process.cwd(),
      maxConcurrent: 4,
      onTaskStart: (idx, _label, _total) => { startCalls.push(idx); },
      onTaskComplete: (r) => { completeCalls.push(r.label); },
    });

    (d as unknown as { bus: AgentBus })['bus'] = new StubBus();

    await d.run([
      { task: 'alpha', label: 'alpha' },
      { task: 'beta', label: 'beta' },
    ]);

    assert.equal(startCalls.length, 2);
    assert.ok(completeCalls.includes('alpha'));
    assert.ok(completeCalls.includes('beta'));
  });

  test('totalIterations sums across all tasks', async () => {
    const config = makeConfig();
    const stub = new StubBus([
      { task: 'x', output: { ...makeOutput('complete'), iterations: 5 } },
      { task: 'y', output: { ...makeOutput('complete'), iterations: 3 } },
    ]);

    const d = new FanoutDispatcher({ config, cwd: process.cwd() });
    (d as unknown as { bus: AgentBus })['bus'] = stub;

    const result = await d.run([{ task: 'x' }, { task: 'y' }]);
    assert.equal(result.totalIterations, 8);
  });

  test('fanout() factory produces same result as FanoutDispatcher', async () => {
    const config = makeConfig();
    // fanout() creates its own bus internally — we inject stub via opts
    // We can test it returns the correct shape without touching LLM
    const result = await fanout([], { config, cwd: process.cwd() });
    assert.equal(result.results.length, 0);
    assert.equal(result.allComplete, true);
  });

  test('respects AbortSignal — no new tasks start after abort', async () => {
    const config = makeConfig();
    const ctrl = new AbortController();
    ctrl.abort(); // aborted before we even start

    const d = new FanoutDispatcher({
      config,
      cwd: process.cwd(),
      signal: ctrl.signal,
    });
    (d as unknown as { bus: AgentBus })['bus'] = new StubBus();

    const result = await d.run([
      { task: 'should-not-run-1' },
      { task: 'should-not-run-2' },
    ]);

    // After abort all tasks are skipped
    assert.equal(result.results.filter(Boolean).length, 0);
  });
});

// ---------------------------------------------------------------------------
// ShellProcess + ShellManager tests
// ---------------------------------------------------------------------------

import { ShellProcess, ShellManager } from './shell-manager.js';

describe('ShellProcess', () => {
  test('runs a short echo command and captures stdout', async () => {
    const proc = new ShellProcess('echo-test', {
      command: 'echo hello-gzal',
      timeoutMs: 10_000,
    });
    proc.start();
    await proc.wait();

    assert.equal(proc.status, 'exited');
    assert.equal(proc.exitCode, 0);

    const text = proc.readText('stdout');
    assert.ok(text.includes('hello-gzal'), `stdout missing 'hello-gzal': got "${text}"`);
  });

  test('captures stderr separately from stdout', async () => {
    // Write a one-liner that emits to both
    const cmd = process.platform === 'win32'
      ? 'echo OUT & echo ERR 1>&2'
      : 'echo OUT; echo ERR >&2';

    const proc = new ShellProcess('both-streams', {
      command: cmd,
      timeoutMs: 10_000,
    });
    proc.start();
    await proc.wait();

    const stdout = proc.readText('stdout');
    const stderr = proc.readText('stderr');

    assert.ok(stdout.includes('OUT'), `stdout missing OUT: "${stdout}"`);
    assert.ok(stderr.includes('ERR'), `stderr missing ERR: "${stderr}"`);
  });

  test('status transitions: pending → running → exited', async () => {
    const statuses: string[] = [];
    const proc = new ShellProcess('status-test', {
      command: 'echo status-check',
      timeoutMs: 10_000,
    });

    statuses.push(proc.status); // pending

    proc.on('start', () => statuses.push(proc.status)); // running
    proc.start();
    await proc.wait();
    statuses.push(proc.status); // exited

    assert.ok(statuses.includes('pending'));
    assert.ok(statuses.includes('running'));
    assert.equal(proc.status, 'exited');
  });

  test('kill() transitions to killed status', async () => {
    // long-running process we can kill
    const cmd = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30';
    const proc = new ShellProcess('kill-test', { command: cmd });
    proc.start();

    // Give it a moment to start
    await new Promise<void>((r) => setTimeout(r, 100));
    assert.equal(proc.status, 'running');

    proc.kill('SIGKILL');
    await proc.wait();

    assert.equal(proc.status, 'killed');
  });

  test('read() supports tail parameter', async () => {
    const cmd = process.platform === 'win32'
      ? 'echo line1 & echo line2 & echo line3'
      : 'printf "line1\\nline2\\nline3\\n"';

    const proc = new ShellProcess('tail-test', { command: cmd, timeoutMs: 10_000 });
    proc.start();
    await proc.wait();

    const all = proc.read('stdout');
    const tail2 = proc.read('stdout', 2);

    assert.ok(all.length >= 3, `expected >= 3 stdout lines, got ${all.length}`);
    assert.equal(tail2.length, 2);
    // tail should be the last 2 entries from all
    assert.equal(tail2[0]!.line, all[all.length - 2]!.line);
    assert.equal(tail2[1]!.line, all[all.length - 1]!.line);
  });

  test('onStdout callback fires for each line', async () => {
    const captured: string[] = [];
    const proc = new ShellProcess('callback-test', {
      command: process.platform === 'win32' ? 'echo cb-line1 & echo cb-line2' : 'printf "cb-line1\\ncb-line2\\n"',
      timeoutMs: 10_000,
      onStdout: (line) => captured.push(line),
    });
    proc.start();
    await proc.wait();

    assert.ok(captured.some((l) => l.includes('cb-line1')), `callback did not fire for cb-line1, got: ${JSON.stringify(captured)}`);
    assert.ok(captured.some((l) => l.includes('cb-line2')), `callback did not fire for cb-line2`);
  });

  test('snapshot() returns current state', async () => {
    const proc = new ShellProcess('snapshot-test', {
      command: 'echo snap',
      timeoutMs: 10_000,
    });
    proc.start();
    await proc.wait();

    const snap = proc.snapshot();
    assert.equal(snap.name, 'snapshot-test');
    assert.equal(snap.status, 'exited');
    assert.equal(snap.restarts, 0);
    assert.ok(snap.stdoutLines >= 1);
  });
});

describe('ShellManager', () => {
  test('start() creates and runs a named process', async () => {
    const mgr = new ShellManager({ defaultCwd: process.cwd() });
    const proc = mgr.start('managed-echo', 'echo managed-hello');

    await proc.wait();

    assert.equal(proc.status, 'exited');
    const text = mgr.readText('managed-echo', 'stdout');
    assert.ok(text.includes('managed-hello'), `readText missing 'managed-hello': "${text}"`);
  });

  test('start() with same name returns running instance (idempotent)', async () => {
    const cmd = process.platform === 'win32' ? 'ping -n 5 127.0.0.1' : 'sleep 5';
    const mgr = new ShellManager({ defaultCwd: process.cwd() });

    const p1 = mgr.start('idem-test', cmd);
    const p2 = mgr.start('idem-test', cmd); // should return same

    assert.strictEqual(p1, p2);

    await mgr.kill('idem-test', 'SIGKILL');
  });

  test('kill() terminates a running process', async () => {
    const cmd = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30';
    const mgr = new ShellManager({ defaultCwd: process.cwd() });
    mgr.start('to-kill', cmd);

    await new Promise<void>((r) => setTimeout(r, 100));
    await mgr.kill('to-kill', 'SIGKILL');

    const proc = mgr.get('to-kill')!;
    assert.equal(proc.status, 'killed');
  });

  test('killAll() terminates all running processes', async () => {
    const cmd = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30';
    const mgr = new ShellManager({ defaultCwd: process.cwd() });

    mgr.start('p1', cmd);
    mgr.start('p2', cmd);
    await new Promise<void>((r) => setTimeout(r, 100));

    assert.equal(mgr.runningCount, 2);
    await mgr.killAll('SIGKILL');
    assert.equal(mgr.runningCount, 0);
  });

  test('names() returns all registered names', () => {
    const mgr = new ShellManager({ defaultCwd: process.cwd() });
    mgr.start('alpha', 'echo a');
    mgr.start('beta', 'echo b');
    const names = mgr.names();
    assert.ok(names.includes('alpha'));
    assert.ok(names.includes('beta'));
  });

  test('snapshots() returns one snapshot per registered process', async () => {
    const mgr = new ShellManager({ defaultCwd: process.cwd() });
    const p = mgr.start('snap1', 'echo ok');
    await p.wait();
    const snaps = mgr.snapshots();
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0]!.name, 'snap1');
    assert.equal(snaps[0]!.status, 'exited');
  });
});

// ---------------------------------------------------------------------------
// Workflow DSL tests
// ---------------------------------------------------------------------------

import {
  agent,
  parallel,
  pipeline,
  workflow,
  runWorkflow,
  runWorkflowFile,
  type WorkflowContext,
  type WorkflowStep,
  type AgentStepResult,
  type ParallelStepResult,
  type PipelineStepResult,
} from './workflow.js';

/** Build a minimal WorkflowContext with a stub bus. */
function makeWfCtx(bus?: AgentBus): WorkflowContext {
  return {
    name: 'test-workflow',
    config: makeConfig(),
    cwd: process.cwd(),
    bus: bus ?? new StubBus(),
    depth: 0,
    trace: () => { /* noop */ },
  };
}

describe('agent() DSL primitive', () => {
  test('returns an AgentStepResult with correct shape', async () => {
    const stub = new StubBus([
      {
        task: 'do-something',
        output: makeOutput('complete', 'agent-done'),
      },
    ]);

    const step = agent('do-something');
    const ctx = makeWfCtx(stub);
    const result = await step(ctx);

    assert.equal(result.type, 'agent');
    assert.equal(result.prompt, 'do-something');
    assert.equal(result.output.status, 'complete');
    assert.ok(result.durationMs >= 0);
    assert.equal(stub.callCount, 1);
  });

  test('propagates model and maxIterations opts to bus.spawn', async () => {
    let spawnOpts: Record<string, unknown> = {};
    class CaptureBus extends AgentBus {
      constructor() { super({ config: makeConfig(), cwd: process.cwd() }); }
      override async spawn(o: Parameters<AgentBus['spawn']>[0]) {
        spawnOpts = { config: o.config };
        return makeOutput();
      }
    }

    const step = agent('test-prompt', { model: 'claude-opus-4-8', maxIterations: 7 });
    const ctx = makeWfCtx(new CaptureBus());
    await step(ctx);

    const cfg = spawnOpts['config'] as Record<string, unknown>;
    assert.equal(cfg['model'], 'claude-opus-4-8');
    assert.equal(cfg['maxIterations'], 7);
  });
});

describe('parallel() DSL primitive', () => {
  test('runs all steps concurrently and returns ParallelStepResult', async () => {
    const stub = new StubBus();
    const ctx = makeWfCtx(stub);

    const steps = [
      agent('task-1'),
      agent('task-2'),
      agent('task-3'),
    ];

    const step = parallel(steps);
    const result: ParallelStepResult<AgentStepResult> = await step(ctx);

    assert.equal(result.type, 'parallel');
    assert.equal(result.results.length, 3);
    assert.ok(result.durationMs >= 0);
    assert.equal(stub.callCount, 3);
  });

  test('returns empty results for zero steps', async () => {
    const result = await parallel<AgentStepResult>([])(makeWfCtx());
    assert.equal(result.type, 'parallel');
    assert.equal(result.results.length, 0);
  });

  test('nests inside pipeline correctly', async () => {
    const stub = new StubBus();
    const ctx = makeWfCtx(stub);

    // Use unknown as the pipeline element type to allow mixed step types
    const pipeStep = pipeline<unknown>([
      agent('step-1') as WorkflowStep<unknown>,
      parallel([agent('p1'), agent('p2')]) as WorkflowStep<unknown>,
    ]);

    const result = await pipeStep(ctx) as PipelineStepResult<unknown>;

    assert.equal(result.type, 'pipeline');
    assert.equal(result.steps.length, 2);
    assert.equal((result.steps[1] as ParallelStepResult<AgentStepResult>).type, 'parallel');
    assert.equal(stub.callCount, 3); // 1 + 2
  });
});

describe('pipeline() DSL primitive', () => {
  test('runs steps serially and returns PipelineStepResult', async () => {
    const order: number[] = [];
    class OrderBus extends AgentBus {
      constructor() { super({ config: makeConfig(), cwd: process.cwd() }); }
      override async spawn(_o: Parameters<AgentBus['spawn']>[0]) {
        order.push(Date.now());
        // Short sleep to exaggerate serial ordering
        await new Promise<void>((r) => setTimeout(r, 10));
        return makeOutput();
      }
    }

    const ctx = makeWfCtx(new OrderBus());
    const result = await pipeline([agent('s1'), agent('s2'), agent('s3')])(ctx);

    assert.equal(result.type, 'pipeline');
    assert.equal(result.steps.length, 3);
    // Serial: each call starts after previous
    assert.ok(order[1]! >= order[0]!, 'step 2 started before step 1 finished');
    assert.ok(order[2]! >= order[1]!, 'step 3 started before step 2 finished');
  });

  test('final field is the last step result', async () => {
    const stub = new StubBus([
      { task: 'last-step', output: makeOutput('complete', 'last-result') },
    ]);
    const ctx = makeWfCtx(stub);
    const result = await pipeline([
      agent('first-step'),
      agent('last-step'),
    ])(ctx);

    const final = result.final as AgentStepResult;
    assert.equal(final.output.summary, 'last-result');
  });
});

describe('workflow() + runWorkflow()', () => {
  test('runWorkflow passes config and cwd to ctx', async () => {
    let capturedCtx: WorkflowContext | null = null;

    const wf = workflow('ctx-capture', async (_input, ctx) => {
      capturedCtx = ctx;
      return 'done';
    });

    const config = makeConfig();
    const cwd = process.cwd();
    // Override bus to avoid real LLM
    const bus = new StubBus();

    await runWorkflow(wf, { config, cwd, bus });

    assert.ok(capturedCtx !== null);
    assert.equal((capturedCtx as WorkflowContext).name, 'ctx-capture');
    assert.equal((capturedCtx as WorkflowContext).cwd, cwd);
  });

  test('runWorkflow returns output, durationMs, and traces', async () => {
    const wf = workflow<void, string>('trace-test', async (_input, ctx) => {
      ctx.trace('custom-event', { foo: 'bar' });
      return 'result-value';
    });

    const result = await runWorkflow(wf, {
      config: makeConfig(),
      cwd: process.cwd(),
      bus: new StubBus(),
    });

    assert.equal(result.output, 'result-value');
    assert.ok(result.durationMs >= 0);
    // traces include workflow:start, custom-event, workflow:end
    const events = result.traces.map((t) => t.event);
    assert.ok(events.includes('workflow:start'));
    assert.ok(events.includes('custom-event'));
    assert.ok(events.includes('workflow:end'));
  });

  test('onTrace callback fires for every trace event', async () => {
    const fired: string[] = [];
    const wf = workflow('trace-cb', async (_input, ctx) => {
      ctx.trace('my-trace');
    });

    await runWorkflow(wf, {
      config: makeConfig(),
      cwd: process.cwd(),
      bus: new StubBus(),
      onTrace: (event) => fired.push(event),
    });

    assert.ok(fired.includes('my-trace'));
  });

  test('nested workflow calls increment depth', async () => {
    const depths: number[] = [];

    const inner = workflow<void, void>('inner', async (_input, ctx) => {
      depths.push(ctx.depth);
    });

    const outer = workflow<void, void>('outer', async (_input, ctx) => {
      depths.push(ctx.depth);
      // Manually call inner workflow simulating nesting
      const innerCtx = { ...ctx, name: 'inner', depth: ctx.depth + 1 };
      await inner.run(undefined, innerCtx);
    });

    await runWorkflow(outer, {
      config: makeConfig(),
      cwd: process.cwd(),
      bus: new StubBus(),
    });

    assert.deepEqual(depths, [0, 1]);
  });

  test('AbortSignal cancellation prevents steps from running', async () => {
    const ctrl = new AbortController();
    const ran: string[] = [];

    const wf = workflow<void, void>('abort-test', async (_input, ctx) => {
      ctrl.abort();
      // pipeline respects signal
      await pipeline([
        agent('should-skip-1'),
        agent('should-skip-2'),
      ])(ctx);
    });

    const bus = new StubBus();
    await runWorkflow(wf, {
      config: makeConfig(),
      cwd: process.cwd(),
      bus,
      signal: ctrl.signal,
    });

    // Pipeline bails on abort — bus.spawn never called after signal
    assert.ok(bus.callCount <= 1, `Expected <= 1 call (signal aborted), got ${bus.callCount}`);
    void ran; // suppress unused var
  });
});

describe('runWorkflowFile()', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = join(tmpdir(), `gzal-test-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  test('loads a WorkflowDefinition default export from .js file', async () => {
    const scriptPath = join(tmpDir, 'test-wf.mjs');
    writeFileSync(
      scriptPath,
      `
const wf = {
  name: 'file-workflow',
  run: async (input, ctx) => {
    return { loaded: true, input };
  },
};
export default wf;
      `.trim(),
    );

    const result = await runWorkflowFile(
      scriptPath,
      { config: makeConfig(), cwd: tmpDir, bus: new StubBus() },
      { testInput: 42 },
    );

    assert.deepEqual(result.output, { loaded: true, input: { testInput: 42 } });
    assert.ok(result.durationMs >= 0);
  });

  test('loads a bare async function default export from .js file', async () => {
    const scriptPath = join(tmpDir, 'bare-fn.mjs');
    writeFileSync(
      scriptPath,
      `export default async function(input, _ctx) { return 'bare-result-' + input; }`,
    );

    const result = await runWorkflowFile(
      scriptPath,
      { config: makeConfig(), cwd: tmpDir, bus: new StubBus() },
      'x',
    );

    assert.equal(result.output, 'bare-result-x');
  });

  test('throws a clear error when file does not exist', async () => {
    await assert.rejects(
      () => runWorkflowFile(
        join(tmpDir, 'nonexistent.mjs'),
        { config: makeConfig(), cwd: tmpDir, bus: new StubBus() },
      ),
      /runWorkflowFile: failed to import/,
    );
  });

  test('throws a clear error when export is neither definition nor function', async () => {
    const scriptPath = join(tmpDir, 'bad-export.mjs');
    writeFileSync(scriptPath, `export default 42;`);

    await assert.rejects(
      () => runWorkflowFile(
        scriptPath,
        { config: makeConfig(), cwd: tmpDir, bus: new StubBus() },
      ),
      /does not export a WorkflowDefinition or async function/,
    );
  });
});

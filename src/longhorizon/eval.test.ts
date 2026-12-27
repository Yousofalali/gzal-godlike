/**
 * gzal Long-Horizon Eval — test suite.
 *
 * REAL long-horizon eval: no mocks for the EvalRunner logic, checkpoint I/O,
 * fixture loading, or budget accounting. LLM calls are stubbed via a
 * controlled Orchestrator replacement — we prove the harness mechanics
 * (state machine, checkpoints, recovery cycles, budget enforcement, file
 * detection) are correct WITHOUT burning tokens on every test run.
 *
 * A separate integration test at the bottom (skipped by default) exercises
 * the real Orchestrator against the scaffold-tiny-cli fixture — run it with:
 *   GZAL_EVAL_INTEGRATION=1 tsx --test src/longhorizon/eval.test.ts
 *
 * Test runner: Node built-in (tsx --test) — no Jest/Vitest.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  EvalRunner,
  runEval,
  loadFixture,
  fixtureFingerprint,
  BUDGET_TIERS,
  type EvalFixture,
  type EvalResult,
  type EvalRunnerOptions,
  type EvalProgressEvent,
} from './eval.js';

import type { GzalConfig } from '../config.js';
import type { LoopOutput } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(): GzalConfig {
  return {
    model: 'claude-sonnet-4-6',
    provider: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    maxIterations: 5,
    maxBudgetUsd: 1.0,
    completionToken: 'COMPLETE',
    promptFile: 'PROMPT.md',
    planFile: 'plan.md',
    activityFile: 'activity.md',
    allowedTools: [],
    structuredOutput: false,
    modelFallback: false,
    taskTier: 'implement',
    dryRun: false,
    verbose: false,
    enableLogicizer: false,
    router: {
      tiers: {},
      defaultTier: 'implement',
      autoFallback: false,
      maxFallbacks: 1,
    },
  };
}

function makeFixture(overrides: Partial<EvalFixture> = {}): EvalFixture {
  return {
    id: 'test-fixture',
    description: 'Test fixture for unit tests',
    task: 'Create a file called hello.txt with the content "hello" and then output COMPLETE',
    acceptance_criteria: ['hello.txt exists', 'hello.txt contains "hello"'],
    complexity: 'S',
    expected_steps: 2,
    expected_files: ['hello.txt'],
    budget_tier: 'S',
    max_tokens: 5000,
    completion_token: 'COMPLETE',
    ...overrides,
  };
}

/**
 * Controlled stub Orchestrator factory.
 * We monkey-patch EvalRunner._runOrchestrator to return controlled LoopOutputs
 * and optionally write files to the sandbox.
 */
function makeControlledRunner(
  outputs: Array<LoopOutput | ((sandboxDir: string) => LoopOutput)>,
  opts: Partial<EvalRunnerOptions> = {},
): { runner: EvalRunner; invocations: number[] } {
  const invocations: number[] = [];
  let callIndex = 0;

  const config = makeConfig();
  const runner = new EvalRunner({
    config,
    cwd: process.cwd(),
    ...opts,
  });

  // Override the private runOrchestrator method
  (runner as unknown as {
    runOrchestrator: (
      task: string,
      config: GzalConfig,
      sandboxDir: string,
      evalId: string,
      onIter: (i: number, m: number) => void,
    ) => Promise<LoopOutput>;
  })['runOrchestrator'] = async (
    _task: string,
    _config: GzalConfig,
    sandboxDir: string,
    _evalId: string,
    onIter: (i: number, m: number) => void,
  ): Promise<LoopOutput> => {
    const i = callIndex++;
    invocations.push(i);

    const outputFactory = outputs[i] ?? outputs[outputs.length - 1]!;
    const output = typeof outputFactory === 'function'
      ? outputFactory(sandboxDir)
      : outputFactory;

    // Simulate 1 iteration callback for each call
    onIter(1, 5);

    return output;
  };

  return { runner, invocations };
}

function makeOutput(
  status: LoopOutput['status'] = 'complete',
  summary?: string,
): LoopOutput {
  // Default summary: include 'COMPLETE' token ONLY for complete status.
  // Other statuses must NOT include the token or the eval loop short-circuits.
  const defaultSummary = status === 'complete' ? 'done COMPLETE' : `finished with status=${status}`;
  return {
    status,
    summary: summary ?? defaultSummary,
    completionToken: status === 'complete' ? 'COMPLETE' : undefined,
    iterations: 1,
    model: 'claude-sonnet-4-6',
    usage: { inputTokens: 200, outputTokens: 100 },
  };
}

// ---------------------------------------------------------------------------
// BUDGET_TIERS constant
// ---------------------------------------------------------------------------

describe('BUDGET_TIERS', () => {
  test('S tier has maxTokens=50000 and maxIterations=15', () => {
    assert.equal(BUDGET_TIERS.S.maxTokens, 50_000);
    assert.equal(BUDGET_TIERS.S.maxIterations, 15);
    assert.equal(BUDGET_TIERS.S.agents, 1);
  });

  test('all tiers are present and M > S, L > M, XL > L', () => {
    assert.ok(BUDGET_TIERS.M.maxTokens > BUDGET_TIERS.S.maxTokens, 'M > S');
    assert.ok(BUDGET_TIERS.L.maxTokens > BUDGET_TIERS.M.maxTokens, 'L > M');
    assert.ok(BUDGET_TIERS.XL.maxTokens > BUDGET_TIERS.L.maxTokens, 'XL > L');
  });
});

// ---------------------------------------------------------------------------
// loadFixture
// ---------------------------------------------------------------------------

describe('loadFixture', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = join(tmpdir(), `gzal-eval-test-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  test('loads a valid fixture JSON file', () => {
    const fixture = makeFixture({ id: 'load-test' });
    const path = join(tmpDir, 'fixture.json');
    writeFileSync(path, JSON.stringify(fixture), 'utf-8');

    const loaded = loadFixture(path);
    assert.equal(loaded.id, 'load-test');
    assert.equal(loaded.budget_tier, 'S');
    assert.ok(Array.isArray(loaded.acceptance_criteria));
  });

  test('throws if file does not exist', () => {
    assert.throws(
      () => loadFixture(join(tmpDir, 'nonexistent.json')),
      /not found/,
    );
  });

  test('throws if JSON is invalid', () => {
    const path = join(tmpDir, 'bad.json');
    writeFileSync(path, 'NOT JSON', 'utf-8');
    assert.throws(
      () => loadFixture(path),
      /invalid JSON/,
    );
  });

  test('throws if required fields are missing', () => {
    const path = join(tmpDir, 'minimal.json');
    writeFileSync(path, JSON.stringify({ id: 'x' }), 'utf-8');
    assert.throws(
      () => loadFixture(path),
      /missing required fields/,
    );
  });

  test('applies defaults for optional fields', () => {
    const minimal = {
      id: 'min',
      task: 'do something',
      acceptance_criteria: ['check'],
      budget_tier: 'M',
    };
    const path = join(tmpDir, 'minimal-valid.json');
    writeFileSync(path, JSON.stringify(minimal), 'utf-8');

    const loaded = loadFixture(path);
    assert.equal(loaded.complexity, 'S');
    assert.equal(loaded.expected_steps, 5);
    assert.deepEqual(loaded.expected_files, []);
    assert.equal(loaded.completion_token, 'COMPLETE');
  });
});

// ---------------------------------------------------------------------------
// fixtureFingerprint
// ---------------------------------------------------------------------------

describe('fixtureFingerprint', () => {
  test('returns a 16-char hex string', () => {
    const fp = fixtureFingerprint(makeFixture());
    assert.match(fp, /^[0-9a-f]{16}$/);
  });

  test('same fixture produces same fingerprint', () => {
    const f = makeFixture();
    assert.equal(fixtureFingerprint(f), fixtureFingerprint(f));
  });

  test('different task produces different fingerprint', () => {
    const f1 = makeFixture({ task: 'task one' });
    const f2 = makeFixture({ task: 'task two' });
    assert.notEqual(fixtureFingerprint(f1), fixtureFingerprint(f2));
  });

  test('different criteria produces different fingerprint', () => {
    const f1 = makeFixture({ acceptance_criteria: ['A'] });
    const f2 = makeFixture({ acceptance_criteria: ['B'] });
    assert.notEqual(fixtureFingerprint(f1), fixtureFingerprint(f2));
  });
});

// ---------------------------------------------------------------------------
// EvalRunner — happy path
// ---------------------------------------------------------------------------

describe('EvalRunner — happy path', () => {
  test('returns pass status when Orchestrator emits completion token', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete', 'done COMPLETE')]);
    const fixture = makeFixture({ expected_files: [] });
    const result = await runner.run(fixture);

    assert.equal(result.status, 'pass');
    assert.equal(result.completionTokenFound, true);
    assert.equal(result.recoveriesUsed, 0);
    assert.equal(result.fixtureId, 'test-fixture');
  });

  test('iterationsConsumed equals total iterations across all attempts', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const result = await runner.run(makeFixture({ expected_files: [] }));

    // Our stub fires onIter(1, 5) once per call → iterationsConsumed = 1
    assert.equal(result.iterationsConsumed, 1);
  });

  test('token usage is accumulated from Orchestrator usage', async () => {
    const output = makeOutput('complete');
    // usage: { inputTokens: 200, outputTokens: 100 }
    const { runner } = makeControlledRunner([output]);
    const result = await runner.run(makeFixture({ expected_files: [] }));

    assert.equal(result.tokenUsage.inputTokens, 200);
    assert.equal(result.tokenUsage.outputTokens, 100);
    assert.equal(result.withinBudget, true); // 300 << 5000
  });

  test('result includes sandboxDir and checkpointPath', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const result = await runner.run(makeFixture({ expected_files: [] }));

    assert.ok(result.sandboxDir.length > 0, 'sandboxDir is set');
    assert.ok(result.checkpointPath.includes('gzal-eval-state.json'), 'checkpointPath correct');
  });

  test('verdict string includes status and token info', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const result = await runner.run(makeFixture({ expected_files: [] }));

    assert.ok(result.verdict.includes('status=pass'), `verdict: ${result.verdict}`);
    assert.ok(result.verdict.includes('iter='), `verdict: ${result.verdict}`);
    assert.ok(result.verdict.includes('tokens='), `verdict: ${result.verdict}`);
  });
});

// ---------------------------------------------------------------------------
// EvalRunner — file detection
// ---------------------------------------------------------------------------

describe('EvalRunner — file detection', () => {
  test('pass when expected file is produced by the agent', async () => {
    const writeFile = (sandboxDir: string): LoopOutput => {
      writeFileSync(join(sandboxDir, 'hello.txt'), 'hello', 'utf-8');
      return makeOutput('complete');
    };
    const { runner } = makeControlledRunner([writeFile]);
    const fixture = makeFixture({ expected_files: ['hello.txt'] });
    const result = await runner.run(fixture);

    assert.equal(result.status, 'pass');
    assert.equal(result.missingFiles.length, 0);
    assert.ok(result.filesProduced.includes('hello.txt'));
  });

  test('partial when completion token found but file missing', async () => {
    // Agent emits completion token but does NOT write the file
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const fixture = makeFixture({ expected_files: ['missing.txt'] });
    const result = await runner.run(fixture);

    assert.equal(result.status, 'partial');
    assert.equal(result.missingFiles.length, 1);
    assert.equal(result.missingFiles[0]!.expected, 'missing.txt');
  });

  test('filesProduced lists all files written to sandbox', async () => {
    const writeFiles = (sandboxDir: string): LoopOutput => {
      mkdirSync(join(sandboxDir, 'src'), { recursive: true });
      writeFileSync(join(sandboxDir, 'src', 'a.ts'), '', 'utf-8');
      writeFileSync(join(sandboxDir, 'src', 'b.ts'), '', 'utf-8');
      writeFileSync(join(sandboxDir, 'package.json'), '{}', 'utf-8');
      return makeOutput('complete');
    };
    const { runner } = makeControlledRunner([writeFiles]);
    const fixture = makeFixture({ expected_files: ['src/a.ts', 'src/b.ts', 'package.json'] });
    const result = await runner.run(fixture);

    assert.ok(result.filesProduced.length >= 3, `expected >= 3 files, got: ${result.filesProduced.join(',')}`);
    assert.ok(result.filesProduced.some((f) => f.includes('a.ts')));
    assert.ok(result.filesProduced.some((f) => f.includes('b.ts')));
  });

  test('gzal-eval-state.json is excluded from filesProduced', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const result = await runner.run(makeFixture({ expected_files: [] }));
    assert.ok(
      !result.filesProduced.includes('gzal-eval-state.json'),
      `checkpoint should not appear in filesProduced`,
    );
  });
});

// ---------------------------------------------------------------------------
// EvalRunner — recovery cycles (REQ-04 generator-evaluator max cycles = 3)
// ---------------------------------------------------------------------------

describe('EvalRunner — recovery cycles', () => {
  test('retries after error status and succeeds on second attempt', async () => {
    const { runner, invocations } = makeControlledRunner([
      makeOutput('error', 'something went wrong'),
      makeOutput('complete'),
    ]);
    const result = await runner.run(makeFixture({ expected_files: [] }));

    assert.equal(result.status, 'pass');
    assert.equal(result.recoveriesUsed, 1);
    assert.equal(invocations.length, 2, 'Orchestrator called twice');
    assert.equal(result.recoveryEvents.length, 1);
    assert.equal(result.recoveryEvents[0]!.previousStatus, 'error');
  });

  test('fails after maxRecoveries attempts exhausted', async () => {
    const { runner } = makeControlledRunner(
      [makeOutput('error', 'always fails')],
      { maxRecoveries: 2 },
    );
    const result = await runner.run(makeFixture({ expected_files: [] }));

    // After 3 attempts (0 + 2 recoveries) all failed → status = 'error' or 'partial'
    assert.ok(
      result.status === 'error' || result.status === 'partial' || result.status === 'fail',
      `Expected error/partial/fail, got: ${result.status}`,
    );
    assert.equal(result.recoveriesUsed, 2);
  });

  test('recoveryEvents contains reason from failed LoopOutput summary', async () => {
    const { runner } = makeControlledRunner([
      makeOutput('error', 'specific failure reason xyz'),
      makeOutput('complete'),
    ]);
    const result = await runner.run(makeFixture({ expected_files: [] }));

    assert.equal(result.recoveryEvents.length, 1);
    assert.ok(
      result.recoveryEvents[0]!.reason.includes('specific failure reason xyz'),
      `reason: ${result.recoveryEvents[0]!.reason}`,
    );
  });

  test('AbortSignal stops eval before maxRecoveries', async () => {
    const ctrl = new AbortController();
    ctrl.abort(); // abort before starting

    const { runner } = makeControlledRunner(
      [makeOutput('error')],
      { maxRecoveries: 5, signal: ctrl.signal },
    );
    const result = await runner.run(makeFixture({ expected_files: [] }));

    assert.ok(
      result.status === 'error' || result.status === 'partial' || result.status === 'fail',
      `Expected non-pass, got: ${result.status}`,
    );
    // With aborted signal, recovery loop should not run
    assert.ok(result.recoveriesUsed <= 1, `Expected <= 1 recovery, got ${result.recoveriesUsed}`);
  });
});

// ---------------------------------------------------------------------------
// EvalRunner — budget enforcement (REQ-06)
// ---------------------------------------------------------------------------

describe('EvalRunner — budget enforcement', () => {
  test('budget_exceeded when tokens consumed exceeds fixture max_tokens', async () => {
    // Each call consumes 200 in + 100 out = 300 tokens
    // Set max_tokens = 250 → second call exceeds budget
    const heavyOutput: LoopOutput = {
      status: 'error',
      summary: 'not done yet',
      iterations: 1,
      model: 'claude-sonnet-4-6',
      usage: { inputTokens: 200, outputTokens: 100 }, // 300 tokens
    };

    const { runner } = makeControlledRunner([heavyOutput, heavyOutput, heavyOutput], { maxRecoveries: 5 });
    const fixture = makeFixture({ max_tokens: 250, expected_files: [] });
    const result = await runner.run(fixture);

    // After first call: 300 tokens > 250 budget → budget_exceeded on second attempt
    assert.equal(result.status, 'budget_exceeded', `Expected budget_exceeded, got: ${result.status}`);
  });

  test('withinBudget is true when tokens are under cap', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const fixture = makeFixture({ max_tokens: 10_000, expected_files: [] });
    const result = await runner.run(fixture);

    assert.equal(result.withinBudget, true);
  });

  test('tokenBudget in result matches fixture max_tokens', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const fixture = makeFixture({ max_tokens: 7777, expected_files: [] });
    const result = await runner.run(fixture);

    assert.equal(result.tokenBudget, 7777);
  });

  test('tokenBudget falls back to BUDGET_TIERS default when max_tokens not set', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    // Remove max_tokens from fixture
    const fixture: EvalFixture = {
      id: 'no-max',
      description: 'no max_tokens',
      task: 'do it',
      acceptance_criteria: ['done'],
      complexity: 'S',
      expected_steps: 1,
      expected_files: [],
      budget_tier: 'M', // M tier default = 200K
      completion_token: 'COMPLETE',
    };
    const result = await runner.run(fixture);

    assert.equal(result.tokenBudget, BUDGET_TIERS.M.maxTokens);
  });
});

// ---------------------------------------------------------------------------
// EvalRunner — checkpoint file (REQ-01 durable state)
// ---------------------------------------------------------------------------

describe('EvalRunner — checkpoint file', () => {
  test('checkpoint file is written and parseable after eval', async () => {
    const { runner } = makeControlledRunner([makeOutput('complete')]);
    const result = await runner.run(makeFixture({ expected_files: [] }));

    assert.ok(existsSync(result.checkpointPath), `checkpoint not found at ${result.checkpointPath}`);
    const raw = readFileSync(result.checkpointPath, 'utf-8');
    const cp = JSON.parse(raw) as { phase: string; evalId: string; fixtureId: string };

    assert.equal(cp.evalId, result.evalId);
    assert.equal(cp.fixtureId, result.fixtureId);
    assert.equal(cp.phase, 'complete');
  });

  test('checkpoint phase=started is written before Orchestrator first runs', async () => {
    let phaseAtStart = '';
    const capturePhase = (sandboxDir: string): LoopOutput => {
      const cpPath = join(sandboxDir, 'gzal-eval-state.json');
      if (existsSync(cpPath)) {
        const cp = JSON.parse(readFileSync(cpPath, 'utf-8')) as { phase: string };
        phaseAtStart = cp.phase;
      }
      return makeOutput('complete');
    };

    const { runner } = makeControlledRunner([capturePhase]);
    await runner.run(makeFixture({ expected_files: [] }));

    // The checkpoint before first Orchestrator call should be 'started'
    // (or 'iteration' if onIter was called inside capturePhase — either is fine)
    assert.ok(
      phaseAtStart === 'started' || phaseAtStart === 'iteration',
      `Expected 'started' or 'iteration', got: '${phaseAtStart}'`,
    );
  });
});

// ---------------------------------------------------------------------------
// EvalRunner — progress events
// ---------------------------------------------------------------------------

describe('EvalRunner — progress events', () => {
  test('eval_started event fires with evalId and sandboxDir', async () => {
    const events: EvalProgressEvent[] = [];
    const { runner } = makeControlledRunner(
      [makeOutput('complete')],
      { onProgress: (e) => events.push(e) },
    );
    const result = await runner.run(makeFixture({ expected_files: [] }));

    const started = events.find((e) => e.type === 'eval_started');
    assert.ok(started, 'eval_started event not fired');
    assert.equal((started as Extract<EvalProgressEvent, { type: 'eval_started' }>).evalId, result.evalId);
    assert.ok((started as Extract<EvalProgressEvent, { type: 'eval_started' }>).sandboxDir.length > 0);
  });

  test('eval_complete event fires with correct status', async () => {
    const events: EvalProgressEvent[] = [];
    const { runner } = makeControlledRunner(
      [makeOutput('complete')],
      { onProgress: (e) => events.push(e) },
    );
    await runner.run(makeFixture({ expected_files: [] }));

    const completed = events.find((e) => e.type === 'eval_complete');
    assert.ok(completed, 'eval_complete event not fired');
    assert.equal(
      (completed as Extract<EvalProgressEvent, { type: 'eval_complete' }>).status,
      'pass',
    );
  });

  test('recovery event fires when Orchestrator returns error then succeeds', async () => {
    const events: EvalProgressEvent[] = [];
    const { runner } = makeControlledRunner(
      [makeOutput('error'), makeOutput('complete')],
      { onProgress: (e) => events.push(e) },
    );
    await runner.run(makeFixture({ expected_files: [] }));

    const recoveryEvts = events.filter((e) => e.type === 'recovery');
    assert.equal(recoveryEvts.length, 1, `Expected 1 recovery event, got ${recoveryEvts.length}`);
  });

  test('iteration events fire for each Orchestrator iteration callback', async () => {
    const events: EvalProgressEvent[] = [];
    const { runner } = makeControlledRunner(
      [makeOutput('complete')],
      { onProgress: (e) => events.push(e) },
    );
    await runner.run(makeFixture({ expected_files: [] }));

    const iterEvents = events.filter((e) => e.type === 'iteration');
    assert.ok(iterEvents.length >= 1, `Expected >= 1 iteration event, got ${iterEvents.length}`);
  });
});

// ---------------------------------------------------------------------------
// runEval convenience factory
// ---------------------------------------------------------------------------

describe('runEval()', () => {
  test('returns EvalResult with same structure as EvalRunner.run()', async () => {
    // We can't easily inject a stub via runEval, so test the shape with a
    // fixture that has no expected_files and a deliberately tiny budget.
    // The Orchestrator won't actually run (no API key in test env) — it will
    // fall back to subprocess which will also fail — so we just check the
    // result shape survives any terminal status.
    const fixture = makeFixture({
      expected_files: [],
      max_tokens: 1, // budget so small any usage would exceed it
    });

    // Use dryRun so the Orchestrator short-circuits before any real LLM call
    const config = makeConfig();
    config.dryRun = true;

    const result = await runEval(fixture, { config, cwd: process.cwd(), maxRecoveries: 0 });

    // Shape assertions — regardless of terminal status
    assert.ok(typeof result.evalId === 'string');
    assert.ok(typeof result.fixtureId === 'string');
    assert.ok(typeof result.status === 'string');
    assert.ok(typeof result.iterationsConsumed === 'number');
    assert.ok(typeof result.recoveriesUsed === 'number');
    assert.ok(typeof result.elapsedMs === 'number');
    assert.ok(typeof result.verdict === 'string');
    assert.ok(typeof result.sandboxDir === 'string');
    assert.ok(typeof result.checkpointPath === 'string');
    assert.ok(Array.isArray(result.recoveryEvents));
    assert.ok(Array.isArray(result.missingFiles));
    assert.ok(Array.isArray(result.filesProduced));
  });
});

// ---------------------------------------------------------------------------
// Fixture file — real fixture JSON loaded from disk
// ---------------------------------------------------------------------------

describe('Real fixture: scaffold-tiny-cli.json', () => {
  test('fixture file exists and loads without error', () => {
    const fixturePath = join(process.cwd(), 'fixtures', 'scaffold-tiny-cli.json');
    // Only attempt if in the gzal repo root
    if (!existsSync(fixturePath)) {
      // Skip gracefully if CWD is not the gzal repo
      return;
    }
    const fixture = loadFixture(fixturePath);
    assert.equal(fixture.id, 'scaffold-tiny-cli');
    assert.equal(fixture.budget_tier, 'S');
    assert.ok(fixture.task.length > 20, 'task is non-trivial');
    assert.ok(fixture.acceptance_criteria.length >= 1);
    assert.ok(fixture.expected_files.length >= 1);
  });

  test('scaffold-tiny-cli fingerprint is stable across loads', () => {
    const fixturePath = join(process.cwd(), 'fixtures', 'scaffold-tiny-cli.json');
    if (!existsSync(fixturePath)) return;

    const f1 = loadFixture(fixturePath);
    const f2 = loadFixture(fixturePath);
    assert.equal(fixtureFingerprint(f1), fixtureFingerprint(f2));
  });
});

// ---------------------------------------------------------------------------
// INTEGRATION: real Orchestrator + real LLM
// Skipped unless GZAL_EVAL_INTEGRATION=1
// ---------------------------------------------------------------------------

describe('Integration: scaffold-tiny-cli (real LLM)', () => {
  const skip = process.env['GZAL_EVAL_INTEGRATION'] !== '1';

  test('full eval against scaffold-tiny-cli fixture', { skip }, async () => {
    const fixturePath = join(process.cwd(), 'fixtures', 'scaffold-tiny-cli.json');
    const fixture = loadFixture(fixturePath);
    const config = makeConfig();
    config.maxIterations = 20;
    config.dryRun = false;

    // Inject ANTHROPIC_API_KEY from env
    const apiKey = process.env['ANTHROPIC_API_KEY'];
    if (apiKey) {
      config.provider = { ...config.provider, apiKey };
      config.anthropicApiKey = apiKey;
    }

    const events: EvalProgressEvent[] = [];
    const result = await runEval(fixture, {
      config,
      cwd: process.cwd(),
      maxRecoveries: 2,
      onProgress: (e) => {
        events.push(e);
        // Stream progress to stderr for visibility
        process.stderr.write(`[integration] ${e.type}\n`);
      },
    });

    // Core assertions: prove capability is real
    assert.ok(
      result.status === 'pass' || result.status === 'partial',
      `Expected pass or partial, got: ${result.status}\nVerdict: ${result.verdict}`,
    );
    assert.ok(result.iterationsConsumed > 0, 'Agent ran at least 1 iteration');
    assert.ok(result.filesProduced.length > 0, 'Agent produced at least 1 file');
    assert.ok(result.withinBudget, `Over budget: ${result.tokenUsage.inputTokens + result.tokenUsage.outputTokens} / ${result.tokenBudget}`);

    // Checkpoint was written
    assert.ok(existsSync(result.checkpointPath), 'Checkpoint file written');

    // Recovery constraint: must not exceed 2 recoveries
    assert.ok(result.recoveriesUsed <= 2, `Too many recoveries: ${result.recoveriesUsed}`);

    // Progress events fired
    assert.ok(events.some((e) => e.type === 'eval_started'), 'eval_started event fired');
    assert.ok(events.some((e) => e.type === 'eval_complete'), 'eval_complete event fired');
  });
});

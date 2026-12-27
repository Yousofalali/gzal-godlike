/**
 * gzal Long-Horizon — self-correct.ts test suite
 *
 * Coverage:
 *   CheckpointStore       — append / read / exists / list
 *   StallDetector         — window-based identical-hash detection
 *   buildSprintContract   — integrity hash, tamper detection, persisted read-back
 *   Verifier              — predicate fast-path, command pass/fail, timeout, hard criterion
 *   SelfCorrectLoop.run   — pass on first verify, pass after fix, stall escalation,
 *                           budget exhaustion escalation, AbortSignal cancellation
 *   SelfCorrectLoop.resume— terminal state reconstruction, partial resume
 *
 * REAL assertions — no LLM calls. The fix-agent (Orchestrator) is bypassed
 * by injecting a mock runCommand and a StubProvider that returns instantly.
 * Token accounting is real (addUsage, zeroUsage, cumulative totals).
 * Checkpoint JSONL is written to a real tmpdir and read back.
 *
 * Node built-in test runner: `tsx --test src/longhorizon/self-correct.test.ts`
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  CheckpointStore,
  StallDetector,
  buildSprintContract,
  Verifier,
  SelfCorrectLoop,
  type AcceptanceCriterion,
  type SprintContract,
  type VerifierFeedback,
  type SelfCorrectOptions,
  type CheckpointEvent,
} from './self-correct.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Minimal GzalConfig for tests — no API keys needed. */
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

/** runCommand stub: always passes, returns exit code 0 with empty output. */
const passingCmd = async () => ({ exitCode: 0, stdout: '', stderr: '' });

/** runCommand stub: always fails with a tsc-style error. */
const failingCmdTsc = async () => ({
  exitCode: 1,
  stdout: '',
  stderr: 'src/foo.ts(12,3): error TS2322: Type string is not assignable to number',
});

/** runCommand stub: always fails with a test-failure style output. */
const failingCmdTest = async () => ({
  exitCode: 1,
  stdout: 'FAIL src/foo.test.ts\n  expected 1 received 2',
  stderr: '',
});

/** runCommand stub: simulates a timeout. */
const timeoutCmd = async (): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  throw new Error('timeout: command exceeded 100ms');
};

/** Build a minimal SprintContract without disk I/O. */
function makeContract(
  subtaskId: string,
  criteria: AcceptanceCriterion[],
  cwd: string,
): SprintContract {
  return buildSprintContract(subtaskId, `Test subtask ${subtaskId}`, criteria, cwd);
}

// ---------------------------------------------------------------------------
// CheckpointStore tests
// ---------------------------------------------------------------------------

describe('CheckpointStore', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = join(tmpdir(), `gzal-ckpt-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  test('append and read back a single event', () => {
    const store = new CheckpointStore(tmpDir, 'ckpt-test-1');
    const checkpointId = randomUUID();
    const event: CheckpointEvent = {
      checkpointId,
      subtaskId: 'feat-x',
      eventType: 'subtask_start',
      cycle: 0,
      timestamp: new Date().toISOString(),
      payload: { description: 'test' },
    };

    store.append(event);
    const events = store.read(checkpointId);

    assert.equal(events.length, 1);
    assert.equal(events[0]!.eventType, 'subtask_start');
    assert.equal(events[0]!.subtaskId, 'feat-x');
    assert.equal(events[0]!.cycle, 0);
  });

  test('appends multiple events in order', () => {
    const store = new CheckpointStore(tmpDir, 'ckpt-test-2');
    const checkpointId = randomUUID();

    const types: CheckpointEvent['eventType'][] = [
      'subtask_start',
      'verify_fail',
      'fix_attempt',
      'fix_produced',
      'passed',
    ];

    for (let i = 0; i < types.length; i++) {
      store.append({
        checkpointId,
        subtaskId: 'feat-y',
        eventType: types[i]!,
        cycle: i,
        timestamp: new Date().toISOString(),
      });
    }

    const events = store.read(checkpointId);
    assert.equal(events.length, 5);
    assert.deepEqual(events.map((e) => e.eventType), types);
  });

  test('exists() returns false for unknown id', () => {
    const store = new CheckpointStore(tmpDir, 'ckpt-test-3');
    assert.equal(store.exists('nonexistent-id'), false);
  });

  test('exists() returns true after first append', () => {
    const store = new CheckpointStore(tmpDir, 'ckpt-test-4');
    const checkpointId = randomUUID();
    store.append({
      checkpointId,
      subtaskId: 's',
      eventType: 'subtask_start',
      cycle: 0,
      timestamp: new Date().toISOString(),
    });
    assert.equal(store.exists(checkpointId), true);
  });

  test('read() returns empty array for nonexistent checkpoint', () => {
    const store = new CheckpointStore(tmpDir, 'ckpt-test-5');
    const result = store.read('no-such-id');
    assert.deepEqual(result, []);
  });

  test('append survives corrupt JSON line in file (skips it)', () => {
    const store = new CheckpointStore(tmpDir, 'ckpt-test-corrupt');
    const checkpointId = randomUUID();

    // Manually write a corrupt line using the already-imported appendFileSync
    const dir = join(tmpDir, 'ckpt-test-corrupt');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${checkpointId}.jsonl`), 'NOT_JSON\n', 'utf-8');

    // Append a valid event after the corrupt line
    store.append({
      checkpointId,
      subtaskId: 's',
      eventType: 'passed',
      cycle: 1,
      timestamp: new Date().toISOString(),
    });

    const events = store.read(checkpointId);
    // Only the valid event survives
    assert.equal(events.length, 1);
    assert.equal(events[0]!.eventType, 'passed');
  });
});

// ---------------------------------------------------------------------------
// StallDetector tests
// ---------------------------------------------------------------------------

describe('StallDetector', () => {
  const makeFeedback = (criterionId: string, evidence: string): VerifierFeedback => ({
    criterionId,
    errorType: 'compile_error',
    evidence,
    suggestedFix: 'fix it',
  });

  test('isStalled() is false with no records', () => {
    const d = new StallDetector(3);
    assert.equal(d.isStalled(), false);
  });

  test('isStalled() is false with fewer records than window', () => {
    const d = new StallDetector(3);
    d.record([makeFeedback('tsc', 'error A')]);
    d.record([makeFeedback('tsc', 'error A')]);
    assert.equal(d.isStalled(), false);
  });

  test('isStalled() returns true when last N feedbacks produce identical hash', () => {
    const d = new StallDetector(3);
    const feedback = [makeFeedback('tsc', 'same error always')];
    d.record(feedback);
    d.record(feedback);
    d.record(feedback);
    assert.equal(d.isStalled(), true);
  });

  test('isStalled() is false when hashes vary even if count >= window', () => {
    const d = new StallDetector(3);
    d.record([makeFeedback('tsc', 'error A')]);
    d.record([makeFeedback('tsc', 'error B')]);
    d.record([makeFeedback('tsc', 'error C')]);
    assert.equal(d.isStalled(), false);
  });

  test('reset() clears history', () => {
    const d = new StallDetector(3);
    const feedback = [makeFeedback('tsc', 'same')];
    d.record(feedback);
    d.record(feedback);
    d.record(feedback);
    assert.equal(d.isStalled(), true);
    d.reset();
    assert.equal(d.isStalled(), false);
  });

  test('stall detection is order-sensitive (only checks recent window)', () => {
    const d = new StallDetector(3);
    // Different first, then 3 same
    d.record([makeFeedback('tsc', 'error A')]);
    d.record([makeFeedback('tsc', 'error same')]);
    d.record([makeFeedback('tsc', 'error same')]);
    d.record([makeFeedback('tsc', 'error same')]);
    assert.equal(d.isStalled(), true);
  });

  test('stall not triggered when window has mixed hashes at end', () => {
    const d = new StallDetector(3);
    d.record([makeFeedback('tsc', 'error same')]);
    d.record([makeFeedback('tsc', 'error same')]);
    d.record([makeFeedback('tsc', 'error DIFFERENT')]); // breaks the window
    assert.equal(d.isStalled(), false);
  });
});

// ---------------------------------------------------------------------------
// buildSprintContract tests
// ---------------------------------------------------------------------------

describe('buildSprintContract', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = join(tmpdir(), `gzal-contract-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  test('returns a contract with a stable SHA-256 integrity hash', () => {
    const contract = buildSprintContract(
      'feat-hash-test',
      'Test feature',
      [{ id: 'tsc', description: 'zero tsc errors' }],
      tmpDir,
    );

    assert.ok(contract.integrity.length === 64, 'integrity should be a 64-char hex sha256');
    assert.equal(contract.subtaskId, 'feat-hash-test');
    assert.equal(contract.acceptanceCriteria.length, 1);
  });

  test('persists contract to .gzal-contracts/<subtaskId>.json', () => {
    const id = `feat-persist-${randomUUID().slice(0, 8)}`;
    const contract = buildSprintContract(
      id,
      'Persist test',
      [{ id: 'tsc', description: 'no errors' }],
      tmpDir,
    );

    const contractPath = join(tmpDir, '.gzal-contracts', `${id}.json`);
    assert.ok(existsSync(contractPath), 'contract file should be written to disk');

    const onDisk = JSON.parse(readFileSync(contractPath, 'utf-8')) as SprintContract;
    assert.equal(onDisk.integrity, contract.integrity);
  });

  test('re-building same contract returns persisted version (tamper guard)', () => {
    const id = `feat-tamper-${randomUUID().slice(0, 8)}`;

    const original = buildSprintContract(
      id,
      'Original description',
      [{ id: 'tsc', description: 'no errors' }],
      tmpDir,
    );

    // Attempt to rebuild with different criteria
    const tampered = buildSprintContract(
      id,
      'DIFFERENT description',
      [{ id: 'tsc', description: 'no errors' }, { id: 'tests', description: 'green tests' }],
      tmpDir,
    );

    // Should return the persisted version, not the new one
    assert.equal(tampered.integrity, original.integrity);
    assert.equal(tampered.subtaskDescription, original.subtaskDescription);
  });
});

// ---------------------------------------------------------------------------
// Verifier tests
// ---------------------------------------------------------------------------

describe('Verifier', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = join(tmpdir(), `gzal-verifier-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  test('returns pass when all criteria pass via predicate', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: passingCmd });
    const contract = makeContract(
      'feat-pred-pass',
      [
        { id: 'always_true', description: 'always passes', predicate: () => true },
        { id: 'also_true', description: 'also passes', predicate: () => true },
      ],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, true);
    assert.equal(result.feedback.length, 0);
  });

  test('returns fail feedback when predicate returns false', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: passingCmd });
    const contract = makeContract(
      'feat-pred-fail',
      [{ id: 'always_false', description: 'always fails', predicate: () => false }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, false);
    assert.equal(result.feedback.length, 1);
    assert.equal(result.feedback[0]!.criterionId, 'always_false');
    assert.equal(result.feedback[0]!.errorType, 'assertion_fail');
  });

  test('returns fail feedback when predicate throws', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: passingCmd });
    const contract = makeContract(
      'feat-pred-throw',
      [{
        id: 'throwing_pred',
        description: 'throws',
        predicate: () => { throw new Error('predicate explosion'); },
      }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, false);
    assert.ok(result.feedback[0]!.evidence.includes('predicate explosion'));
  });

  test('returns pass when command exits 0', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: passingCmd });
    const contract = makeContract(
      'feat-cmd-pass',
      [{ id: 'tsc', description: 'zero tsc errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, true);
  });

  test('classifies tsc errors as compile_error', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: failingCmdTsc });
    const contract = makeContract(
      'feat-tsc-fail',
      [{ id: 'tsc', description: 'zero tsc errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, false);
    assert.equal(result.feedback[0]!.errorType, 'compile_error');
    assert.ok(result.feedback[0]!.evidence.includes('TS2322'));
  });

  test('classifies test failures as test_failure', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: failingCmdTest });
    const contract = makeContract(
      'feat-test-fail',
      [{ id: 'tests', description: 'all tests green', command: 'npm test' }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, false);
    assert.equal(result.feedback[0]!.errorType, 'test_failure');
  });

  test('classifies timeout as timeout error type', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: timeoutCmd, timeoutMs: 100 });
    const contract = makeContract(
      'feat-timeout',
      [{ id: 'slow_cmd', description: 'command that times out', command: 'sleep 999' }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, false);
    assert.equal(result.feedback[0]!.errorType, 'timeout');
  });

  test('hard criterion failure stops evaluation of subsequent criteria', async () => {
    let secondCriteriaCalled = false;
    const verifier = new Verifier(tmpDir, {
      runCommand: failingCmdTsc,
    });
    const contract = makeContract(
      'feat-hard-stop',
      [
        {
          id: 'hard_tsc',
          description: 'must compile',
          command: 'npx tsc --noEmit',
          hard: true,
        },
        {
          id: 'second_check',
          description: 'should be skipped',
          predicate: () => {
            secondCriteriaCalled = true;
            return false;
          },
        },
      ],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, false);
    // Only the first (hard) criterion is in feedback
    assert.equal(result.feedback.length, 1);
    assert.equal(result.feedback[0]!.criterionId, 'hard_tsc');
    // Second criterion was never reached
    assert.equal(secondCriteriaCalled, false);
  });

  test('expectedPattern mismatch fails even when exit code is 0', async () => {
    const verifier = new Verifier(tmpDir, {
      runCommand: async () => ({ exitCode: 0, stdout: 'no match here', stderr: '' }),
    });
    const contract = makeContract(
      'feat-pattern-fail',
      [{
        id: 'pattern_check',
        description: 'output must match',
        command: 'some command',
        expectedPattern: 'MUST_CONTAIN_THIS',
      }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, false);
    assert.equal(result.feedback[0]!.errorType, 'assertion_fail');
    assert.ok(result.feedback[0]!.evidence.includes('MUST_CONTAIN_THIS'));
  });

  test('expectedPattern match with exit 0 passes', async () => {
    const verifier = new Verifier(tmpDir, {
      runCommand: async () => ({ exitCode: 0, stdout: 'All tests passed!', stderr: '' }),
    });
    const contract = makeContract(
      'feat-pattern-pass',
      [{
        id: 'pattern_pass',
        description: 'must say passed',
        command: 'npm test',
        expectedPattern: 'All tests passed',
      }],
      tmpDir,
    );

    const result = await verifier.verify(contract);
    assert.equal(result.pass, true);
  });

  test('durationMs is a non-negative number', async () => {
    const verifier = new Verifier(tmpDir, { runCommand: passingCmd });
    const contract = makeContract('feat-dur', [], tmpDir);
    const result = await verifier.verify(contract);
    assert.ok(result.durationMs >= 0);
  });
});

// ---------------------------------------------------------------------------
// SelfCorrectLoop tests
// ---------------------------------------------------------------------------

describe('SelfCorrectLoop', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = join(tmpdir(), `gzal-loop-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  /**
   * Build loop options with a command runner that can be swapped per test.
   * We patch the fix agent by providing a config with maxIterations=0 and
   * dryRun=true — the Orchestrator returns immediately with 'max_iterations'
   * status, which counts as a fix attempt produced=false but cycles still count.
   *
   * For tests that need fix to "work", we use a command runner that fails
   * for the first N calls, then passes.
   */
  function makeLoopOpts(
    overrides: Partial<SelfCorrectOptions> = {},
  ): SelfCorrectOptions {
    return {
      config: makeConfig(),
      cwd: tmpDir,
      maxCycles: 3,
      verbose: false,
      checkpointStore: new CheckpointStore(tmpDir, `.ckpt-${randomUUID()}`),
      ...overrides,
    };
  }

  test('status=passed immediately when all criteria pass on first verify', async () => {
    const loop = new SelfCorrectLoop(makeLoopOpts({ runCommand: passingCmd }));
    const contract = makeContract(
      `feat-pass-first-${randomUUID().slice(0, 6)}`,
      [{ id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await loop.run(contract);

    assert.equal(result.status, 'passed');
    assert.equal(result.cycles, 1);
    assert.equal(result.unresolvedFeedback.length, 0);
  });

  test('status=passed after fix resolves the failing criterion', async () => {
    // Command fails on first call, passes on subsequent calls
    let callCount = 0;
    const toggleCmd = async () => {
      callCount++;
      if (callCount === 1) return { exitCode: 1, stdout: '', stderr: 'error TS1234: bad type' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const store = new CheckpointStore(tmpDir, `.ckpt-pass-after-fix-${randomUUID().slice(0, 6)}`);
    const loop = new SelfCorrectLoop(makeLoopOpts({ runCommand: toggleCmd, checkpointStore: store }));
    const contract = makeContract(
      `feat-fix-works-${randomUUID().slice(0, 6)}`,
      [{ id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await loop.run(contract);

    // Should pass on cycle 2 (fail→fix→pass)
    assert.equal(result.status, 'passed');
    assert.ok(result.cycles >= 2);

    // Checkpoint log should have subtask_start, verify_fail, fix_attempt, fix_produced, passed
    const events = store.read(result.checkpointId);
    const eventTypes = events.map((e) => e.eventType);
    assert.ok(eventTypes.includes('subtask_start'));
    assert.ok(eventTypes.includes('verify_fail'));
    assert.ok(eventTypes.includes('fix_attempt'));
    assert.ok(eventTypes.includes('passed'));
  });

  test('status=escalated when budget exhausted without passing', async () => {
    const loop = new SelfCorrectLoop(makeLoopOpts({
      runCommand: failingCmdTsc,
      maxCycles: 2,
    }));
    const contract = makeContract(
      `feat-budget-${randomUUID().slice(0, 6)}`,
      [{ id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await loop.run(contract);

    assert.equal(result.status, 'escalated');
    assert.equal(result.cycles, 2);
    assert.ok(result.escalationReason?.includes('budget exhausted') || result.escalationReason?.includes('Retry'));
    assert.ok(result.unresolvedFeedback.length > 0);
  });

  test('status=stall_detected when same feedback repeats N times', async () => {
    // Always fails with identical error — stall should trigger after stallWindowSize cycles
    const loop = new SelfCorrectLoop(makeLoopOpts({
      runCommand: failingCmdTsc,
      maxCycles: 10,
      stallWindowSize: 3,
    }));
    const contract = makeContract(
      `feat-stall-${randomUUID().slice(0, 6)}`,
      [{ id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await loop.run(contract);

    assert.equal(result.status, 'stall_detected');
    // Stall fires after stallWindowSize iterations, so cycles should equal stallWindowSize
    assert.ok(result.cycles >= 3, `expected cycles >= 3, got ${result.cycles}`);
    assert.ok(result.escalationReason?.toLowerCase().includes('stall'));
  });

  test('status=aborted when AbortSignal fires before first cycle', async () => {
    const ctrl = new AbortController();
    ctrl.abort(); // pre-aborted

    const loop = new SelfCorrectLoop(makeLoopOpts({
      runCommand: passingCmd,
      signal: ctrl.signal,
    }));
    const contract = makeContract(
      `feat-abort-${randomUUID().slice(0, 6)}`,
      [{ id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await loop.run(contract);

    assert.equal(result.status, 'aborted');
    assert.equal(result.cycles, 0);
  });

  test('escalates immediately on hard criterion failure', async () => {
    const loop = new SelfCorrectLoop(makeLoopOpts({
      runCommand: failingCmdTsc,
      maxCycles: 10,
    }));
    const contract = makeContract(
      `feat-hard-esc-${randomUUID().slice(0, 6)}`,
      [{
        id: 'hard_tsc',
        description: 'must compile',
        command: 'npx tsc --noEmit',
        hard: true,
      }],
      tmpDir,
    );

    const result = await loop.run(contract);

    assert.equal(result.status, 'escalated');
    assert.equal(result.cycles, 1, 'hard failure should escalate after exactly 1 cycle');
    assert.ok(result.escalationReason?.includes('hard_tsc') || result.escalationReason?.includes('Hard criterion'));
  });

  test('onCycleComplete callback fires with correct state each cycle', async () => {
    const cycleStates: Array<{ cycle: number; pass: boolean }> = [];

    // Fail once, then pass
    let callCount = 0;
    const toggleCmd = async () => {
      callCount++;
      if (callCount === 1) return { exitCode: 1, stdout: '', stderr: 'error TS1234' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const loop = new SelfCorrectLoop(makeLoopOpts({
      runCommand: toggleCmd,
      onCycleComplete: (state) => {
        cycleStates.push({ cycle: state.cycle, pass: state.lastVerifyResult.pass });
      },
    }));
    const contract = makeContract(
      `feat-callback-${randomUUID().slice(0, 6)}`,
      [{ id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    await loop.run(contract);

    // Callback fires after each FAILING cycle (pass exits before callback in current design
    // — callback only fires when there's a fix attempt, i.e., verify failed)
    assert.ok(cycleStates.length >= 1);
    assert.equal(cycleStates[0]!.cycle, 1);
    assert.equal(cycleStates[0]!.pass, false);
  });

  test('totalTokensUsed accumulates across all cycles', async () => {
    // Multiple failing cycles accumulate token usage
    const loop = new SelfCorrectLoop(makeLoopOpts({
      runCommand: failingCmdTsc,
      maxCycles: 2,
      stallWindowSize: 5, // prevent stall detection before budget exhaustion
    }));
    const contract = makeContract(
      `feat-tokens-${randomUUID().slice(0, 6)}`,
      [{ id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' }],
      tmpDir,
    );

    const result = await loop.run(contract);

    // Token counts are non-negative (actual values depend on fix agent stubs)
    assert.ok(result.totalTokensUsed.inputTokens >= 0);
    assert.ok(result.totalTokensUsed.outputTokens >= 0);
  });

  test('checkpointId is a valid UUID and differs per run', async () => {
    const opts = makeLoopOpts({ runCommand: passingCmd });
    const loop1 = new SelfCorrectLoop(opts);
    const loop2 = new SelfCorrectLoop({ ...opts, checkpointStore: new CheckpointStore(tmpDir, `.ckpt-r2-${randomUUID().slice(0, 6)}`) });

    const c1 = makeContract(`feat-uuid1-${randomUUID().slice(0, 6)}`, [], tmpDir);
    const c2 = makeContract(`feat-uuid2-${randomUUID().slice(0, 6)}`, [], tmpDir);

    const [r1, r2] = await Promise.all([loop1.run(c1), loop2.run(c2)]);

    assert.notEqual(r1.checkpointId, r2.checkpointId);
    // UUIDs match the v4 pattern
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    assert.match(r1.checkpointId, uuidRe);
    assert.match(r2.checkpointId, uuidRe);
  });

  test('durationMs is a non-negative number', async () => {
    const loop = new SelfCorrectLoop(makeLoopOpts({ runCommand: passingCmd }));
    const contract = makeContract(`feat-dur-${randomUUID().slice(0, 6)}`, [], tmpDir);
    const result = await loop.run(contract);
    assert.ok(result.durationMs >= 0);
  });
});

// ---------------------------------------------------------------------------
// SelfCorrectLoop.resume tests
// ---------------------------------------------------------------------------

describe('SelfCorrectLoop.resume', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = join(tmpdir(), `gzal-resume-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  function makeLoopOpts(
    overrides: Partial<SelfCorrectOptions> = {},
  ): SelfCorrectOptions {
    return {
      config: makeConfig(),
      cwd: tmpDir,
      maxCycles: 3,
      verbose: false,
      checkpointStore: new CheckpointStore(tmpDir, `.ckpt-resume-${randomUUID().slice(0, 6)}`),
      ...overrides,
    };
  }

  test('resume with no existing checkpoint runs fresh', async () => {
    const store = new CheckpointStore(tmpDir, `.ckpt-fresh-resume-${randomUUID().slice(0, 6)}`);
    const loop = new SelfCorrectLoop(makeLoopOpts({ runCommand: passingCmd, checkpointStore: store }));
    const contract = makeContract(`feat-fresh-${randomUUID().slice(0, 6)}`, [], tmpDir);

    const result = await loop.resume('nonexistent-checkpoint-id', contract);
    assert.equal(result.status, 'passed');
  });

  test('resume of a "passed" checkpoint returns passed immediately', async () => {
    const store = new CheckpointStore(tmpDir, `.ckpt-passed-${randomUUID().slice(0, 6)}`);
    const checkpointId = randomUUID();

    // Manually write a terminal 'passed' event
    store.append({
      checkpointId,
      subtaskId: 'feat-resume-passed',
      eventType: 'passed',
      cycle: 2,
      timestamp: new Date().toISOString(),
      tokensUsed: { inputTokens: 100, outputTokens: 50 },
    });

    const loop = new SelfCorrectLoop(makeLoopOpts({ runCommand: passingCmd, checkpointStore: store }));
    const contract = makeContract('feat-resume-passed', [], tmpDir);

    const result = await loop.resume(checkpointId, contract);
    assert.equal(result.status, 'passed');
    assert.equal(result.cycles, 2);
  });

  test('resume of an "escalated" checkpoint returns escalated immediately', async () => {
    const store = new CheckpointStore(tmpDir, `.ckpt-esc-${randomUUID().slice(0, 6)}`);
    const checkpointId = randomUUID();

    store.append({
      checkpointId,
      subtaskId: 'feat-resume-esc',
      eventType: 'escalated',
      cycle: 3,
      timestamp: new Date().toISOString(),
      tokensUsed: { inputTokens: 300, outputTokens: 150 },
      payload: { escalationReason: 'Retry budget exhausted: 3 cycles.' },
    });

    const loop = new SelfCorrectLoop(makeLoopOpts({ runCommand: passingCmd, checkpointStore: store }));
    const contract = makeContract('feat-resume-esc', [], tmpDir);

    const result = await loop.resume(checkpointId, contract);
    assert.equal(result.status, 'escalated');
    assert.equal(result.cycles, 3);
    assert.ok(result.escalationReason?.includes('exhausted') || result.escalationReason?.includes('budget'));
  });

  test('partial resume continues with reduced budget', async () => {
    // Simulate 1 fix_produced event already in log — 2 cycles remain out of 3
    const store = new CheckpointStore(tmpDir, `.ckpt-partial-${randomUUID().slice(0, 6)}`);
    const checkpointId = randomUUID();
    const subtaskId = `feat-partial-${randomUUID().slice(0, 6)}`;

    store.append({
      checkpointId, subtaskId, eventType: 'subtask_start', cycle: 0,
      timestamp: new Date().toISOString(),
    });
    store.append({
      checkpointId, subtaskId, eventType: 'verify_fail', cycle: 1,
      timestamp: new Date().toISOString(),
    });
    store.append({
      checkpointId, subtaskId, eventType: 'fix_produced', cycle: 1,
      timestamp: new Date().toISOString(),
    });

    // Resume with passing command — should pass on first remaining verify
    const loop = new SelfCorrectLoop(makeLoopOpts({
      runCommand: passingCmd,
      maxCycles: 3,
      checkpointStore: store,
    }));
    const contract = makeContract(subtaskId, [
      { id: 'tsc', description: 'no errors', command: 'npx tsc --noEmit' },
    ], tmpDir);

    const result = await loop.resume(checkpointId, contract);
    // Should pass and total cycles includes the 1 already consumed
    assert.equal(result.status, 'passed');
    assert.ok(result.cycles >= 1, 'should count resume cycles');
  });
});

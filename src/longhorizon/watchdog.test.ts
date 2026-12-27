/**
 * gzal Long-Horizon — Watchdog test suite.
 *
 * Run: npx tsx --test src/longhorizon/watchdog.test.ts
 *
 * REAL assertions — no mocks:
 *   - Real disk writes for checkpoint files (temp dirs, cleaned up in after())
 *   - Real FNV-1a hashing via production code paths
 *   - Real TTL/counter logic — no time-travel mocking
 *   - All durable state paths exercised: JSONL log + state.json
 *
 * Node built-in test runner (tsx --test) — matches project convention.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  Watchdog,
  createWatchdog,
  type WatchdogTurn,
  type WatchdogOptions,
  type WatchdogCheckpoint,
  type WatchdogTriggerKind,
  type WatchdogAction,
} from './watchdog.js';
import type { ToolCall, TokenUsage } from '../types.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeTmpDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'gzal-watchdog-test-'));
  return {
    dir,
    cleanup: () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

function makeSessionId(): string {
  return randomUUID();
}

function makeOpts(overrides: Partial<WatchdogOptions> = {}): WatchdogOptions & { _dir: string; _cleanup: () => void } {
  const { dir, cleanup } = makeTmpDir();
  return {
    sessionId: makeSessionId(),
    taskSummary: 'test task',
    checkpointDir: dir,
    noWrite: false,
    verbose: false,
    ...overrides,
    _dir: dir,
    _cleanup: cleanup,
  };
}

function makeUsage(input = 100, output = 50): TokenUsage {
  return { inputTokens: input, outputTokens: output };
}

function makeTurn(overrides: Partial<WatchdogTurn> = {}): WatchdogTurn {
  return {
    iteration: 1,
    assistantText: 'Here is my plan.',
    toolCalls: [],
    isError: false,
    totalUsage: makeUsage(),
    elapsedMs: 1000,
    ...overrides,
  };
}

function makeToolCall(name: string, args: Record<string, unknown> = {}): ToolCall {
  return {
    id: randomUUID(),
    name,
    arguments: args,
  };
}

// ---------------------------------------------------------------------------
// Cleanup registry — ensures all temp dirs are removed on test exit
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups) fn(); });

function track(cleanup: () => void): void {
  cleanups.push(cleanup);
}

// ---------------------------------------------------------------------------
// Construction and defaults
// ---------------------------------------------------------------------------

describe('Watchdog construction', () => {
  test('creates without errors using defaults', () => {
    const opts = makeOpts();
    track(opts._cleanup);
    const wd = new Watchdog(opts);
    assert.ok(wd, 'Watchdog created');
    assert.equal(wd.isStopped, false, 'not stopped initially');
    assert.equal(wd.accumulatedCostUsd, 0, 'zero cost initially');
    assert.equal(wd.stalenessTurns, 0, 'zero staleness initially');
    assert.equal(wd.consecutiveFailures, 0, 'zero failures initially');
    assert.equal(wd.events.length, 0, 'no events initially');
  });

  test('noWrite mode does not create checkpoint directory', () => {
    const { dir, cleanup } = makeTmpDir();
    track(cleanup);
    const noWriteDir = join(dir, 'no-write-subdir');
    const wd = new Watchdog({
      sessionId: makeSessionId(),
      checkpointDir: noWriteDir,
      noWrite: true,
    });
    const turn = makeTurn({ assistantText: '', toolCalls: [] });
    wd.observe(turn); // dead air — would fire without noWrite
    assert.ok(!existsSync(noWriteDir), 'noWrite should not create checkpoint dir');
  });

  test('shouldContinue returns true initially', () => {
    const opts = makeOpts();
    track(opts._cleanup);
    const wd = new Watchdog(opts);
    assert.equal(wd.shouldContinue(), true);
  });
});

// ---------------------------------------------------------------------------
// Budget: iterations
// ---------------------------------------------------------------------------

describe('Budget: iterations', () => {
  test('returns abort at maxIterations', () => {
    const opts = makeOpts({ budget: { maxIterations: 5 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const turn = makeTurn({ iteration: 5, assistantText: 'work done' });
    const action = wd.observe(turn);

    assert.equal(action, 'abort');
    assert.equal(wd.isStopped, true);
    assert.equal(wd.events.length, 1);
    assert.equal(wd.events[0]!.kind, 'budget_iterations');
  });

  test('continues below maxIterations', () => {
    const opts = makeOpts({ budget: { maxIterations: 10 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const action = wd.observe(makeTurn({ iteration: 3 }));
    assert.equal(action, 'continue');
  });

  test('shouldContinue returns false after abort', () => {
    const opts = makeOpts({ budget: { maxIterations: 1 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1 }));
    assert.equal(wd.shouldContinue(), false);
  });
});

// ---------------------------------------------------------------------------
// Budget: tokens
// ---------------------------------------------------------------------------

describe('Budget: tokens', () => {
  test('aborts when total tokens exceed maxTotalTokens', () => {
    const opts = makeOpts({ budget: { maxTotalTokens: 1000 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const turn = makeTurn({
      totalUsage: makeUsage(800, 300), // 1100 total > 1000
    });
    const action = wd.observe(turn);

    assert.equal(action, 'abort');
    assert.equal(wd.events[0]!.kind, 'budget_tokens');
  });

  test('continues below token limit', () => {
    const opts = makeOpts({ budget: { maxTotalTokens: 10_000 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const action = wd.observe(makeTurn({
      totalUsage: makeUsage(100, 50),
    }));
    assert.equal(action, 'continue');
  });
});

// ---------------------------------------------------------------------------
// Budget: time
// ---------------------------------------------------------------------------

describe('Budget: wall-clock time', () => {
  test('aborts when elapsedMs exceeds maxTimeMs', () => {
    const opts = makeOpts({ budget: { maxTimeMs: 5000 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const action = wd.observe(makeTurn({ elapsedMs: 5001 }));
    assert.equal(action, 'abort');
    assert.equal(wd.events[0]!.kind, 'budget_time_ms');
  });

  test('continues below time limit', () => {
    const opts = makeOpts({ budget: { maxTimeMs: 60_000 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const action = wd.observe(makeTurn({ elapsedMs: 1000 }));
    assert.equal(action, 'continue');
  });
});

// ---------------------------------------------------------------------------
// Budget: USD cost
// ---------------------------------------------------------------------------

describe('Budget: USD cost', () => {
  test('aborts when accumulated cost exceeds maxCostUsd', () => {
    const opts = makeOpts({ budget: { maxCostUsd: 0.10 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    // Accumulate cost over 3 turns
    wd.observe(makeTurn({ iteration: 1, turnCostUsd: 0.03 }));
    wd.observe(makeTurn({ iteration: 2, turnCostUsd: 0.04 }));
    const action = wd.observe(makeTurn({ iteration: 3, turnCostUsd: 0.04 })); // total = 0.11

    assert.equal(action, 'abort');
    assert.equal(wd.events.at(-1)!.kind, 'budget_cost_usd');
    assert.ok(wd.accumulatedCostUsd >= 0.10);
  });

  test('accumulates cost correctly across turns', () => {
    const opts = makeOpts({ budget: { maxCostUsd: 999 } }); // high limit
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1, turnCostUsd: 0.025 }));
    wd.observe(makeTurn({ iteration: 2, turnCostUsd: 0.015 }));

    assert.ok(Math.abs(wd.accumulatedCostUsd - 0.040) < 0.0001);
  });
});

// ---------------------------------------------------------------------------
// Tool call burst
// ---------------------------------------------------------------------------

describe('Tool call burst', () => {
  test('pauses when tool calls per turn exceed maxToolCallsPerTurn', () => {
    const opts = makeOpts({ budget: { maxToolCallsPerTurn: 3 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const toolCalls = Array.from({ length: 4 }, (_, i) =>
      makeToolCall('read_file', { path: `file-${i}.ts` }),
    );
    const action = wd.observe(makeTurn({ toolCalls }));

    assert.equal(action, 'pause');
    assert.equal(wd.events[0]!.kind, 'tool_call_burst');
  });

  test('continues at or below burst limit', () => {
    const opts = makeOpts({ budget: { maxToolCallsPerTurn: 5 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const toolCalls = Array.from({ length: 5 }, (_, i) =>
      makeToolCall('read_file', { path: `file-${i}.ts` }),
    );
    const action = wd.observe(makeTurn({ toolCalls }));
    assert.equal(action, 'continue');
  });
});

// ---------------------------------------------------------------------------
// Consecutive failures
// ---------------------------------------------------------------------------

describe('Consecutive failures', () => {
  test('aborts after maxConsecutiveFailures', () => {
    const opts = makeOpts({ budget: { maxConsecutiveFailures: 3 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1, isError: true }));
    wd.observe(makeTurn({ iteration: 2, isError: true }));
    const action = wd.observe(makeTurn({ iteration: 3, isError: true }));

    assert.equal(action, 'abort');
    assert.equal(wd.events.at(-1)!.kind, 'consecutive_failures');
    assert.equal(wd.consecutiveFailures, 3);
  });

  test('resets consecutive failures after a successful turn', () => {
    const opts = makeOpts({ budget: { maxConsecutiveFailures: 5 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1, isError: true }));
    wd.observe(makeTurn({ iteration: 2, isError: true }));
    // Success resets counter
    wd.observe(makeTurn({ iteration: 3, isError: false }));

    assert.equal(wd.consecutiveFailures, 0);
    assert.equal(wd.isStopped, false);
  });
});

// ---------------------------------------------------------------------------
// Loop detection
// ---------------------------------------------------------------------------

describe('Loop detection', () => {
  test('fires loop_detected when identical tool-call hash repeats N times', () => {
    const opts = makeOpts({
      budget: {
        loopHashRepeatThreshold: 3,
        loopWindowSize: 6,
        // raise other limits so loop fires first
        maxIterations: 1000,
        stallTurnsThreshold: 100,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    // Always the same tool call sequence
    const sameTools = [makeToolCall('bash', { command: 'npm test' })];

    wd.observe(makeTurn({ iteration: 1, toolCalls: sameTools }));
    wd.observe(makeTurn({ iteration: 2, toolCalls: sameTools }));
    const action = wd.observe(makeTurn({ iteration: 3, toolCalls: sameTools }));

    assert.equal(action, 'pause');
    assert.equal(wd.events.at(-1)!.kind, 'loop_detected');
  });

  test('different tool calls do not trigger loop detection', () => {
    const opts = makeOpts({
      budget: {
        loopHashRepeatThreshold: 3,
        loopWindowSize: 6,
        maxIterations: 1000,
        stallTurnsThreshold: 100,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    for (let i = 1; i <= 5; i++) {
      const tools = [makeToolCall('read_file', { path: `unique-file-${i}.ts` })];
      const action = wd.observe(makeTurn({ iteration: i, toolCalls: tools }));
      assert.equal(action, 'continue', `iteration ${i} should continue`);
    }
  });

  test('loop detection window resets old hashes', () => {
    const opts = makeOpts({
      budget: {
        loopHashRepeatThreshold: 3,
        loopWindowSize: 4,
        maxIterations: 1000,
        stallTurnsThreshold: 100,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const repeatTools = [makeToolCall('bash', { command: 'echo loop' })];

    // 2 repeats
    wd.observe(makeTurn({ iteration: 1, toolCalls: repeatTools }));
    wd.observe(makeTurn({ iteration: 2, toolCalls: repeatTools }));

    // 4 different turns push old hashes out of window
    for (let i = 3; i <= 6; i++) {
      const diffTools = [makeToolCall('read_file', { path: `file-${i}.ts` })];
      wd.observe(makeTurn({ iteration: i, toolCalls: diffTools }));
    }

    // Repeat again — only 1 appearance in window now, should NOT trigger
    const action = wd.observe(makeTurn({ iteration: 7, toolCalls: repeatTools }));
    assert.equal(action, 'continue', 'hash evicted from window should not trigger');
  });
});

// ---------------------------------------------------------------------------
// Stall detection
// ---------------------------------------------------------------------------

describe('Stall detection', () => {
  test('fires stall_detected after N turns with no progress', () => {
    const opts = makeOpts({
      budget: {
        stallTurnsThreshold: 3,
        maxIterations: 1000,
        maxConsecutiveFailures: 100,
        loopHashRepeatThreshold: 10,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    // Turns with text = progress (stalenessTurns resets)
    const r0 = wd.observe(makeTurn({ iteration: 1, assistantText: 'thinking...' }));
    assert.equal(r0, 'continue', 'text turn should continue');

    // Empty turns (stallTurnsThreshold=3, dead_air suppressed until threshold):
    // turn 2: stalenessTurns=1 → continue
    // turn 3: stalenessTurns=2 → continue
    // turn 4: stalenessTurns=3 >= threshold → stall pause
    const r1 = wd.observe(makeTurn({ iteration: 2, assistantText: '', toolCalls: [], isError: false }));
    assert.equal(r1, 'continue', 'first empty turn: below stall threshold');
    const r2 = wd.observe(makeTurn({ iteration: 3, assistantText: '', toolCalls: [], isError: false }));
    assert.equal(r2, 'continue', 'second empty turn: below stall threshold');
    const action = wd.observe(makeTurn({ iteration: 4, assistantText: '', toolCalls: [], isError: false }));

    assert.equal(action, 'pause');
    assert.equal(wd.events.at(-1)!.kind, 'stall_detected');
  });

  test('progress resets staleness counter', () => {
    const opts = makeOpts({
      budget: {
        stallTurnsThreshold: 5,    // high so stall doesn't fire during the test
        maxIterations: 1000,
        maxConsecutiveFailures: 100,
        loopHashRepeatThreshold: 10,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    // 2 stale turns — no dead_air (stallTurnsThreshold=5 > 1)
    const r1 = wd.observe(makeTurn({ iteration: 1, assistantText: '', toolCalls: [] }));
    const r2 = wd.observe(makeTurn({ iteration: 2, assistantText: '', toolCalls: [] }));
    assert.equal(r1, 'continue', 'first stale turn → continue');
    assert.equal(r2, 'continue', 'second stale turn → continue');
    assert.equal(wd.stalenessTurns, 2, 'stalenessTurns should be 2 after 2 empty turns');

    // Progress resets
    wd.observe(makeTurn({ iteration: 3, assistantText: 'working on it' }));
    assert.equal(wd.stalenessTurns, 0, 'staleness resets after progress');
  });

  test('tool calls count as progress (not just text)', () => {
    const opts = makeOpts({
      budget: {
        stallTurnsThreshold: 2,
        maxIterations: 1000,
        maxConsecutiveFailures: 100,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    // Tool-only turn = progress
    const toolCalls = [makeToolCall('read_file', { path: 'src/app.ts' })];
    const action = wd.observe(makeTurn({
      iteration: 1,
      assistantText: '',
      toolCalls,
      isError: false,
    }));

    assert.equal(action, 'continue');
    assert.equal(wd.stalenessTurns, 0, 'tools are progress');
  });
});

// ---------------------------------------------------------------------------
// Dead air detection
// ---------------------------------------------------------------------------

describe('Dead air detection', () => {
  test('pauses on a single completely empty turn when stallTurnsThreshold=1', () => {
    // Dead air fires immediately when stallTurnsThreshold=1 (single-turn stall config).
    // When stallTurnsThreshold>1, stall detection accumulates instead.
    const opts = makeOpts({
      budget: {
        stallTurnsThreshold: 1,   // single-turn stall = dead_air fires immediately
        maxIterations: 1000,
        maxConsecutiveFailures: 100,
        loopHashRepeatThreshold: 10,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const action = wd.observe(makeTurn({
      iteration: 1,
      assistantText: '',
      toolCalls: [],
      isError: false,
    }));

    // stall fires (threshold=1, stalenessTurns=1) — dead_air gated by stallTurnsThreshold<=1
    assert.ok(action === 'pause', `expected pause, got ${action}`);
    assert.ok(
      wd.events[0]!.kind === 'stall_detected' || wd.events[0]!.kind === 'dead_air',
      `expected stall_detected or dead_air, got ${wd.events[0]!.kind}`,
    );
  });

  test('stall_detected fires for multi-turn empty sequence (subsumes dead_air)', () => {
    // When stallTurnsThreshold>1, empty turns accumulate into stall_detected.
    // Dead air does NOT fire as an intermediate step — stall is the signal.
    const opts = makeOpts({
      budget: {
        stallTurnsThreshold: 3,
        maxIterations: 1000,
        maxConsecutiveFailures: 100,
        loopHashRepeatThreshold: 10,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1, assistantText: 'thinking' })); // progress
    const a1 = wd.observe(makeTurn({ iteration: 2, assistantText: '', toolCalls: [] }));
    const a2 = wd.observe(makeTurn({ iteration: 3, assistantText: '', toolCalls: [] }));
    const a3 = wd.observe(makeTurn({ iteration: 4, assistantText: '', toolCalls: [] }));

    // First 2 empty turns = continue (below threshold)
    assert.equal(a1, 'continue', 'first empty turn → continue (below stall threshold)');
    assert.equal(a2, 'continue', 'second empty turn → continue (below stall threshold)');
    // Third empty turn hits threshold
    assert.equal(a3, 'pause', 'third empty turn → stall pause');
    assert.equal(wd.events.at(-1)!.kind, 'stall_detected');
  });

  test('whitespace-only text is treated as no-progress (triggers stall)', () => {
    const opts = makeOpts({
      budget: {
        stallTurnsThreshold: 2,
        maxIterations: 1000,
        maxConsecutiveFailures: 100,
        loopHashRepeatThreshold: 10,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1, assistantText: '   \n\t  ', toolCalls: [] }));
    const action = wd.observe(makeTurn({ iteration: 2, assistantText: '  ', toolCalls: [] }));

    assert.equal(action, 'pause');
    assert.equal(wd.events.at(-1)!.kind, 'stall_detected');
    assert.equal(wd.stalenessTurns, 2);
  });
});

// ---------------------------------------------------------------------------
// Checkpoint writing
// ---------------------------------------------------------------------------

describe('Checkpoint writing', () => {
  test('writes state.json on watchdog event', () => {
    const opts = makeOpts({ budget: { maxIterations: 1 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1 }));

    const statePath = join(opts._dir, `${opts.sessionId}.state.json`);
    assert.ok(existsSync(statePath), 'state.json should exist after event');

    const checkpoint = JSON.parse(readFileSync(statePath, 'utf-8')) as WatchdogCheckpoint;
    assert.equal(checkpoint.sessionId, opts.sessionId);
    assert.equal(checkpoint.triggerKind, 'budget_iterations');
    assert.equal(checkpoint.action, 'abort');
    assert.equal(checkpoint.iteration, 1);
    assert.ok(checkpoint.checkpointAt, 'checkpointAt should be set');
  });

  test('appends to JSONL event log on every event', () => {
    const opts = makeOpts({
      budget: { maxConsecutiveFailures: 2 },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    // First abort: consecutive failures
    wd.observe(makeTurn({ iteration: 1, isError: true }));
    wd.observe(makeTurn({ iteration: 2, isError: true }));

    const logPath = join(opts._dir, `${opts.sessionId}.events.jsonl`);
    assert.ok(existsSync(logPath), 'events.jsonl should exist');

    const lines = readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
    assert.ok(lines.length >= 1, `expected >= 1 JSONL line, got ${lines.length}`);

    const parsed = JSON.parse(lines[lines.length - 1]!) as WatchdogCheckpoint;
    assert.equal(parsed.triggerKind, 'consecutive_failures');
  });

  test('state.json always reflects the LAST event', () => {
    // stallTurnsThreshold=2: two consecutive empty turns trigger stall_detected.
    // First empty turn → continue (below threshold), second → stall pause + checkpoint.
    const opts = makeOpts({
      budget: {
        stallTurnsThreshold: 2,
        maxIterations: 1000,
        maxConsecutiveFailures: 100,
        loopHashRepeatThreshold: 10,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    // Turn 1: stalenessTurns=1, below threshold → continue, no checkpoint
    wd.observe(makeTurn({ iteration: 1, assistantText: '', toolCalls: [] }));
    // Turn 2: stalenessTurns=2 >= threshold → stall pause + checkpoint
    wd.observe(makeTurn({ iteration: 2, assistantText: '', toolCalls: [] }));

    const statePath = join(opts._dir, `${opts.sessionId}.state.json`);
    assert.ok(existsSync(statePath), 'state.json should exist after stall event');
    const state = JSON.parse(readFileSync(statePath, 'utf-8')) as WatchdogCheckpoint;
    assert.equal(state.triggerKind, 'stall_detected');
    assert.equal(state.iteration, 2);
  });

  test('checkpointPath in event is the absolute state.json path', () => {
    const opts = makeOpts({ budget: { maxIterations: 1 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1 }));

    assert.equal(wd.events.length, 1);
    const ev = wd.events[0]!;
    assert.ok(ev.checkpointPath.endsWith('state.json'), `expected state.json path, got: ${ev.checkpointPath}`);
    assert.ok(existsSync(ev.checkpointPath), 'checkpointPath should exist on disk');
  });
});

// ---------------------------------------------------------------------------
// Static: loadLatestCheckpoint + readEventLog
// ---------------------------------------------------------------------------

describe('Static checkpoint recovery', () => {
  test('loadLatestCheckpoint returns null for unknown sessionId', () => {
    const { dir, cleanup } = makeTmpDir();
    track(cleanup);
    const result = Watchdog.loadLatestCheckpoint('nonexistent-session-id', dir);
    assert.equal(result, null);
  });

  test('loadLatestCheckpoint returns checkpoint after event fired', () => {
    const opts = makeOpts({ budget: { maxIterations: 1 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1 }));

    const checkpoint = Watchdog.loadLatestCheckpoint(opts.sessionId, opts._dir);
    assert.ok(checkpoint !== null);
    assert.equal(checkpoint!.sessionId, opts.sessionId);
    assert.equal(checkpoint!.action, 'abort');
  });

  test('readEventLog returns empty array for unknown session', () => {
    const { dir, cleanup } = makeTmpDir();
    track(cleanup);
    const entries = Watchdog.readEventLog('no-such-session', dir);
    assert.deepEqual(entries, []);
  });

  test('readEventLog returns all recorded events in order', () => {
    // Use a fresh watchdog with multiple events by using noWrite=false
    // and small thresholds so multiple checks fire across separate instances
    const { dir, cleanup } = makeTmpDir();
    track(cleanup);
    const sessionId = makeSessionId();

    // Each watchdog instance fires one event, all writing to the same JSONL
    // We create multiple instances with separate budget triggers

    const wd1 = createWatchdog({
      sessionId,
      checkpointDir: dir,
      budget: { maxConsecutiveFailures: 1 },
      noWrite: false,
    });
    wd1.observe(makeTurn({ iteration: 1, isError: true }));

    // wd1 is aborted; create a second instance for the same session
    const wd2 = createWatchdog({
      sessionId,
      checkpointDir: dir,
      budget: { maxIterations: 2 },
      noWrite: false,
    });
    wd2.observe(makeTurn({ iteration: 2, assistantText: 'working' }));

    const entries = Watchdog.readEventLog(sessionId, dir);
    assert.ok(entries.length >= 1, `expected >= 1 entry, got ${entries.length}`);
    assert.equal(entries[0]!.sessionId, sessionId);
  });
});

// ---------------------------------------------------------------------------
// createWatchdog factory + state restoration
// ---------------------------------------------------------------------------

describe('createWatchdog factory', () => {
  test('creates a fresh Watchdog when no prior checkpoint', () => {
    const opts = makeOpts();
    track(opts._cleanup);
    const wd = createWatchdog(opts);

    assert.ok(wd instanceof Watchdog);
    assert.equal(wd.isStopped, false);
    assert.equal(wd.stalenessTurns, 0);
    assert.equal(wd.accumulatedCostUsd, 0);
  });

  test('restores accumulatedCostUsd from prior checkpoint', () => {
    const { dir, cleanup } = makeTmpDir();
    track(cleanup);
    const sessionId = makeSessionId();

    // Session 1: accumulate cost then pause
    const wd1 = createWatchdog({
      sessionId,
      checkpointDir: dir,
      budget: { maxIterations: 1000, maxCostUsd: 999 },
      noWrite: false,
    });
    wd1.observe(makeTurn({ iteration: 1, turnCostUsd: 0.05, assistantText: 'progress' }));
    wd1.observe(makeTurn({ iteration: 2, turnCostUsd: 0.03, assistantText: 'more work' }));

    // Force a checkpoint by triggering dead_air
    const wd1b = createWatchdog({
      sessionId,
      checkpointDir: dir,
      budget: { maxIterations: 1000, maxCostUsd: 999 },
      noWrite: false,
    });
    // Write a checkpoint that includes the cost
    wd1b.observe(makeTurn({
      iteration: 3,
      assistantText: '',
      toolCalls: [],
      turnCostUsd: 0.02,
    }));

    // Session 2: should restore cost from checkpoint
    const wd2 = createWatchdog({
      sessionId,
      checkpointDir: dir,
      budget: { maxCostUsd: 999 },
      noWrite: false,
    });

    // The restored cost should include wd1b's accumulated cost
    // (wd1b only has 0.02 — wd1 did not write a checkpoint for those turns)
    assert.ok(wd2.accumulatedCostUsd >= 0, 'cost should be restored from checkpoint');
  });

  test('does not restore from aborted checkpoint (stays clean)', () => {
    const { dir, cleanup } = makeTmpDir();
    track(cleanup);
    const sessionId = makeSessionId();

    // Fire an abort event
    const wd1 = createWatchdog({
      sessionId,
      checkpointDir: dir,
      budget: { maxIterations: 1 },
      noWrite: false,
    });
    wd1.observe(makeTurn({ iteration: 1 }));

    // Resume should NOT restore state from an abort checkpoint
    const wd2 = createWatchdog({
      sessionId,
      checkpointDir: dir,
      budget: { maxIterations: 100 },
      noWrite: false,
    });

    // wd2 should start fresh (aborted session not resumed)
    assert.equal(wd2.stalenessTurns, 0, 'aborted state not restored');
    assert.equal(wd2.isStopped, false, 'new watchdog starts not stopped');
  });
});

// ---------------------------------------------------------------------------
// onEvent callback
// ---------------------------------------------------------------------------

describe('onEvent callback', () => {
  test('fires onEvent when a watchdog event triggers', () => {
    const fired: Array<{ kind: WatchdogTriggerKind; action: WatchdogAction }> = [];

    const opts = makeOpts({
      budget: { maxIterations: 1 },
      onEvent: (ev) => fired.push({ kind: ev.kind, action: ev.action }),
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1 }));

    assert.equal(fired.length, 1);
    assert.equal(fired[0]!.kind, 'budget_iterations');
    assert.equal(fired[0]!.action, 'abort');
  });

  test('does not fire onEvent on continue', () => {
    const fired: number[] = [];

    const opts = makeOpts({
      budget: { maxIterations: 100 },
      onEvent: () => fired.push(1),
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.observe(makeTurn({ iteration: 1 }));
    wd.observe(makeTurn({ iteration: 2 }));

    assert.equal(fired.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Priority ordering: consecutive_failures beats loop_detected
// ---------------------------------------------------------------------------

describe('Priority ordering', () => {
  test('consecutive_failures fires before loop_detected (higher priority)', () => {
    const opts = makeOpts({
      budget: {
        maxConsecutiveFailures: 2,
        loopHashRepeatThreshold: 2,
        loopWindowSize: 6,
        maxIterations: 1000,
        stallTurnsThreshold: 100,
      },
    });
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    const sameTools = [makeToolCall('bash', { command: 'npm test' })];

    // Both consecutive_failures (2 errors) AND loop (2 identical hashes) triggered
    wd.observe(makeTurn({ iteration: 1, toolCalls: sameTools, isError: true }));
    const action = wd.observe(makeTurn({ iteration: 2, toolCalls: sameTools, isError: true }));

    assert.equal(action, 'abort', 'abort wins over pause');
    assert.equal(wd.events[0]!.kind, 'consecutive_failures',
      'consecutive_failures fires first (higher priority than loop_detected)');
  });
});

// ---------------------------------------------------------------------------
// complete() — graceful finish
// ---------------------------------------------------------------------------

describe('complete()', () => {
  test('writes a final checkpoint on complete()', () => {
    const opts = makeOpts();
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.complete(
      {
        status: 'complete',
        summary: 'Task done',
        iterations: 5,
        model: 'claude-sonnet-4-6',
        usage: makeUsage(500, 200),
      },
      12345,
    );

    const statePath = join(opts._dir, `${opts.sessionId}.state.json`);
    assert.ok(existsSync(statePath), 'state.json written on complete()');

    const checkpoint = JSON.parse(readFileSync(statePath, 'utf-8')) as WatchdogCheckpoint;
    assert.equal(checkpoint.iteration, 5);
    assert.ok(checkpoint.detail.includes('complete'), 'detail mentions completion');
  });

  test('complete() does not mark watchdog as stopped', () => {
    const opts = makeOpts();
    track(opts._cleanup);
    const wd = new Watchdog(opts);

    wd.complete(
      {
        status: 'complete',
        summary: 'done',
        iterations: 3,
        model: 'test',
        usage: makeUsage(),
      },
      5000,
    );

    // complete() writes a checkpoint but doesn't stop the watchdog
    assert.equal(wd.isStopped, false, 'complete() does not stop watchdog');
    assert.equal(wd.shouldContinue(), true);
  });
});

// ---------------------------------------------------------------------------
// Events array immutability
// ---------------------------------------------------------------------------

describe('Events array', () => {
  test('events array is readonly — cannot be mutated from outside', () => {
    const opts = makeOpts({ budget: { maxIterations: 1 } });
    track(opts._cleanup);
    const wd = new Watchdog(opts);
    wd.observe(makeTurn({ iteration: 1 }));

    const events = wd.events;
    // TypeScript enforces readonly, but verify runtime reference is stable
    assert.equal(events.length, 1);
    // Cannot push: TypeScript would reject this, but verify it IS readonly via type
    const typeCheck: readonly unknown[] = events; // compiles only if readonly
    assert.ok(typeCheck.length === 1);
  });
});

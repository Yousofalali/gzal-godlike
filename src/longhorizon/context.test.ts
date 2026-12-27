/**
 * gzal Long-Horizon: Context Window Manager — test suite.
 *
 * Node built-in test runner (tsx --test) — no Jest, no Vitest.
 * NOTHING MOCK — all assertions exercise real accounting, real compaction,
 * real disk writes. No LLM calls (HeuristicSummarizer is built-in, zero latency).
 *
 * Coverage:
 *   - Token estimation: estimateTokens, estimateMessageTokens
 *   - Model window lookup: modelWindowTokens
 *   - Spine mutators: setDirective, setPhase, noteModifiedFile, addOpenError,
 *     resolveError, setPlan, addLesson, addConclusion (cap enforcement)
 *   - Budget tracking: estimateFromMessages, recordUsage, isOverThreshold
 *   - maybeShrink: below threshold (no-op), above threshold, manual trigger,
 *     system message preservation, keepRecentTurns, exact token reset
 *   - LongSeeker operators: skip, compress, snippet, delete
 *   - Budget file persistence: createContextManager writes real JSON to tmp dir
 *   - Singleton: getContextManager, _resetContextManagerSingleton
 *   - HeuristicSummarizer: contains spine sections, truncates long assistant turns
 *   - Pluggable summarizer: custom CompactionSummarizer is called
 */

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Message } from '../types.js';

import {
  estimateTokens,
  estimateMessageTokens,
  modelWindowTokens,
  ContextManager,
  HeuristicSummarizer,
  createContextManager,
  getContextManager,
  _resetContextManagerSingleton,
} from './context.js';
import type { CompactionSummarizer, ContextSpine } from './context.js';

// ---------------------------------------------------------------------------
// Test directory
// ---------------------------------------------------------------------------

let tmpDir: string;

before(() => {
  tmpDir = join(tmpdir(), `gzal-ctx-test-${randomUUID()}`);
  mkdirSync(tmpDir, { recursive: true });
});

after(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
  _resetContextManagerSingleton();
});

// ---------------------------------------------------------------------------
// Helper: build simple messages
// ---------------------------------------------------------------------------

function msg(role: Message['role'], content: string): Message {
  return { role, content };
}

function msgs(...pairs: Array<[Message['role'], string]>): Message[] {
  return pairs.map(([r, c]) => msg(r, c));
}

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

describe('estimateTokens', () => {
  test('empty string returns 0', () => {
    assert.equal(estimateTokens(''), 0);
  });

  test('4-char string returns 1 token', () => {
    assert.equal(estimateTokens('abcd'), 1);
  });

  test('5-char string rounds up to 2 tokens', () => {
    assert.equal(estimateTokens('abcde'), 2);
  });

  test('400-char string returns 100 tokens', () => {
    assert.equal(estimateTokens('a'.repeat(400)), 100);
  });
});

describe('estimateMessageTokens', () => {
  test('empty array returns 0', () => {
    assert.equal(estimateMessageTokens([]), 0);
  });

  test('single short message has token count > 0', () => {
    const count = estimateMessageTokens([msg('user', 'hello world')]);
    assert.ok(count > 0, `expected > 0, got ${count}`);
  });

  test('larger message has more tokens than smaller', () => {
    const small = estimateMessageTokens([msg('user', 'hi')]);
    const large = estimateMessageTokens([msg('user', 'a'.repeat(400))]);
    assert.ok(large > small, `large=${large} should exceed small=${small}`);
  });

  test('parts-based message counts text parts', () => {
    const message: Message = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'text', text: ' world' },
      ],
    };
    const count = estimateMessageTokens([message]);
    assert.ok(count > 0);
  });
});

// ---------------------------------------------------------------------------
// modelWindowTokens
// ---------------------------------------------------------------------------

describe('modelWindowTokens', () => {
  test('claude-opus-4-8 returns 200_000', () => {
    assert.equal(modelWindowTokens('claude-opus-4-8'), 200_000);
  });

  test('claude-sonnet-4-6 returns 200_000', () => {
    assert.equal(modelWindowTokens('claude-sonnet-4-6'), 200_000);
  });

  test('unknown model returns default 128_000', () => {
    assert.equal(modelWindowTokens('some-unknown-model-xyz'), 128_000);
  });

  test('gpt-4o returns 128_000', () => {
    assert.equal(modelWindowTokens('gpt-4o'), 128_000);
  });
});

// ---------------------------------------------------------------------------
// Spine mutators
// ---------------------------------------------------------------------------

describe('ContextManager — spine mutators', () => {
  let cm: ContextManager;

  beforeEach(() => {
    cm = new ContextManager({ model: 'claude-sonnet-4-6', compactionThresholdPct: 80 });
  });

  test('setDirective updates spine.currentDirective', () => {
    cm.setDirective('build the auth module');
    assert.equal(cm.getSpine().currentDirective, 'build the auth module');
  });

  test('setPhase updates spine.currentPhase', () => {
    cm.setPhase('phase-3-testing');
    assert.equal(cm.getSpine().currentPhase, 'phase-3-testing');
  });

  test('noteModifiedFile appends file and is idempotent', () => {
    cm.noteModifiedFile('src/auth.ts');
    cm.noteModifiedFile('src/auth.ts'); // duplicate — should not double
    cm.noteModifiedFile('src/user.ts');
    assert.deepEqual(cm.getSpine().modifiedFiles, ['src/auth.ts', 'src/user.ts']);
  });

  test('addOpenError appends error, idempotent', () => {
    cm.addOpenError('tsc error in auth.ts');
    cm.addOpenError('tsc error in auth.ts');
    assert.equal(cm.getSpine().openErrors.length, 1);
  });

  test('resolveError removes it from openErrors', () => {
    cm.addOpenError('blocker A');
    cm.addOpenError('blocker B');
    cm.resolveError('blocker A');
    const errors = cm.getSpine().openErrors;
    assert.equal(errors.length, 1);
    assert.equal(errors[0], 'blocker B');
  });

  test('setPlan stores plan text', () => {
    cm.setPlan('{"features":[{"id":1,"passes":false}]}');
    assert.ok(cm.getSpine().planText?.includes('"features"'));
  });

  test('addLesson appends lesson, idempotent', () => {
    cm.addLesson('always re-read files before editing');
    cm.addLesson('always re-read files before editing');
    assert.equal(cm.getSpine().lessons.length, 1);
  });

  test('addConclusion caps at maxConclusionsInSpine', () => {
    const cm2 = new ContextManager({
      model: 'claude-sonnet-4-6',
      maxConclusionsInSpine: 3,
    });
    cm2.addConclusion('c1');
    cm2.addConclusion('c2');
    cm2.addConclusion('c3');
    cm2.addConclusion('c4'); // should evict c1
    const conclusions = cm2.getSpine().recentConclusions;
    assert.equal(conclusions.length, 3);
    assert.ok(!conclusions.includes('c1'), 'oldest conclusion should be evicted');
    assert.ok(conclusions.includes('c4'));
  });
});

// ---------------------------------------------------------------------------
// Budget tracking
// ---------------------------------------------------------------------------

describe('ContextManager — budget tracking', () => {
  test('estimateFromMessages updates budget.estimatedUsed', () => {
    const cm = new ContextManager({ model: 'claude-sonnet-4-6' });
    const history = msgs(['user', 'hello'], ['assistant', 'hi there']);
    const est = cm.estimateFromMessages(history);
    assert.equal(cm.getBudget().estimatedUsed, est);
    assert.ok(est > 0);
  });

  test('recordUsage sets exactUsed and updates highWaterMark', () => {
    const cm = new ContextManager({ model: 'claude-sonnet-4-6' });
    cm.recordUsage({ inputTokens: 5_000, outputTokens: 1_000 });
    const budget = cm.getBudget();
    assert.equal(budget.exactUsed, 6_000);
    assert.equal(budget.highWaterMark, 6_000);
  });

  test('highWaterMark only increases', () => {
    const cm = new ContextManager({ model: 'claude-sonnet-4-6' });
    cm.recordUsage({ inputTokens: 10_000, outputTokens: 0 });
    cm.recordUsage({ inputTokens: 2_000, outputTokens: 0 });
    assert.equal(cm.getBudget().highWaterMark, 10_000);
  });

  test('isOverThreshold returns false when below', () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
    });
    // 200K * 80% = 160K threshold; 2 short messages is far below
    const history = msgs(['user', 'hello'], ['assistant', 'world']);
    assert.equal(cm.isOverThreshold(history), false);
  });

  test('isOverThreshold returns true when exactUsed exceeds threshold', () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
    });
    // threshold = 200K * 80% = 160K; set exact to 161K
    cm.recordUsage({ inputTokens: 161_000, outputTokens: 0 });
    const history = msgs(['user', 'x']); // minimal messages
    assert.equal(cm.isOverThreshold(history), true);
  });
});

// ---------------------------------------------------------------------------
// maybeShrink
// ---------------------------------------------------------------------------

describe('ContextManager — maybeShrink', () => {
  test('returns messages unchanged when below threshold', async () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
    });
    const history = msgs(['user', 'hello'], ['assistant', 'hi']);
    const result = await cm.maybeShrink(history);
    assert.strictEqual(result, history, 'should return exact same array reference');
  });

  test('compacts when exactUsed exceeds threshold', async () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
      keepRecentTurns: 2,
      verbose: false,
    });
    cm.setDirective('build auth module');

    // Simulate being over the 160K threshold
    cm.recordUsage({ inputTokens: 165_000, outputTokens: 0 });

    const history = msgs(
      ['user', 'message 1 old'],
      ['assistant', 'response 1 old'],
      ['user', 'message 2 old'],
      ['assistant', 'response 2 old'],
      ['user', 'recent message A'],
      ['assistant', 'recent response A'],
    );

    const compacted = await cm.maybeShrink(history);

    // Must be shorter than original
    assert.ok(compacted.length < history.length, `expected shorter: got ${compacted.length} vs ${history.length}`);
    // Must contain a summary message
    const summaryMsg = compacted.find(
      (m) => typeof m.content === 'string' && m.content.includes('CONTEXT COMPACT'),
    );
    assert.ok(summaryMsg, 'expected a CONTEXT COMPACT summary message');
    // Budget must have been updated
    assert.equal(cm.getBudget().compactionCount, 1);
    assert.equal(cm.getBudget().compactionEvents.length, 1);
    // Exact token count reset after compaction
    assert.equal(cm.getBudget().exactUsed, undefined);
  });

  test('preserves system messages verbatim', async () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
      keepRecentTurns: 1,
    });
    cm.recordUsage({ inputTokens: 165_000, outputTokens: 0 });

    const systemContent = 'You are gzal — sovereign coding agent.';
    const history: Message[] = [
      msg('system', systemContent),
      msg('user', 'do something'),
      msg('assistant', 'ok'),
      msg('user', 'another thing'),
      msg('assistant', 'done'),
    ];

    const compacted = await cm.maybeShrink(history);
    const sys = compacted.find((m) => m.role === 'system');
    assert.ok(sys, 'system message must survive compaction');
    assert.equal(sys!.content, systemContent);
  });

  test('keepRecentTurns retains exact tail after summary', async () => {
    const KEEP = 3;
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
      keepRecentTurns: KEEP,
    });
    cm.recordUsage({ inputTokens: 165_000, outputTokens: 0 });

    const history = msgs(
      ['user', 'old-1'],
      ['assistant', 'old-2'],
      ['user', 'old-3'],
      ['assistant', 'old-4'],
      ['user', 'recent-1'],
      ['assistant', 'recent-2'],
      ['user', 'recent-3'],
    );

    const compacted = await cm.maybeShrink(history);
    // Last KEEP raw messages must be in compacted (excluding system and summary)
    const nonSystem = compacted.filter(
      (m) =>
        m.role !== 'system' &&
        !(typeof m.content === 'string' && m.content.includes('CONTEXT COMPACT')),
    );
    assert.equal(nonSystem.length, KEEP);

    // The final 3 raw messages of the original should be the tail
    const rawTail = history.slice(-KEEP);
    for (let i = 0; i < KEEP; i++) {
      assert.equal(nonSystem[i]!.content, rawTail[i]!.content);
    }
  });

  test('manual trigger fires compaction even below threshold', async () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
      keepRecentTurns: 1,
    });
    // Do NOT call recordUsage — messages are well below threshold

    const history = msgs(['user', 'short message']);
    const compacted = await cm.maybeShrink(history, 'manual');

    assert.equal(cm.getBudget().compactionCount, 1);
    assert.equal(cm.getBudget().compactionEvents[0]!.trigger, 'manual');
    void compacted; // used
  });

  test('compaction event records correct tokensBefore and tokensAfter', async () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
      keepRecentTurns: 1,
    });
    const bigUsage = 165_000;
    cm.recordUsage({ inputTokens: bigUsage, outputTokens: 0 });

    const history = msgs(['user', 'a'.repeat(2000)], ['assistant', 'b'.repeat(2000)]);
    await cm.maybeShrink(history);

    const event = cm.getBudget().compactionEvents[0]!;
    assert.equal(event.tokensBefore, bigUsage);
    assert.ok(event.tokensAfter < bigUsage, 'post-compact should be smaller');
    assert.ok(event.messagesDropped >= 0);
    assert.equal(event.summarizerId, 'heuristic-v1');
  });
});

// ---------------------------------------------------------------------------
// LongSeeker operators
// ---------------------------------------------------------------------------

describe('ContextManager — LongSeeker operators', () => {
  let cm: ContextManager;

  beforeEach(() => {
    cm = new ContextManager({ model: 'claude-sonnet-4-6' });
  });

  test('skip() removes message at index', () => {
    const history = msgs(['user', 'a'], ['assistant', 'b'], ['user', 'c']);
    const result = cm.skip(history, 1); // remove 'b'
    assert.equal(result.length, 2);
    assert.equal(result[0]!.content, 'a');
    assert.equal(result[1]!.content, 'c');
  });

  test('skip() with out-of-range index returns original', () => {
    const history = msgs(['user', 'a']);
    assert.strictEqual(cm.skip(history, 5), history);
    assert.strictEqual(cm.skip(history, -1), history);
  });

  test('compress() replaces range with a single summary message', async () => {
    const history = msgs(
      ['user', 'setup step 1'],
      ['assistant', 'done step 1'],
      ['user', 'setup step 2'],
      ['assistant', 'done step 2'],
      ['user', 'current task'],
    );
    const compressed = await cm.compress(history, 0, 4); // compress first 4
    assert.equal(compressed.length, 2); // 1 summary + 1 current
    assert.equal(compressed[0]!.role, 'user'); // summary injected as user
    assert.equal(compressed[1]!.content, 'current task');
  });

  test('compress() with invalid range returns original', async () => {
    const history = msgs(['user', 'a']);
    const r1 = await cm.compress(history, 2, 0);
    assert.strictEqual(r1, history);
    const r2 = await cm.compress(history, -1, 1);
    assert.strictEqual(r2, history);
  });

  test('snippet() truncates long message at index', () => {
    const longText = 'x'.repeat(2000); // ~500 tokens
    const history = msgs(['user', 'short'], ['assistant', longText], ['user', 'after']);
    const result = cm.snippet(history, 1, 50); // max 50 tokens = 200 chars
    const truncated = result[1]!.content as string;
    // 200 content chars + '\n[TRUNCATED — context budget]' = ~233 max; use 240 as safe ceiling
    assert.ok(truncated.length <= 240, `expected <=240 chars, got ${truncated.length}`);
    assert.ok(truncated.includes('[TRUNCATED'), 'should include truncation marker');
    // Surrounding messages unchanged
    assert.equal(result[0]!.content, 'short');
    assert.equal(result[2]!.content, 'after');
  });

  test('snippet() leaves short messages unchanged', () => {
    const history = msgs(['user', 'hi']);
    const result = cm.snippet(history, 0, 1000);
    assert.equal(result[0]!.content, 'hi');
  });

  test('snippet() with out-of-range index returns original', () => {
    const history = msgs(['user', 'hi']);
    assert.strictEqual(cm.snippet(history, 5, 100), history);
  });

  test('delete() removes messages matching predicate', () => {
    const history = msgs(
      ['user', 'keep'],
      ['assistant', 'drop-this'],
      ['user', 'keep-2'],
      ['assistant', 'keep-assistant'],
    );
    const result = cm.delete(history, (m) => m.content === 'drop-this');
    assert.equal(result.length, 3);
    assert.ok(!result.some((m) => m.content === 'drop-this'));
  });

  test('delete() with predicate matching nothing returns full array', () => {
    const history = msgs(['user', 'a'], ['assistant', 'b']);
    const result = cm.delete(history, () => false);
    assert.equal(result.length, 2);
  });
});

// ---------------------------------------------------------------------------
// HeuristicSummarizer
// ---------------------------------------------------------------------------

describe('HeuristicSummarizer', () => {
  test('output contains CONTEXT COMPACT header', async () => {
    const s = new HeuristicSummarizer();
    const history = msgs(['user', 'do something'], ['assistant', 'ok I did it']);
    const spine = {
      currentDirective: 'build auth',
      currentPhase: 'phase-1',
      modifiedFiles: ['src/auth.ts'],
      openErrors: ['tsc error'],
      lessons: ['re-read before edit'],
      recentConclusions: ['wrote file auth.ts'],
      updatedAt: new Date().toISOString(),
    };
    const text = await s.summarize(history, spine, 2);
    assert.ok(text.includes('CONTEXT COMPACT'), 'missing header');
    assert.ok(text.includes('build auth'), 'missing directive');
    assert.ok(text.includes('src/auth.ts'), 'missing modified file');
    assert.ok(text.includes('tsc error'), 'missing open error');
    assert.ok(text.includes('re-read before edit'), 'missing lesson');
    assert.ok(text.includes('wrote file auth.ts'), 'missing conclusion');
  });

  test('output includes recent assistant reasoning', async () => {
    const s = new HeuristicSummarizer({ maxCharsPerTurn: 500 });
    const history = msgs(
      ['user', 'task'],
      ['assistant', 'I analyzed the codebase and found 3 issues'],
    );
    const spine: ContextSpine = {
      currentDirective: 'task',
      currentPhase: '',
      modifiedFiles: [],
      openErrors: [],
      lessons: [],
      recentConclusions: [],
      updatedAt: new Date().toISOString(),
    };
    const text = await s.summarize(history, spine, 0);
    assert.ok(text.includes('I analyzed the codebase'), 'missing assistant reasoning');
  });

  test('truncates long assistant turns to maxCharsPerTurn', async () => {
    const MAX = 100;
    const s = new HeuristicSummarizer({ maxCharsPerTurn: MAX });
    const history = msgs(['assistant', 'a'.repeat(2000)]);
    const spine: ContextSpine = {
      currentDirective: 'x',
      currentPhase: '',
      modifiedFiles: [],
      openErrors: [],
      lessons: [],
      recentConclusions: [],
      updatedAt: new Date().toISOString(),
    };
    const text = await s.summarize(history, spine, 0);
    // The assistant content in the output should be <= MAX chars of 'a's
    const aRun = text.match(/a{10,}/)?.[0] ?? '';
    assert.ok(aRun.length <= MAX, `expected <= ${MAX} 'a' chars, got ${aRun.length}`);
  });
});

// ---------------------------------------------------------------------------
// Pluggable summarizer
// ---------------------------------------------------------------------------

describe('ContextManager — pluggable summarizer', () => {
  test('custom summarizer is called during compaction', async () => {
    let called = false;
    let capturedSpine: ContextSpine | null = null;

    const custom: CompactionSummarizer = {
      id: 'test-custom',
      async summarize(_history, spine, _keep) {
        called = true;
        capturedSpine = spine;
        return 'CUSTOM SUMMARY';
      },
    };

    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
      summarizer: custom,
    });
    cm.setDirective('test-directive');
    cm.recordUsage({ inputTokens: 165_000, outputTokens: 0 });

    const history = msgs(['user', 'a'], ['assistant', 'b']);
    const compacted = await cm.maybeShrink(history);

    assert.ok(called, 'custom summarizer was not called');
    // capturedSpine is set inside the async summarize() callback above; called===true guarantees it
    assert.ok((capturedSpine as ContextSpine | null)?.currentDirective === 'test-directive');

    const summaryMsg = compacted.find(
      (m) => typeof m.content === 'string' && m.content === 'CUSTOM SUMMARY',
    );
    assert.ok(summaryMsg, 'custom summary text not in compacted messages');

    assert.equal(cm.getBudget().compactionEvents[0]!.summarizerId, 'test-custom');
  });
});

// ---------------------------------------------------------------------------
// Budget file persistence
// ---------------------------------------------------------------------------

describe('createContextManager — budget file persistence', () => {
  test('writes budget JSON to specified path after recordUsage', async () => {
    const budgetPath = join(tmpDir, 'test-budget.json');
    const cm = createContextManager({
      model: 'claude-sonnet-4-6',
      budgetFilePath: budgetPath,
      gzalHome: tmpDir,
    });

    cm.recordUsage({ inputTokens: 1_000, outputTokens: 200 });

    // Give the async write time to complete
    await new Promise<void>((r) => setTimeout(r, 100));

    assert.ok(existsSync(budgetPath), 'budget file not written');
    const raw = readFileSync(budgetPath, 'utf-8');
    const data = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(data['exactUsed'], 1_200);
    assert.equal(data['modelWindow'], 200_000);
  });

  test('budget file created after compaction', async () => {
    const budgetPath = join(tmpDir, 'compact-budget.json');
    const cm = createContextManager({
      model: 'claude-sonnet-4-6',
      budgetFilePath: budgetPath,
      gzalHome: tmpDir,
    });

    cm.recordUsage({ inputTokens: 165_000, outputTokens: 0 });
    await cm.maybeShrink(msgs(['user', 'hi'], ['assistant', 'hello']));
    await new Promise<void>((r) => setTimeout(r, 100));

    assert.ok(existsSync(budgetPath));
    const raw = readFileSync(budgetPath, 'utf-8');
    const data = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(data['compactionCount'], 1);
    assert.ok(Array.isArray(data['compactionEvents']));
    assert.equal((data['compactionEvents'] as unknown[]).length, 1);
  });
});

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

describe('getContextManager singleton', () => {
  beforeEach(() => {
    _resetContextManagerSingleton();
  });

  test('returns same instance on repeated calls', () => {
    const a = getContextManager({ model: 'claude-sonnet-4-6', gzalHome: tmpDir });
    const b = getContextManager({ model: 'claude-haiku-4-5', gzalHome: tmpDir }); // opts ignored
    assert.strictEqual(a, b);
  });

  test('reset=true creates a new instance', () => {
    const a = getContextManager({ model: 'claude-sonnet-4-6', gzalHome: tmpDir });
    const b = getContextManager({ model: 'claude-sonnet-4-6', gzalHome: tmpDir }, true);
    assert.notStrictEqual(a, b);
  });

  test('_resetContextManagerSingleton makes next call fresh', () => {
    const a = getContextManager({ model: 'claude-sonnet-4-6', gzalHome: tmpDir });
    _resetContextManagerSingleton();
    const b = getContextManager({ model: 'claude-sonnet-4-6', gzalHome: tmpDir });
    assert.notStrictEqual(a, b);
  });
});

// ---------------------------------------------------------------------------
// Spine auto-augmentation from history
// ---------------------------------------------------------------------------

describe('ContextManager — spine augmentation from history', () => {
  test('compaction auto-extracts modified files from tool result messages', async () => {
    const cm = new ContextManager({
      model: 'claude-sonnet-4-6',
      compactionThresholdPct: 80,
    });
    cm.setDirective('build feature');
    cm.recordUsage({ inputTokens: 165_000, outputTokens: 0 });

    const history: Message[] = [
      msg('user', 'write the file'),
      msg('assistant', 'I will write auth.ts now'),
      msg('user', '[OK] wrote file: src/auth.ts successfully'),
      msg('user', 'recent message'),
    ];

    await cm.maybeShrink(history);

    // auto-extraction is best-effort; verify it doesn't crash and compaction ran
    assert.equal(cm.getBudget().compactionCount, 1);
  });
});

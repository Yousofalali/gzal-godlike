/**
 * Structured loop-output tests — parser, schema, completion-token rule,
 * LoopOutput projection. Pure unit tests; no model calls, no network.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  STRUCTURED_STATUSES,
  buildStructuredOutputPrompt,
  dedupeFiles,
  extractJsonCandidates,
  getLoopOutputSchemaJson,
  loadLoopOutputSchema,
  parseStructuredLoopOutput,
  resolveLoopOutputSchemaPath,
  toLoopOutput,
  validateStructuredLoopOutput,
  type StructuredLoopOutput,
} from './structured.js';

const VALID_COMPLETE: StructuredLoopOutput = {
  status: 'complete',
  summary: 'Implemented the worktree dispatcher and ran tests.',
  filesModified: ['src/worktree.ts', 'src/worktree.test.ts'],
  completionToken: 'COMPLETE',
};

describe('loop-output JSON schema', () => {
  test('loads the canonical schema file', () => {
    const schema = loadLoopOutputSchema();
    assert.match(String(schema['$schema']), /json-schema\.org\/draft\/2020-12\/schema/);
    assert.equal(schema['type'], 'object');
    assert.equal(schema['additionalProperties'], false);
    assert.deepEqual(schema['required'], ['status', 'summary']);

    const properties = schema['properties'] as Record<string, Record<string, unknown>>;
    assert.deepEqual(properties['status']?.['enum'], [...STRUCTURED_STATUSES]);
    assert.ok(properties['summary']);
    assert.ok(properties['filesModified']);
    assert.ok(properties['completionToken']);

    const allOf = schema['allOf'] as Array<Record<string, unknown>>;
    assert.equal(allOf.length, 1);
  });

  test('getLoopOutputSchemaJson returns parseable compact JSON', () => {
    const json = getLoopOutputSchemaJson();
    const parsed = JSON.parse(json) as Record<string, unknown>;
    assert.equal(parsed['title'], 'GZAL LoopOutput (structured model contract)');
  });

  test('packageRoot override resolves an external schema copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'gzal-schema-root-'));
    try {
      mkdirSync(join(root, 'schemas'), { recursive: true });
      const canonical = loadLoopOutputSchema();
      writeFileSync(join(root, 'schemas', 'loop-output.schema.json'), JSON.stringify(canonical), 'utf-8');

      const resolved = resolveLoopOutputSchemaPath(root);
      assert.equal(resolved, join(root, 'schemas', 'loop-output.schema.json'));
      const loaded = loadLoopOutputSchema(root);
      assert.equal(loaded['title'], canonical['title']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('every structured status in the schema is accepted by the parser', () => {
    for (const status of STRUCTURED_STATUSES) {
      const payload = status === 'complete'
        ? { status, summary: 'done', completionToken: 'COMPLETE' }
        : { status, summary: `state ${status}` };
      const result = validateStructuredLoopOutput(payload, { expectedCompletionToken: 'COMPLETE' });
      assert.equal(result.ok, true, `status=${status} should validate`);
    }
  });
});

describe('extractJsonCandidates', () => {
  test('finds fenced blocks, raw JSON, and embedded JSON', () => {
    const fenced = 'Result:\n```json\n{"a":1}\n```\n';
    assert.equal(extractJsonCandidates(fenced)[0]?.source, 'fenced');
    assert.equal(extractJsonCandidates('{"a":1}')[0]?.source, 'raw');
    assert.equal(extractJsonCandidates('here you go: {"a":1} thanks')[0]?.source, 'embedded');
  });

  test('handles nested braces inside strings', () => {
    const payload = 'prefix {"status":"complete","summary":"has {braces} and \\"quotes\\"","completionToken":"COMPLETE"} suffix';
    const candidates = extractJsonCandidates(payload);
    assert.ok(candidates.length >= 1);
    assert.deepEqual(candidates[0]?.value, {
      status: 'complete',
      summary: 'has {braces} and "quotes"',
      completionToken: 'COMPLETE',
    });
  });

  test('returns no candidates for plain prose or malformed JSON', () => {
    assert.deepEqual(extractJsonCandidates('no json here'), []);
    assert.deepEqual(extractJsonCandidates('```json\n{bad json}\n```'), []);
  });
});

describe('parseStructuredLoopOutput', () => {
  test('parses raw JSON', () => {
    const res = parseStructuredLoopOutput(JSON.stringify(VALID_COMPLETE), {
      expectedCompletionToken: 'COMPLETE',
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.source, 'raw');
    assert.equal(res.output.status, 'complete');
    assert.equal(res.output.summary, VALID_COMPLETE.summary);
    assert.deepEqual(res.output.filesModified, VALID_COMPLETE.filesModified);
  });

  test('parses fenced JSON with prose around it', () => {
    const text = `Done! Here is the result:\n\n\`\`\`json\n${JSON.stringify(VALID_COMPLETE)}\n\`\`\`\n\nThanks.`;
    const res = parseStructuredLoopOutput(text, { expectedCompletionToken: 'COMPLETE' });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.source, 'fenced');
    assert.equal(res.output.status, 'complete');
  });

  test('parses JSON embedded in prose without a fence', () => {
    const text = `Finished. ${JSON.stringify(VALID_COMPLETE)} End.`;
    const res = parseStructuredLoopOutput(text, { expectedCompletionToken: 'COMPLETE' });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.source, 'embedded');
    assert.equal(res.output.status, 'complete');
  });

  test('accepts running without a completion token', () => {
    const res = parseStructuredLoopOutput('{"status":"running","summary":"still working"}', {
      expectedCompletionToken: 'COMPLETE',
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.output.status, 'running');
    assert.equal(res.output.completionToken, undefined);
  });

  test('rejects complete without a completion token', () => {
    const text = JSON.stringify({ status: 'complete', summary: 'done' });
    const res = parseStructuredLoopOutput(text, { expectedCompletionToken: 'COMPLETE' });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /completionToken is required/);
  });

  test('rejects a mismatched completion token even when JSON is otherwise valid', () => {
    const text = JSON.stringify({ ...VALID_COMPLETE, completionToken: 'NOT-DONE' });
    const res = parseStructuredLoopOutput(text, { expectedCompletionToken: 'COMPLETE' });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /completionToken mismatch/);
  });

  test('accepts any non-empty token when no expected token is supplied', () => {
    const text = JSON.stringify({ ...VALID_COMPLETE, completionToken: 'WHATEVER' });
    const res = parseStructuredLoopOutput(text);
    assert.equal(res.ok, true);
  });

  test('rejects unknown statuses and extra keys', () => {
    const badStatus = parseStructuredLoopOutput('{"status":"done","summary":"x"}');
    assert.equal(badStatus.ok, false);

    const extra = parseStructuredLoopOutput(JSON.stringify({ ...VALID_COMPLETE, surprise: true }));
    assert.equal(extra.ok, false);
    if (extra.ok) return;
    assert.match(extra.error, /schema validation failed/);
  });

  test('rejects an empty summary', () => {
    const res = parseStructuredLoopOutput(JSON.stringify({ ...VALID_COMPLETE, summary: '   ' }));
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /summary/);
  });

  test('skips invalid JSON candidates and selects the first contract-valid one', () => {
    const text = 'First {"status":"complete","summary":"missing token"} then ' + JSON.stringify(VALID_COMPLETE);
    const res = parseStructuredLoopOutput(text, { expectedCompletionToken: 'COMPLETE' });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.output.summary, VALID_COMPLETE.summary);
  });

  test('reports no JSON found', () => {
    const res = parseStructuredLoopOutput('I am done, COMPLETE!');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.candidatesFound, 0);
    assert.match(res.error, /no JSON object found/);
  });
});

describe('toLoopOutput', () => {
  test('merges structured and tool-detected files, dedupes, and carries metadata', () => {
    const output = toLoopOutput(VALID_COMPLETE, {
      iterations: 3,
      model: 'claude-sonnet-4-6',
      usage: { inputTokens: 10, outputTokens: 20 },
      toolFiles: ['src/worktree.ts', 'README.md'],
    });
    assert.equal(output.status, 'complete');
    assert.deepEqual(output.filesModified, ['src/worktree.ts', 'README.md', 'src/worktree.test.ts']);
    assert.equal(output.iterations, 3);
    assert.equal(output.model, 'claude-sonnet-4-6');
    assert.deepEqual(output.usage, { inputTokens: 10, outputTokens: 20 });
    assert.equal(output.completionToken, 'COMPLETE');
  });

  test('running output carries no completionToken and omits an empty file list', () => {
    const output = toLoopOutput(
      { status: 'running', summary: 'more to do' },
      { iterations: 1, model: 'm' },
    );
    assert.equal(output.status, 'running');
    assert.equal(output.filesModified, undefined);
    assert.equal(output.completionToken, undefined);
  });

  test('dedupeFiles preserves order', () => {
    assert.deepEqual(dedupeFiles(['b', 'a', 'b', '']), ['b', 'a']);
  });
});

describe('buildStructuredOutputPrompt', () => {
  test('names the fields and the configured completion token', () => {
    const prompt = buildStructuredOutputPrompt('COMPLETE');
    assert.match(prompt, /Structured output contract/);
    assert.match(prompt, /"status": "complete" \| "running" \| "error"/);
    assert.match(prompt, /"completionToken": "COMPLETE"/);
    assert.match(prompt, /loop-output\.schema\.json/);
    assert.match(prompt, /malformed or incomplete JSON is rejected/);
  });
});

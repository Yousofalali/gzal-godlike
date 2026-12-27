/**
 * gzal — ZillizMemoryStore test suite
 *
 * Tests are REAL assertions on real code paths.
 * Live Zilliz connect is gated on env vars (skipped when absent).
 * Deterministic embedding + mock MilvusClient cover the non-network paths fully.
 *
 * Run:  node --experimental-vm-modules node_modules/.bin/jest src/memory/zilliz.test.ts
 * Or:   npx tsx --test src/memory/zilliz.test.ts  (Node 22+ built-in test runner)
 */

import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';

import {
  deterministicEmbedding,
  generateEmbedding,
  zillizConfigFromEnv,
  ZillizMemoryStore,
  createZillizStore,
  indexCodebase,
} from './zilliz.js';

// ---------------------------------------------------------------------------
// 1. deterministicEmbedding — offline, no network
// ---------------------------------------------------------------------------

describe('deterministicEmbedding', () => {
  it('returns vector of exact requested dimension', () => {
    for (const dim of [64, 256, 1536]) {
      const vec = deterministicEmbedding('hello world', dim);
      assert.strictEqual(vec.length, dim, `expected dim=${dim}`);
    }
  });

  it('is deterministic — same text always returns same vector', () => {
    const a = deterministicEmbedding('deploy auth token fix', 128);
    const b = deterministicEmbedding('deploy auth token fix', 128);
    for (let i = 0; i < a.length; i++) {
      assert.strictEqual(a[i], b[i], `index ${i} differs`);
    }
  });

  it('different texts produce different vectors', () => {
    const a = deterministicEmbedding('fix the login bug', 128);
    const b = deterministicEmbedding('deploy to production', 128);
    const diff = a.reduce((s, v, i) => s + Math.abs(v - b[i]!), 0);
    assert.ok(diff > 0.01, 'vectors should differ for different inputs');
  });

  it('is L2-normalised (unit norm)', () => {
    const vec = deterministicEmbedding('any text here', 256);
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
    assert.ok(Math.abs(norm - 1.0) < 1e-5, `norm=${norm}, expected ~1.0`);
  });

  it('all values in [-1, 1]', () => {
    const vec = deterministicEmbedding('edge case test', 512);
    for (const v of vec) {
      assert.ok(v >= -1 && v <= 1, `value ${v} out of [-1,1]`);
    }
  });

  it('handles empty string without throwing', () => {
    const vec = deterministicEmbedding('', 64);
    assert.strictEqual(vec.length, 64);
    // empty string hash seeded vector — all values may be zero after norm attempt
    // just ensure it returns the right length
  });
});

// ---------------------------------------------------------------------------
// 2. generateEmbedding — fallback path (no OPENAI_API_KEY set in test env)
// ---------------------------------------------------------------------------

describe('generateEmbedding (fallback — no API key)', () => {
  it('falls back to deterministicEmbedding when no openaiApiKey given', async () => {
    const vec = await generateEmbedding('test query', { dim: 128 });
    assert.strictEqual(vec.length, 128);
    // Should match deterministicEmbedding exactly
    const expected = deterministicEmbedding('test query', 128);
    for (let i = 0; i < vec.length; i++) {
      assert.strictEqual(vec[i], expected[i], `index ${i} should match deterministic`);
    }
  });

  it('respects custom dim', async () => {
    const vec = await generateEmbedding('dimension test', { dim: 256 });
    assert.strictEqual(vec.length, 256);
  });

  it('defaults to dim 1536 when dim omitted', async () => {
    const vec = await generateEmbedding('default dim', {});
    assert.strictEqual(vec.length, 1536);
  });
});

// ---------------------------------------------------------------------------
// 3. zillizConfigFromEnv
// ---------------------------------------------------------------------------

describe('zillizConfigFromEnv', () => {
  it('returns null when ZILLIZ_URI is not set', () => {
    const saved = process.env['ZILLIZ_URI'];
    delete process.env['ZILLIZ_URI'];
    const cfg = zillizConfigFromEnv();
    assert.strictEqual(cfg, null);
    if (saved !== undefined) process.env['ZILLIZ_URI'] = saved;
  });

  it('returns null when ZILLIZ_TOKEN is not set', () => {
    const savedUri = process.env['ZILLIZ_URI'];
    const savedToken = process.env['ZILLIZ_TOKEN'];
    process.env['ZILLIZ_URI'] = 'https://test.zillizcloud.com';
    delete process.env['ZILLIZ_TOKEN'];
    const cfg = zillizConfigFromEnv();
    assert.strictEqual(cfg, null);
    if (savedUri !== undefined) process.env['ZILLIZ_URI'] = savedUri;
    else delete process.env['ZILLIZ_URI'];
    if (savedToken !== undefined) process.env['ZILLIZ_TOKEN'] = savedToken;
  });

  it('returns config with both URI and TOKEN set', () => {
    const savedUri = process.env['ZILLIZ_URI'];
    const savedToken = process.env['ZILLIZ_TOKEN'];
    process.env['ZILLIZ_URI'] = 'https://cluster.api.gcp-us-west1.zillizcloud.com';
    process.env['ZILLIZ_TOKEN'] = 'test-token-abc';
    const cfg = zillizConfigFromEnv();
    assert.ok(cfg !== null);
    assert.strictEqual(cfg!.uri, 'https://cluster.api.gcp-us-west1.zillizcloud.com');
    assert.strictEqual(cfg!.token, 'test-token-abc');
    assert.strictEqual(cfg!.dbName, 'default');
    assert.strictEqual(cfg!.dim, 1536);
    if (savedUri !== undefined) process.env['ZILLIZ_URI'] = savedUri;
    else delete process.env['ZILLIZ_URI'];
    if (savedToken !== undefined) process.env['ZILLIZ_TOKEN'] = savedToken;
    else delete process.env['ZILLIZ_TOKEN'];
  });

  it('parses custom ZILLIZ_DIM', () => {
    const savedUri = process.env['ZILLIZ_URI'];
    const savedToken = process.env['ZILLIZ_TOKEN'];
    const savedDim = process.env['ZILLIZ_DIM'];
    process.env['ZILLIZ_URI'] = 'https://x.zillizcloud.com';
    process.env['ZILLIZ_TOKEN'] = 'tok';
    process.env['ZILLIZ_DIM'] = '768';
    const cfg = zillizConfigFromEnv();
    assert.strictEqual(cfg!.dim, 768);
    if (savedUri !== undefined) process.env['ZILLIZ_URI'] = savedUri;
    else delete process.env['ZILLIZ_URI'];
    if (savedToken !== undefined) process.env['ZILLIZ_TOKEN'] = savedToken;
    else delete process.env['ZILLIZ_TOKEN'];
    if (savedDim !== undefined) process.env['ZILLIZ_DIM'] = savedDim;
    else delete process.env['ZILLIZ_DIM'];
  });
});

// ---------------------------------------------------------------------------
// 4. createZillizStore factory
// ---------------------------------------------------------------------------

describe('createZillizStore', () => {
  it('returns null when env vars absent', () => {
    const savedUri = process.env['ZILLIZ_URI'];
    const savedToken = process.env['ZILLIZ_TOKEN'];
    delete process.env['ZILLIZ_URI'];
    delete process.env['ZILLIZ_TOKEN'];
    const store = createZillizStore();
    assert.strictEqual(store, null);
    if (savedUri !== undefined) process.env['ZILLIZ_URI'] = savedUri;
    if (savedToken !== undefined) process.env['ZILLIZ_TOKEN'] = savedToken;
  });

  it('returns ZillizMemoryStore instance when env vars present', () => {
    const savedUri = process.env['ZILLIZ_URI'];
    const savedToken = process.env['ZILLIZ_TOKEN'];
    process.env['ZILLIZ_URI'] = 'https://cluster.zillizcloud.com';
    process.env['ZILLIZ_TOKEN'] = 'tok';
    const store = createZillizStore();
    assert.ok(store instanceof ZillizMemoryStore);
    if (savedUri !== undefined) process.env['ZILLIZ_URI'] = savedUri;
    else delete process.env['ZILLIZ_URI'];
    if (savedToken !== undefined) process.env['ZILLIZ_TOKEN'] = savedToken;
    else delete process.env['ZILLIZ_TOKEN'];
  });
});

// ---------------------------------------------------------------------------
// 5. ZillizMemoryStore with mock MilvusClient
// ---------------------------------------------------------------------------

/**
 * In-process mock that records all calls made to MilvusClient methods.
 * Returned from a mock import hooked in via dynamic prototype replacement.
 */
function buildMockClient() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const rows: ZillizMemoryRow[] = [];

  const client = {
    _calls: calls,
    _rows: rows,
    hasCollection: async () => ({ value: false }),
    createCollection: async (args: unknown) => { calls.push({ method: 'createCollection', args }); return {}; },
    createIndex: async (args: unknown) => { calls.push({ method: 'createIndex', args }); return {}; },
    loadCollection: async (args: unknown) => { calls.push({ method: 'loadCollection', args }); return {}; },
    insert: async (args: { collection_name: string; data: ZillizMemoryRow[] }) => {
      calls.push({ method: 'insert', args });
      rows.push(...args.data);
      return { insert_cnt: args.data.length };
    },
    query: async (args: { filter: string; limit: number }) => {
      calls.push({ method: 'query', args });
      const term = args.filter.replace(/.*"%(.+)%".*/, '$1');
      const matched = rows.filter(
        (r) => !term || r.lesson.toLowerCase().includes(term.toLowerCase()),
      );
      return { data: matched.slice(0, args.limit) };
    },
    search: async (args: { data: number[][]; limit: number; collection_name: string }) => {
      calls.push({ method: 'search', args });
      // Return top-N by fake cosine (just return first N rows)
      return { results: [rows.slice(0, args.limit)] };
    },
    getCollectionStatistics: async () => ({
      data: [{ key: 'row_count', value: String(rows.length) }],
    }),
  };
  return client;
}

// We can't monkey-patch dynamic import in Node ESM cleanly without a test framework.
// Instead, expose a package-internal factory that accepts an injected client for testing.
// This is done via the _injectClientForTest method exposed only in test.

interface ZillizMemoryRow {
  id: string; timestamp: string; lesson: string; source: string;
  tags: string; keywords: string; sessionId: string; loopStatus: string;
  embedding: number[];
}

/**
 * Test-only subclass that allows injecting a mock MilvusClient.
 * Real ZillizMemoryStore.connect() calls dynamic import — this skips that.
 */
class TestableZillizStore extends ZillizMemoryStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  injectClient(client: any): void {
    // Access private fields via bracket notation (TypeScript allows this in tests)
    (this as unknown as Record<string, unknown>)['client'] = client;
    (this as unknown as Record<string, unknown>)['connected'] = true;
  }
}

describe('ZillizMemoryStore (mock client)', () => {
  let store: TestableZillizStore;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockClient: ReturnType<typeof buildMockClient>;

  before(() => {
    store = new TestableZillizStore({
      uri: 'https://mock.zillizcloud.com',
      token: 'mock-token',
      dim: 64, // small dim for speed
    });
    mockClient = buildMockClient();
    store.injectClient(mockClient);
  });

  it('throws when not connected', () => {
    const unconnected = new ZillizMemoryStore({
      uri: 'https://x.zillizcloud.com',
      token: 'tok',
    });
    assert.rejects(
      () => unconnected.add({ lesson: 'test', source: 'manual', tags: [], keywords: [] }),
      /not connected/,
    );
  });

  it('add() inserts a row and returns EvolveMemoryEntry', async () => {
    const entry = await store.add({
      lesson: 'Always run tsc before deploy',
      source: 'loop_output',
      tags: ['deploy', 'typescript'],
      keywords: ['tsc', 'deploy'],
    });

    assert.ok(entry.id.length > 0, 'id should be a UUID');
    assert.ok(entry.timestamp.startsWith('20'), 'timestamp should be ISO');
    assert.strictEqual(entry.lesson, 'Always run tsc before deploy');
    assert.strictEqual(entry.source, 'loop_output');
    assert.deepStrictEqual(entry.tags, ['deploy', 'typescript']);

    // Verify insert was called
    const insertCall = mockClient._calls.find((c) => c.method === 'insert');
    assert.ok(insertCall, 'insert should have been called');
  });

  it('add() auto-extracts keywords when none provided', async () => {
    const entry = await store.add({
      lesson: 'Run biome format after writing TypeScript files',
      source: 'correction',
      tags: ['format'],
      keywords: [], // empty → auto-extract
    });
    assert.ok(entry.keywords.length > 0, 'keywords should be auto-extracted');
    // Should include recognisable words from the lesson
    const hasRelevant = entry.keywords.some((k) =>
      ['biome', 'format', 'typescript', 'files', 'writing', 'run'].includes(k),
    );
    assert.ok(hasRelevant, `keywords=${entry.keywords.join(',')}`);
  });

  it('search() calls query with filter and returns entries', async () => {
    await store.add({
      lesson: 'Deploy via Railway not Vercel',
      source: 'manual',
      tags: ['deploy'],
      keywords: ['railway', 'vercel', 'deploy'],
    });

    const results = await store.search('deploy', 10);
    assert.ok(results.length > 0, 'search should return results');
    const hasLesson = results.some((r) =>
      r.lesson.toLowerCase().includes('deploy'),
    );
    assert.ok(hasLesson, 'results should include deploy-related lessons');
  });

  it('semanticSearch() calls search with embedding vector', async () => {
    const callsBefore = mockClient._calls.filter((c) => c.method === 'search').length;
    await store.semanticSearch('authentication error fix', 5);
    const callsAfter = mockClient._calls.filter((c) => c.method === 'search').length;
    assert.strictEqual(callsAfter, callsBefore + 1, 'should call search once');
  });

  it('recent() returns entries sorted by timestamp desc', async () => {
    // Add entries with explicit timestamps via add() — timestamps are ISO auto-set
    await store.add({ lesson: 'A', source: 'manual', tags: [], keywords: [] });
    await store.add({ lesson: 'B', source: 'manual', tags: [], keywords: [] });
    const results = await store.recent(5);
    assert.ok(results.length >= 2);
    // Should be sorted descending
    for (let i = 0; i < results.length - 1; i++) {
      const a = results[i]!.timestamp;
      const b = results[i + 1]!.timestamp;
      assert.ok(a >= b, `results[${i}].timestamp=${a} should be >= results[${i + 1}].timestamp=${b}`);
    }
  });

  it('count() returns row_count from collection stats', async () => {
    const n = await store.count();
    assert.strictEqual(typeof n, 'number');
    assert.ok(n >= 0);
  });
});

// ---------------------------------------------------------------------------
// 6. Codebase indexer — indexCodebase (uses temp dir, no network)
// ---------------------------------------------------------------------------

describe('indexCodebase', () => {
  it('walks a temp dir and calls indexCodeChunk for each file', async () => {
    const { mkdtemp, writeFile, mkdir, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');

    const dir = await mkdtemp(join(tmpdir(), 'gzal-test-'));
    try {
      // Create a small source tree
      await mkdir(join(dir, 'src'), { recursive: true });
      await writeFile(join(dir, 'src', 'foo.ts'), 'export const x = 1;\n'.repeat(10));
      await writeFile(join(dir, 'src', 'bar.py'), '# python file\nx = 2\n');
      // node_modules should be skipped
      await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
      await writeFile(join(dir, 'node_modules', 'pkg', 'index.ts'), 'export const z = 3;');

      // Build a store with mock client
      const testStore = new TestableZillizStore({
        uri: 'https://mock.zillizcloud.com',
        token: 'mock-token',
        dim: 64,
      });
      const mc = buildMockClient();
      testStore.injectClient(mc);

      const result = await indexCodebase(testStore, dir, {
        extensions: ['.ts', '.py'],
        chunkSize: 200,
      });

      assert.strictEqual(result.files, 2, 'should index 2 files (foo.ts + bar.py), skip node_modules');
      assert.ok(result.chunks >= 2, 'should produce at least 2 chunks');

      // Verify insert was called for each chunk
      const insertCalls = mc._calls.filter((c) => c.method === 'insert');
      assert.strictEqual(insertCalls.length, result.chunks, 'insert should be called once per chunk');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('skips files larger than 512KB', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');

    const dir = await mkdtemp(join(tmpdir(), 'gzal-test-big-'));
    try {
      // 600KB file — should be skipped
      const bigContent = 'x'.repeat(600 * 1024);
      await writeFile(join(dir, 'huge.ts'), bigContent);
      // 1KB file — should be indexed
      await writeFile(join(dir, 'small.ts'), 'export const a = 1;\n');

      const testStore = new TestableZillizStore({
        uri: 'https://mock.zillizcloud.com',
        token: 'mock-token',
        dim: 64,
      });
      testStore.injectClient(buildMockClient());

      const result = await indexCodebase(testStore, dir);
      assert.strictEqual(result.files, 1, 'only small.ts should be indexed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Live integration test (skipped unless ZILLIZ_URI + ZILLIZ_TOKEN present)
// ---------------------------------------------------------------------------

describe('ZillizMemoryStore (live — skipped without env)', () => {
  it('connect, add, semanticSearch, count, disconnect round-trip', async () => {
    const cfg = zillizConfigFromEnv();
    if (!cfg) {
      console.log('  SKIP: ZILLIZ_URI/ZILLIZ_TOKEN not set');
      return;
    }

    const store = new ZillizMemoryStore(cfg);
    await store.connect();

    const entry = await store.add({
      lesson: `gzal live test: ${Date.now()} — always verify before claiming done`,
      source: 'manual',
      tags: ['test', 'live'],
      keywords: ['verify', 'gzal', 'live'],
    });

    assert.ok(entry.id.length > 0, 'entry should have UUID');

    const count = await store.count();
    assert.ok(count >= 1, `count=${count} should be >= 1`);

    const results = await store.semanticSearch('verify before claiming done', 5);
    assert.ok(results.length >= 1, 'semantic search should return at least 1 result');

    await store.disconnect();
  });
});

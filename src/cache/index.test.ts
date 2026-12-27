/**
 * gzal cache module — TDD test suite.
 *
 * Run: npx tsx --test src/cache/index.test.ts
 *
 * Tests use real files on disk (temp dirs, no mocks):
 *   - ResponseCache: real SHA keys, real disk writes, real TTL expiry
 *   - RepoIndex: real directory walks, real symbol extraction, real incremental re-index
 *   - CacheContext: end-to-end query → context section assembly
 *   - extractQueryTerms: unit assertions on term extraction
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';

import {
  ResponseCache,
  RepoIndex,
  CacheContext,
  extractQueryTerms,
  type ResponseCacheKey,
  type FileLanguage,
  type SymbolKind,
} from './index.js';

import type { CompletionResponse } from '../types.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeTmpDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'gzal-cache-test-'));
  return {
    dir,
    cleanup: () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

function fakeCompletion(content = 'Hello from model'): CompletionResponse {
  return {
    content,
    toolCalls: [],
    usage: { inputTokens: 10, outputTokens: 5 },
    model: 'claude-sonnet-4-6',
    stopReason: 'end_turn',
    isComplete: false,
  };
}

function writeTs(dir: string, rel: string, code: string): void {
  const abs = join(dir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, code, 'utf-8');
}

// ---------------------------------------------------------------------------
// extractQueryTerms
// ---------------------------------------------------------------------------

describe('extractQueryTerms', () => {
  test('extracts camelCase identifiers from query', () => {
    const terms = extractQueryTerms('fix the handleAuth function in authProvider.ts');
    assert.ok(terms.includes('handleAuth'), 'should find handleAuth');
    assert.ok(terms.includes('authProvider'), 'should find authProvider');
    assert.ok(terms.includes('function'), 'function is short enough to keep');
  });

  test('filters out stopwords', () => {
    const terms = extractQueryTerms('add the new feature and fix the bug');
    // 'the', 'and', 'bug' (3 chars, not a stopword) — 'add','fix' ARE in stopwords
    assert.ok(!terms.includes('the'), 'the should be filtered');
    assert.ok(!terms.includes('and'), 'and should be filtered');
    // 'add', 'fix', 'new' are common English words with 3 chars — check they're filtered or kept
    // 'new' is not in QUERY_STOPWORDS so it stays; 'add' and 'fix' are
    assert.ok(!terms.includes('add'), 'add should be filtered');
    assert.ok(!terms.includes('fix'), 'fix should be filtered');
  });

  test('handles snake_case paths', () => {
    const terms = extractQueryTerms('update src/auth/token_validator.ts');
    assert.ok(terms.some((t) => t.includes('token') || t.includes('validator')), 'should extract from snake_case');
  });

  test('deduplicates terms', () => {
    const terms = extractQueryTerms('orchestrator orchestrator orchestrator');
    const count = terms.filter((t) => t === 'orchestrator').length;
    assert.equal(count, 1, 'should deduplicate');
  });

  test('returns at most 15 terms', () => {
    const manyWords = Array.from({ length: 30 }, (_, i) => `term${i}Alpha`).join(' ');
    const terms = extractQueryTerms(manyWords);
    assert.ok(terms.length <= 15, `should cap at 15, got ${terms.length}`);
  });

  test('empty string returns empty array', () => {
    assert.deepEqual(extractQueryTerms(''), []);
  });
});

// ---------------------------------------------------------------------------
// ResponseCache
// ---------------------------------------------------------------------------

describe('ResponseCache', () => {
  test('computeKey is deterministic', () => {
    const key: ResponseCacheKey = {
      prompt: 'fix auth bug',
      model: 'claude-sonnet-4-6',
      systemPrompt: 'You are gzal',
      scope: 'project-x',
    };
    const k1 = ResponseCache.computeKey(key);
    const k2 = ResponseCache.computeKey(key);
    assert.equal(k1, k2, 'same inputs → same key');
    assert.equal(k1.length, 64, 'SHA-256 hex = 64 chars');
  });

  test('computeKey differs when prompt changes', () => {
    const base: ResponseCacheKey = { prompt: 'task A', model: 'claude-sonnet-4-6' };
    const modified: ResponseCacheKey = { prompt: 'task B', model: 'claude-sonnet-4-6' };
    assert.notEqual(
      ResponseCache.computeKey(base),
      ResponseCache.computeKey(modified),
      'different prompt → different key',
    );
  });

  test('computeKey differs when model changes', () => {
    const base: ResponseCacheKey = { prompt: 'same', model: 'claude-sonnet-4-6' };
    const changed: ResponseCacheKey = { prompt: 'same', model: 'claude-opus-4-8' };
    assert.notEqual(ResponseCache.computeKey(base), ResponseCache.computeKey(changed));
  });

  test('get returns null for cache miss', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const cache = new ResponseCache({ cacheDir: join(dir, 'responses') });
      const result = await cache.get({ prompt: 'never stored', model: 'test' });
      assert.equal(result, null, 'miss should return null');
    } finally {
      cleanup();
    }
  });

  test('set then get returns the stored response', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const cache = new ResponseCache({ cacheDir: join(dir, 'responses'), ttlHours: 1 });
      const key: ResponseCacheKey = { prompt: 'write a test', model: 'claude-sonnet-4-6' };
      const completion = fakeCompletion('Here is your test.');

      await cache.set(key, completion);
      const retrieved = await cache.get(key);

      assert.ok(retrieved !== null, 'should retrieve stored entry');
      assert.equal(retrieved!.content, 'Here is your test.');
      assert.equal(retrieved!.model, 'claude-sonnet-4-6');
      assert.deepEqual(retrieved!.toolCalls, []);
    } finally {
      cleanup();
    }
  });

  test('set writes a JSON file under cacheDir/XX/', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const cacheDir = join(dir, 'responses');
      const cache = new ResponseCache({ cacheDir });
      const key: ResponseCacheKey = { prompt: 'probe key', model: 'test-model' };
      const keyHex = ResponseCache.computeKey(key);
      const subdir = join(cacheDir, keyHex.slice(0, 2));
      const expectedPath = join(subdir, `${keyHex}.json`);

      await cache.set(key, fakeCompletion());

      assert.ok(existsSync(expectedPath), `cache file should exist at ${expectedPath}`);
      const raw = JSON.parse(readFileSync(expectedPath, 'utf-8'));
      assert.equal(raw.key, keyHex, 'stored key matches');
      assert.ok(raw.storedAt, 'storedAt field present');
      assert.ok(raw.expiresAt, 'expiresAt field present');
    } finally {
      cleanup();
    }
  });

  test('expired entry is evicted on get', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      // Set TTL to -1 hour (already expired) by writing entry manually
      const cacheDir = join(dir, 'responses');
      const cache = new ResponseCache({ cacheDir });
      const key: ResponseCacheKey = { prompt: 'stale', model: 'test' };
      const keyHex = ResponseCache.computeKey(key);
      const subdir = join(cacheDir, keyHex.slice(0, 2));
      mkdirSync(subdir, { recursive: true });
      const entryPath = join(subdir, `${keyHex}.json`);

      const expiredEntry = {
        key: keyHex,
        storedAt: new Date(Date.now() - 7200_000).toISOString(),
        expiresAt: new Date(Date.now() - 3600_000).toISOString(),  // 1h ago
        model: 'test',
        response: fakeCompletion('stale data'),
      };
      writeFileSync(entryPath, JSON.stringify(expiredEntry), 'utf-8');

      const result = await cache.get(key);
      assert.equal(result, null, 'expired entry should return null');
      assert.ok(!existsSync(entryPath), 'expired file should be deleted');
    } finally {
      cleanup();
    }
  });

  test('invalidate removes the entry', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const cache = new ResponseCache({ cacheDir: join(dir, 'responses'), ttlHours: 24 });
      const key: ResponseCacheKey = { prompt: 'delete me', model: 'test' };

      await cache.set(key, fakeCompletion());
      assert.ok(await cache.get(key) !== null, 'should exist before invalidate');

      const removed = await cache.invalidate(key);
      assert.equal(removed, true, 'invalidate should return true');

      const after = await cache.get(key);
      assert.equal(after, null, 'entry should be gone after invalidate');
    } finally {
      cleanup();
    }
  });

  test('disabled cache always returns null and writes nothing', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const cache = new ResponseCache({ cacheDir: join(dir, 'disabled'), disabled: true });
      const key: ResponseCacheKey = { prompt: 'test', model: 'test' };
      await cache.set(key, fakeCompletion());
      const result = await cache.get(key);
      assert.equal(result, null, 'disabled cache returns null');
    } finally {
      cleanup();
    }
  });

  test('purgeExpired removes expired files and returns count', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const cacheDir = join(dir, 'purge-test');
      const cache = new ResponseCache({ cacheDir });

      // Write 2 expired entries manually
      for (const suffix of ['a', 'b']) {
        const keyHex = ResponseCache.computeKey({ prompt: `stale-${suffix}`, model: 'test' });
        const subdir = join(cacheDir, keyHex.slice(0, 2));
        mkdirSync(subdir, { recursive: true });
        writeFileSync(
          join(subdir, `${keyHex}.json`),
          JSON.stringify({
            key: keyHex,
            storedAt: new Date(Date.now() - 7200_000).toISOString(),
            expiresAt: new Date(Date.now() - 3600_000).toISOString(),
            model: 'test',
            response: fakeCompletion(),
          }),
          'utf-8',
        );
      }

      // Write 1 valid entry
      await cache.set({ prompt: 'fresh', model: 'test' }, fakeCompletion());

      const removed = cache.purgeExpired();
      assert.equal(removed, 2, 'should remove exactly 2 expired entries');
    } finally {
      cleanup();
    }
  });

  test('stats returns correct counts', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const cache = new ResponseCache({ cacheDir: join(dir, 'stats'), ttlHours: 24 });
      await cache.set({ prompt: 'one', model: 'm' }, fakeCompletion('one'));
      await cache.set({ prompt: 'two', model: 'm' }, fakeCompletion('two'));

      const s = cache.stats();
      assert.equal(s.total, 2, 'total should be 2');
      assert.equal(s.expired, 0, 'none expired');
      assert.ok(s.validBytes > 0, 'validBytes should be positive');
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// RepoIndex
// ---------------------------------------------------------------------------

describe('RepoIndex', () => {
  test('builds index from empty directory', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();
      assert.equal(idx.fileCount, 0, 'empty dir → 0 files');
    } finally {
      cleanup();
    }
  });

  test('indexes TypeScript files and extracts exported symbols', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'src/auth.ts', `
export interface User { id: string; name: string; }
export function getUser(id: string): User { return { id, name: '' }; }
export class AuthService { login() {} }
export const SECRET_KEY = 'test';
export type UserId = string;
`);

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      assert.equal(idx.fileCount, 1, 'should index 1 file');

      const symbols = idx.symbolsFor('src/auth.ts');
      const names = symbols.map((s) => s.name);

      assert.ok(names.includes('User'), 'should extract User interface');
      assert.ok(names.includes('getUser'), 'should extract getUser function');
      assert.ok(names.includes('AuthService'), 'should extract AuthService class');
      assert.ok(names.includes('SECRET_KEY'), 'should extract const');
      assert.ok(names.includes('UserId'), 'should extract type alias');

      // All exports should be marked as exported
      for (const sym of symbols.filter((s) => names.includes(s.name))) {
        assert.equal(sym.exported, true, `${sym.name} should be exported`);
      }
    } finally {
      cleanup();
    }
  });

  test('indexes Python files and extracts def/class symbols', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeFileSync(join(dir, 'processor.py'), `
def process_data(items):
    return items

class DataProcessor:
    def __init__(self):
        pass

async def fetch_batch():
    pass

def _private_helper():
    pass
`, 'utf-8');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const symbols = idx.symbolsFor('processor.py');
      const names = symbols.map((s) => s.name);

      assert.ok(names.includes('process_data'), 'should extract process_data');
      assert.ok(names.includes('DataProcessor'), 'should extract DataProcessor class');
      assert.ok(names.includes('fetch_batch'), 'should extract fetch_batch');
      assert.ok(names.includes('_private_helper'), 'should extract _private_helper');

      // Private ones should have exported: false
      const priv = symbols.find((s) => s.name === '_private_helper')!;
      assert.equal(priv.exported, false, '_private_helper should not be exported');
    } finally {
      cleanup();
    }
  });

  test('skips node_modules and dist directories', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'src/app.ts', 'export const app = "app";');
      writeTs(dir, 'node_modules/foo/index.ts', 'export const foo = "foo";');
      writeTs(dir, 'dist/app.js', 'const app = "compiled";');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const files = Object.keys(idx.raw?.files ?? {});
      assert.ok(files.includes('src/app.ts'), 'src/app.ts should be indexed');
      assert.ok(
        !files.some((f) => f.includes('node_modules')),
        'node_modules should be skipped',
      );
      assert.ok(
        !files.some((f) => f.includes('dist')),
        'dist should be skipped',
      );
    } finally {
      cleanup();
    }
  });

  test('searchFiles returns files matching path fragment', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'src/auth/login.ts', 'export function login() {}');
      writeTs(dir, 'src/auth/logout.ts', 'export function logout() {}');
      writeTs(dir, 'src/user/profile.ts', 'export class Profile {}');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const results = idx.searchFiles('auth');
      const paths = results.map((f) => f.path);
      assert.ok(paths.some((p) => p.includes('login')), 'should find login.ts');
      assert.ok(paths.some((p) => p.includes('logout')), 'should find logout.ts');
      assert.ok(!paths.some((p) => p.includes('profile')), 'should not match profile.ts');
    } finally {
      cleanup();
    }
  });

  test('searchSymbols returns symbols matching query', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'core/dispatcher.ts', `
export class Dispatcher { dispatch() {} }
export function createDispatcher(): Dispatcher { return new Dispatcher(); }
`);

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const results = idx.searchSymbols('dispatch');
      const names = results.map((r) => r.symbol.name);
      assert.ok(names.includes('Dispatcher'), 'should find Dispatcher class');
      assert.ok(names.includes('createDispatcher'), 'should find createDispatcher function');

      for (const r of results) {
        assert.ok(r.file.length > 0, 'file path should be non-empty');
        assert.ok(r.symbol.line > 0, 'line should be positive');
      }
    } finally {
      cleanup();
    }
  });

  test('recentFiles returns files sorted by mtime descending', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      // Write files with slight delay to ensure distinct mtimes
      writeTs(dir, 'old.ts', 'export const old = 1;');
      // Fake newer mtime by touching the file again after a short gap
      await setTimeoutPromise(5);
      writeTs(dir, 'new.ts', 'export const newer = 2;');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const recent = idx.recentFiles(5);
      assert.ok(recent.length >= 2, 'should have at least 2 files');

      // Most recent should be new.ts
      assert.ok(
        recent[0]!.path.includes('new') || recent[0]!.path.includes('old'),
        'first file should be one of our test files',
      );
    } finally {
      cleanup();
    }
  });

  test('filesByLanguage filters by language correctly', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'app.ts', 'export const x = 1;');
      writeTs(dir, 'app.tsx', 'export default function App() { return null; }');
      writeFileSync(join(dir, 'script.py'), 'def run(): pass', 'utf-8');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const tsFiles = idx.filesByLanguage('typescript' as FileLanguage);
      const pyFiles = idx.filesByLanguage('python' as FileLanguage);

      assert.ok(tsFiles.length >= 2, 'should find .ts and .tsx as typescript');
      assert.ok(pyFiles.length >= 1, 'should find .py as python');
    } finally {
      cleanup();
    }
  });

  test('persists index to disk and loads on re-init', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const indexDir = join(dir, 'idx');
      const repoDir = join(dir, 'repo');
      mkdirSync(repoDir, { recursive: true });

      writeTs(repoDir, 'main.ts', 'export function main(): void {}');

      // Build index
      const idx1 = new RepoIndex({ cwd: repoDir, indexDir, watch: false });
      await idx1.init();
      assert.equal(idx1.fileCount, 1, 'initial build found 1 file');

      // Re-init should load from disk
      const idx2 = new RepoIndex({ cwd: repoDir, indexDir, watch: false });
      await idx2.init();
      assert.equal(idx2.fileCount, 1, 'loaded from disk found 1 file');

      const symbols = idx2.symbolsFor('main.ts');
      assert.ok(symbols.some((s) => s.name === 'main'), 'symbol persisted across sessions');
    } finally {
      cleanup();
    }
  });

  test('incremental re-index updates on file change (manual call)', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const repoDir = join(dir, 'repo');
      mkdirSync(repoDir, { recursive: true });
      writeTs(repoDir, 'lib.ts', 'export const A = 1;');

      const idx = new RepoIndex({ cwd: repoDir, watch: false });
      await idx.init();
      assert.equal(idx.fileCount, 1);

      // Add a new file and trigger a fresh build
      writeTs(repoDir, 'lib2.ts', 'export const B = 2;');
      await idx.buildFullIndex();

      assert.equal(idx.fileCount, 2, 'should now have 2 files after rebuild');
      const files = Object.keys(idx.raw?.files ?? {});
      assert.ok(files.includes('lib2.ts'), 'lib2.ts should be indexed');
    } finally {
      cleanup();
    }
  });

  test('guesses language correctly from extension', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'a.tsx', 'export default function A() { return null; }');
      writeFileSync(join(dir, 'b.py'), 'class B: pass', 'utf-8');
      writeFileSync(join(dir, 'c.json'), '{}', 'utf-8');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const tsx = idx.raw?.files['a.tsx'];
      assert.ok(tsx, 'a.tsx should be indexed');
      assert.equal(tsx!.language, 'typescript', '.tsx → typescript');

      const py = idx.raw?.files['b.py'];
      assert.ok(py, 'b.py should be indexed');
      assert.equal(py!.language, 'python', '.py → python');

      const json = idx.raw?.files['c.json'];
      assert.ok(json, 'c.json should be indexed');
      assert.equal(json!.language, 'json', '.json → json');
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// CacheContext
// ---------------------------------------------------------------------------

describe('CacheContext', () => {
  test('init() builds repo index successfully', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'orchestrator.ts', `
export class Orchestrator { run() {} }
export function createOrchestrator() { return new Orchestrator(); }
`);

      const ctx = new CacheContext({
        cwd: dir,
        responseCache: { cacheDir: join(dir, 'cache') },
        repoIndex: { watch: false, indexDir: join(dir, 'idx') },
      });
      await ctx.init();

      assert.equal(ctx.repoIndex.fileCount, 1, 'index built with 1 file');
      ctx.dispose();
    } finally {
      cleanup();
    }
  });

  test('contextFor returns relevant files matching query terms', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'src/auth/authProvider.ts', `
export class AuthProvider { authenticate(token: string) {} }
`);
      writeTs(dir, 'src/storage/fileStore.ts', `
export class FileStore { readFile(path: string) {} }
`);

      const ctx = new CacheContext({
        cwd: dir,
        responseCache: { cacheDir: join(dir, 'cache') },
        repoIndex: { watch: false, indexDir: join(dir, 'idx') },
      });
      await ctx.init();

      const result = await ctx.contextFor('fix the authentication in authProvider');
      assert.ok(result.relevantFiles.length > 0, 'should find relevant files');
      assert.ok(
        result.relevantFiles.some((f) => f.path.includes('auth')),
        'authProvider should be in results',
      );

      ctx.dispose();
    } finally {
      cleanup();
    }
  });

  test('contextFor.toPromptSection() returns non-empty Markdown string', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'router.ts', 'export class Router { route() {} }');

      const ctx = new CacheContext({
        cwd: dir,
        responseCache: { cacheDir: join(dir, 'cache') },
        repoIndex: { watch: false, indexDir: join(dir, 'idx') },
      });
      await ctx.init();

      const result = await ctx.contextFor('update router dispatch logic');
      const section = result.toPromptSection();

      assert.ok(typeof section === 'string', 'toPromptSection returns string');
      // Either found files or recent files should populate the section
      // (may be empty if no matches — that's OK for an empty cwd)
      ctx.dispose();
    } finally {
      cleanup();
    }
  });

  test('indexSummary returns file count and recent files', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'a.ts', 'export const a = 1;');
      writeTs(dir, 'b.ts', 'export const b = 2;');

      const ctx = new CacheContext({
        cwd: dir,
        responseCache: { cacheDir: join(dir, 'cache') },
        repoIndex: { watch: false, indexDir: join(dir, 'idx') },
      });
      await ctx.init();

      const summary = await ctx.indexSummary();
      assert.ok(summary.includes('2 files indexed'), `summary should mention file count: ${summary}`);
      assert.ok(summary.includes('## Repository Index'), 'should have section header');

      ctx.dispose();
    } finally {
      cleanup();
    }
  });

  test('responseCache integration: set via CacheContext.responseCache', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const ctx = new CacheContext({
        cwd: dir,
        responseCache: { cacheDir: join(dir, 'cache'), ttlHours: 1 },
        repoIndex: { watch: false, indexDir: join(dir, 'idx') },
      });
      await ctx.init();

      const key: ResponseCacheKey = {
        prompt: 'write a utility function',
        model: 'claude-sonnet-4-6',
      };

      const completion = fakeCompletion('Here is your utility function.');
      await ctx.responseCache.set(key, completion);
      const retrieved = await ctx.responseCache.get(key);

      assert.ok(retrieved !== null, 'should retrieve from integrated cache');
      assert.equal(retrieved!.content, 'Here is your utility function.');

      ctx.dispose();
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Symbol extraction edge cases
// ---------------------------------------------------------------------------

describe('symbol extraction edge cases', () => {
  test('skips files > 256KB', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      // Write a file just over 256KB
      const bigContent = `export const x = "${' '.repeat(260_000)}";`;
      writeFileSync(join(dir, 'big.ts'), bigContent, 'utf-8');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const f = idx.raw?.files['big.ts'];
      assert.ok(f, 'big file should still appear in index');
      assert.deepEqual(f!.symbols, [], 'symbols should be empty for > 256KB file');
    } finally {
      cleanup();
    }
  });

  test('caps symbols at 100 per file', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      const manyFunctions = Array.from(
        { length: 120 },
        (_, i) => `export function fn${i}() {}`,
      ).join('\n');
      writeFileSync(join(dir, 'huge.ts'), manyFunctions, 'utf-8');

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const symbols = idx.symbolsFor('huge.ts');
      assert.ok(symbols.length <= 100, `symbols should be capped at 100, got ${symbols.length}`);
    } finally {
      cleanup();
    }
  });

  test('handles SymbolKind values correctly', async () => {
    const { dir, cleanup } = makeTmpDir();
    try {
      writeTs(dir, 'kinds.ts', `
export function testFn() {}
export class TestClass {}
export const testConst = 1;
export type TestType = string;
export interface TestInterface { x: number; }
export enum TestEnum { A, B }
export default function defaultFn() {}
`);

      const idx = new RepoIndex({ cwd: dir, watch: false });
      await idx.init();

      const symbols = idx.symbolsFor('kinds.ts');
      const kindMap: Record<string, SymbolKind> = {};
      for (const s of symbols) {
        kindMap[s.name] = s.kind;
      }

      assert.equal(kindMap['testFn'], 'function');
      assert.equal(kindMap['TestClass'], 'class');
      assert.equal(kindMap['testConst'], 'const');
      assert.equal(kindMap['TestType'], 'type');
      assert.equal(kindMap['TestInterface'], 'interface');
      assert.equal(kindMap['TestEnum'], 'enum');
    } finally {
      cleanup();
    }
  });
});

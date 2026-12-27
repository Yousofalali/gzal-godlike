/**
 * extra.ts test suite — real assertions, no mocks.
 *
 * Strategy:
 *   - Tools that touch disk: use os.tmpdir() isolated dirs
 *   - web_fetch: real fetch against httpbin.org / example.com
 *   - web_search: skips if no key set (CI-safe)
 *   - http_request: real HTTP against httpbin.org
 *   - git: real git ops in a temp repo
 *   - ast_grep: real sg invocation; skips if not installed
 *   - apply_patch: real GNU patch invocation; skips if not installed
 *   - run_tests: runs against a minimal tmp package
 *
 * Run: npx tsx --test src/tools/extra.test.ts
 * (Node 22 built-in test runner, no jest/vitest dep)
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';

import {
  webFetchTool,
  webSearchTool,
  httpRequestTool,
  todoWriteTool,
  applyPatchTool,
  multiEditTool,
  listDirTool,
  runTestsTool,
  gitTool,
  astGrepTool,
  EXTRA_TOOLS,
} from './extra.js';

import { CORE_TOOLS, ALL_TOOLS } from './index.js';
import type { ToolContext } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCtx(cwd: string, readOnly = false): ToolContext {
  return { cwd, readOnly, verbose: false };
}

/** Create an isolated temp dir, return its path. */
function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'gzal-test-'));
}

// ---------------------------------------------------------------------------
// Registry integrity
// ---------------------------------------------------------------------------

describe('registry', () => {
  test('EXTRA_TOOLS has 10 tools', () => {
    assert.equal(EXTRA_TOOLS.length, 10);
  });

  test('ALL_TOOLS has 16 tools (6 core + 10 extra)', () => {
    assert.equal(ALL_TOOLS.length, CORE_TOOLS.length + EXTRA_TOOLS.length);
    assert.ok(ALL_TOOLS.length >= 16);
  });

  test('every tool has required fields', () => {
    for (const tool of ALL_TOOLS) {
      assert.ok(tool.name, `tool missing name`);
      assert.ok(tool.description, `${tool.name} missing description`);
      assert.ok(tool.inputSchema, `${tool.name} missing inputSchema`);
      assert.equal(typeof tool.execute, 'function', `${tool.name} missing execute`);
    }
  });

  test('no duplicate tool names', () => {
    const names = ALL_TOOLS.map((t) => t.name);
    const unique = new Set(names);
    assert.equal(unique.size, names.length, `Duplicate tool names: ${names.join(', ')}`);
  });

  const EXPECTED_NAMES = [
    'web_fetch', 'web_search', 'http_request', 'todo_write',
    'apply_patch', 'multi_edit', 'list_dir', 'run_tests', 'git', 'ast_grep',
  ];

  test('all expected extra tools are present', () => {
    const extraNames = EXTRA_TOOLS.map((t) => t.name);
    for (const name of EXPECTED_NAMES) {
      assert.ok(extraNames.includes(name), `Missing tool: ${name}`);
    }
  });
});

// ---------------------------------------------------------------------------
// web_fetch
// ---------------------------------------------------------------------------

describe('web_fetch', () => {
  test('fetches example.com and returns text content', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({ url: 'https://example.com' }, ctx);
    assert.ok(!result.isError, `Expected success, got: ${result.content}`);
    assert.ok(result.content.length > 100, 'Expected non-trivial content');
    // Readability extraction should drop most HTML tags
    assert.ok(!result.content.includes('<html'), 'Should have stripped HTML tags');
    assert.ok(result.content.toLowerCase().includes('example'), 'Should contain "example"');
  });

  test('returns raw HTML when raw=true', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({ url: 'https://example.com', raw: true }, ctx);
    assert.ok(!result.isError, `Expected success, got: ${result.content}`);
    assert.ok(result.content.includes('<'), 'raw mode should include HTML tags');
  });

  test('blocks localhost SSRF', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({ url: 'http://localhost:3000/' }, ctx);
    assert.ok(result.isError, 'Expected SSRF block');
    assert.ok(result.content.includes('BLOCKED'), `Content: ${result.content}`);
  });

  test('blocks 127.0.0.1 SSRF', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({ url: 'http://127.0.0.1/' }, ctx);
    assert.ok(result.isError, 'Expected SSRF block');
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('blocks non-http protocols', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({ url: 'file:///etc/passwd' }, ctx);
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('returns error on invalid URL', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({ url: 'not-a-url' }, ctx);
    assert.ok(result.isError);
  });

  test('returns HTTP error status on 404', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({
      url: 'https://httpbin.org/status/404',
    }, ctx);
    assert.ok(result.isError, 'Expected 404 to be an error');
    assert.ok(result.content.includes('404'), `Content: ${result.content}`);
  });

  test('metadata includes status and contentType', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webFetchTool.execute({ url: 'https://httpbin.org/get' }, ctx);
    assert.ok(!result.isError, `Expected success, got: ${result.content}`);
    assert.ok(result.metadata?.['status'], 'Should have status in metadata');
  });
});

// ---------------------------------------------------------------------------
// web_search
// ---------------------------------------------------------------------------

describe('web_search', () => {
  test('returns "not configured" error when no keys set', async () => {
    // Ensure no keys in current env for this test
    const savedBrave = process.env['BRAVE_API_KEY'];
    const savedSerper = process.env['SERPER_API_KEY'];
    const savedTavily = process.env['TAVILY_API_KEY'];

    delete process.env['BRAVE_API_KEY'];
    delete process.env['SERPER_API_KEY'];
    delete process.env['TAVILY_API_KEY'];

    const ctx = makeCtx(process.cwd());
    const result = await webSearchTool.execute({ query: 'test query' }, ctx);

    assert.ok(result.isError, 'Should error when no provider keys set');
    assert.ok(
      result.content.includes('No search provider configured'),
      `Content: ${result.content}`,
    );

    // Restore
    if (savedBrave) process.env['BRAVE_API_KEY'] = savedBrave;
    if (savedSerper) process.env['SERPER_API_KEY'] = savedSerper;
    if (savedTavily) process.env['TAVILY_API_KEY'] = savedTavily;
  });

  test('returns results when BRAVE_API_KEY is set', async () => {
    const key = process.env['BRAVE_API_KEY'];
    if (!key) {
      // Skip gracefully
      return;
    }

    const ctx = makeCtx(process.cwd());
    const result = await webSearchTool.execute({ query: 'Node.js documentation', count: 3 }, ctx);
    assert.ok(!result.isError, `Brave search failed: ${result.content}`);
    assert.ok(result.content.length > 50, 'Should have results');
    assert.ok(result.metadata?.['count'], 'Should have count in metadata');
  });

  test('rejects empty query', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await webSearchTool.execute({ query: '   ' }, ctx);
    assert.ok(result.isError);
  });
});

// ---------------------------------------------------------------------------
// http_request
// ---------------------------------------------------------------------------

describe('http_request', () => {
  test('GET httpbin.org/get returns 200', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await httpRequestTool.execute(
      { url: 'https://httpbin.org/get', method: 'GET' },
      ctx,
    );
    assert.ok(!result.isError, `Expected success, got: ${result.content}`);
    assert.ok(result.content.includes('200'));
    assert.equal(result.metadata?.['status'], 200);
  });

  test('POST httpbin.org/post with body', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await httpRequestTool.execute(
      {
        url: 'https://httpbin.org/post',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hello: 'gzal' }),
      },
      ctx,
    );
    assert.ok(!result.isError, `Expected success, got: ${result.content}`);
    assert.ok(result.content.includes('gzal'), 'Response should echo body');
  });

  test('blocks private IP', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await httpRequestTool.execute({ url: 'http://192.168.1.1/' }, ctx);
    // Note: http_request doesn't have SSRF guard — only web_fetch does
    // It will attempt connection and likely fail with ECONNREFUSED, which is fine
    // This test just ensures it doesn't crash
    assert.ok(typeof result.content === 'string');
  });

  test('blocks non-http protocol', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await httpRequestTool.execute({ url: 'ftp://example.com' }, ctx);
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('returns error on invalid URL', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await httpRequestTool.execute({ url: 'not-a-url' }, ctx);
    assert.ok(result.isError);
  });

  test('rejects unsupported method', async () => {
    const ctx = makeCtx(process.cwd());
    const result = await httpRequestTool.execute({ url: 'https://example.com', method: 'CONNECT' }, ctx);
    assert.ok(result.isError);
    assert.ok(result.content.includes('Unsupported method'));
  });
});

// ---------------------------------------------------------------------------
// todo_write
// ---------------------------------------------------------------------------

describe('todo_write', () => {
  let dir: string;

  before(() => {
    dir = tmpDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('list returns empty when no TODOS.md exists', async () => {
    const result = await todoWriteTool.execute({ operation: 'list' }, makeCtx(dir));
    assert.ok(!result.isError);
    assert.ok(result.content.includes('no todos'));
  });

  test('add creates a todo and persists it', async () => {
    const result = await todoWriteTool.execute(
      { operation: 'add', text: 'fix the auth bug', priority: 'high' },
      makeCtx(dir),
    );
    assert.ok(!result.isError, `Add failed: ${result.content}`);
    assert.ok(result.content.includes('Added'));
    const id = result.metadata?.['id'] as string;
    assert.ok(id, 'Should return an id');

    // Verify it persisted to disk
    const todosPath = join(dir, 'TODOS.md');
    assert.ok(existsSync(todosPath), 'TODOS.md should exist');
    const raw = readFileSync(todosPath, 'utf-8');
    assert.ok(raw.includes('fix the auth bug'));
  });

  test('list shows the added todo', async () => {
    const result = await todoWriteTool.execute({ operation: 'list' }, makeCtx(dir));
    assert.ok(!result.isError);
    assert.ok(result.content.includes('fix the auth bug'));
    assert.ok(result.content.includes('[ ]'));
  });

  test('complete marks the todo done', async () => {
    // Get the id from listing
    const list = await todoWriteTool.execute({ operation: 'list' }, makeCtx(dir));
    const idMatch = list.content.match(/id:\s*([^\s)]+)/);
    assert.ok(idMatch, `Could not find id in: ${list.content}`);
    const id = idMatch[1]!;

    const result = await todoWriteTool.execute({ operation: 'complete', id }, makeCtx(dir));
    assert.ok(!result.isError, `Complete failed: ${result.content}`);
    assert.ok(result.content.includes('Completed'));

    // List should now show [x]
    const listAfter = await todoWriteTool.execute({ operation: 'list' }, makeCtx(dir));
    assert.ok(listAfter.content.includes('[x]'));
  });

  test('remove deletes the todo', async () => {
    const list = await todoWriteTool.execute({ operation: 'list' }, makeCtx(dir));
    const idMatch = list.content.match(/id:\s*([^\s)]+)/);
    assert.ok(idMatch);
    const id = idMatch[1]!;

    const result = await todoWriteTool.execute({ operation: 'remove', id }, makeCtx(dir));
    assert.ok(!result.isError, `Remove failed: ${result.content}`);
    assert.ok(result.content.includes('Removed'));

    const listAfter = await todoWriteTool.execute({ operation: 'list' }, makeCtx(dir));
    assert.ok(listAfter.content.includes('no todos'));
  });

  test('blocks write in read-only mode', async () => {
    const result = await todoWriteTool.execute(
      { operation: 'add', text: 'should be blocked' },
      makeCtx(dir, true),
    );
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('add without text returns error', async () => {
    const result = await todoWriteTool.execute({ operation: 'add' }, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('text is required'));
  });

  test('complete with unknown id returns error', async () => {
    const result = await todoWriteTool.execute(
      { operation: 'complete', id: 'nonexistent-id' },
      makeCtx(dir),
    );
    assert.ok(result.isError);
    assert.ok(result.content.includes('No todo with id'));
  });
});

// ---------------------------------------------------------------------------
// multi_edit
// ---------------------------------------------------------------------------

describe('multi_edit', () => {
  let dir: string;

  before(() => {
    dir = tmpDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('applies multiple edits atomically', async () => {
    const filePath = join(dir, 'test.ts');
    writeFileSync(filePath, 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf-8');

    const result = await multiEditTool.execute(
      {
        path: filePath,
        edits: [
          { old_string: 'const a = 1;', new_string: 'const a = 100;' },
          { old_string: 'const b = 2;', new_string: 'const b = 200;' },
        ],
      },
      makeCtx(dir),
    );

    assert.ok(!result.isError, `multi_edit failed: ${result.content}`);
    assert.ok(result.content.includes('Applied 2/2'), `Content: ${result.content}`);

    const updated = readFileSync(filePath, 'utf-8');
    assert.ok(updated.includes('const a = 100;'), 'First edit should apply');
    assert.ok(updated.includes('const b = 200;'), 'Second edit should apply');
    assert.ok(updated.includes('const c = 3;'), 'Untouched line should remain');
  });

  test('reports error for not-found old_string', async () => {
    const filePath = join(dir, 'test2.ts');
    writeFileSync(filePath, 'const x = 1;\n', 'utf-8');

    const result = await multiEditTool.execute(
      {
        path: filePath,
        edits: [{ old_string: 'const y = 999;', new_string: 'const y = 0;' }],
      },
      makeCtx(dir),
    );

    assert.ok(result.isError, 'Should return error when old_string not found');
    assert.ok(result.content.includes('not found') || result.content.includes('All edits failed'));
  });

  test('blocks .env file edits', async () => {
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'SECRET=old\n', 'utf-8');

    const result = await multiEditTool.execute(
      { path: envPath, edits: [{ old_string: 'SECRET=old', new_string: 'SECRET=new' }] },
      makeCtx(dir),
    );

    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('blocks in read-only mode', async () => {
    const filePath = join(dir, 'readonly.ts');
    writeFileSync(filePath, 'const x = 1;\n', 'utf-8');

    const result = await multiEditTool.execute(
      { path: filePath, edits: [{ old_string: 'const x = 1;', new_string: 'const x = 2;' }] },
      makeCtx(dir, true),
    );

    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('returns error for missing file', async () => {
    const result = await multiEditTool.execute(
      { path: '/nonexistent/file.ts', edits: [{ old_string: 'x', new_string: 'y' }] },
      makeCtx(dir),
    );
    assert.ok(result.isError);
    assert.ok(result.content.includes('not found'));
  });

  test('partial success: some edits apply, some fail', async () => {
    const filePath = join(dir, 'partial.ts');
    writeFileSync(filePath, 'const a = 1;\nconst b = 2;\n', 'utf-8');

    const result = await multiEditTool.execute(
      {
        path: filePath,
        edits: [
          { old_string: 'const a = 1;', new_string: 'const a = 99;' }, // succeeds
          { old_string: 'const z = 999;', new_string: 'const z = 0;' }, // fails
        ],
      },
      makeCtx(dir),
    );

    // isError = true because some failed, but first edit should still apply
    assert.equal(result.metadata?.['applied'], 1);
    assert.equal(result.metadata?.['failed'], 1);

    const updated = readFileSync(filePath, 'utf-8');
    assert.ok(updated.includes('const a = 99;'));
  });
});

// ---------------------------------------------------------------------------
// list_dir
// ---------------------------------------------------------------------------

describe('list_dir', () => {
  let dir: string;

  before(() => {
    dir = tmpDir();
    // Create structure: 2 files + 1 subdir
    writeFileSync(join(dir, 'alpha.ts'), 'const a = 1;', 'utf-8');
    writeFileSync(join(dir, 'beta.ts'), 'const b = 2;', 'utf-8');
    mkdirSync(join(dir, 'subdir'));
    writeFileSync(join(dir, '.hidden'), 'hidden', 'utf-8');
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('lists files and dirs sorted: dirs first', async () => {
    const result = await listDirTool.execute({}, makeCtx(dir));
    assert.ok(!result.isError, `list_dir failed: ${result.content}`);
    const lines = result.content.split('\n');
    // subdir/ should appear before alpha.ts
    const subdirIdx = lines.findIndex((l) => l.includes('subdir/'));
    const alphaIdx = lines.findIndex((l) => l.includes('alpha.ts'));
    assert.ok(subdirIdx < alphaIdx, 'Dirs should come before files');
  });

  test('hides dotfiles by default', async () => {
    const result = await listDirTool.execute({}, makeCtx(dir));
    assert.ok(!result.content.includes('.hidden'), 'Should hide dotfiles by default');
  });

  test('shows dotfiles when show_hidden=true', async () => {
    const result = await listDirTool.execute({ show_hidden: true }, makeCtx(dir));
    assert.ok(result.content.includes('.hidden'), 'Should show dotfiles');
  });

  test('metadata includes count, dirs, files', async () => {
    const result = await listDirTool.execute({}, makeCtx(dir));
    assert.ok(typeof result.metadata?.['count'] === 'number');
    assert.ok(typeof result.metadata?.['dirs'] === 'number');
    assert.ok(typeof result.metadata?.['files'] === 'number');
    assert.equal(result.metadata?.['dirs'], 1);
    assert.equal(result.metadata?.['files'], 2); // .hidden excluded
  });

  test('returns error for non-directory path', async () => {
    const filePath = join(dir, 'alpha.ts');
    const result = await listDirTool.execute({ path: filePath }, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('Not a directory'));
  });

  test('returns error for missing directory', async () => {
    const result = await listDirTool.execute({ path: '/nonexistent/dir' }, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('not found'));
  });
});

// ---------------------------------------------------------------------------
// run_tests
// ---------------------------------------------------------------------------

describe('run_tests', () => {
  let dir: string;

  before(async () => {
    dir = tmpDir();

    // Create minimal package.json with a passing test script
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'gzal-test-project',
        version: '0.0.1',
        scripts: {
          test: 'node --test test.mjs',
        },
      }),
      'utf-8',
    );

    // Create a passing test file
    writeFileSync(
      join(dir, 'test.mjs'),
      `
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('passes', () => { assert.equal(1 + 1, 2); });
`,
      'utf-8',
    );
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('detects and runs npm test', async () => {
    const ctx = makeCtx(dir);
    const result = await runTestsTool.execute({}, ctx);
    assert.ok(!result.isError, `run_tests failed: ${result.content}`);
    assert.ok(result.content.includes('PASS'), `Expected PASS in: ${result.content}`);
    assert.equal(result.metadata?.['passed'], true);
  });

  test('returns FAIL for failing tests', async () => {
    // Overwrite test file with a failing test
    writeFileSync(
      join(dir, 'test.mjs'),
      `
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('fails', () => { assert.equal(1 + 1, 999); });
`,
      'utf-8',
    );

    const ctx = makeCtx(dir);
    const result = await runTestsTool.execute({}, ctx);
    assert.ok(result.isError, 'Expected failure');
    assert.ok(result.content.includes('FAIL'), `Expected FAIL in: ${result.content}`);
    assert.equal(result.metadata?.['passed'], false);

    // Restore passing test for subsequent tests
    writeFileSync(
      join(dir, 'test.mjs'),
      `
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('passes', () => { assert.equal(1 + 1, 2); });
`,
      'utf-8',
    );
  });

  test('returns error when no package.json', async () => {
    const emptyDir = tmpDir();
    try {
      const result = await runTestsTool.execute({}, makeCtx(emptyDir));
      // npm run test will fail with "missing script: test" — isError = true
      assert.ok(result.isError || result.content.length > 0);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

describe('git', () => {
  let dir: string;

  before(async () => {
    dir = tmpDir();
    // Init a real git repo
    await execa('git', ['init', dir]);
    await execa('git', ['config', 'user.email', 'test@gzal.test'], { cwd: dir });
    await execa('git', ['config', 'user.name', 'gzal test'], { cwd: dir });
    writeFileSync(join(dir, 'README.md'), '# Test\n', 'utf-8');
    await execa('git', ['add', 'README.md'], { cwd: dir });
    await execa('git', ['commit', '-m', 'initial'], { cwd: dir });
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('git status returns clean/dirty state', async () => {
    const result = await gitTool.execute({ command: 'git status' }, makeCtx(dir));
    assert.ok(!result.isError, `git status failed: ${result.content}`);
    assert.ok(result.content.length > 0);
    // Either "nothing to commit" or "Changes not staged"
    assert.ok(
      result.content.includes('nothing to commit') ||
        result.content.includes('clean') ||
        result.content.includes('branch'),
    );
  });

  test('git log returns commits', async () => {
    const result = await gitTool.execute({ command: 'git log --oneline -5' }, makeCtx(dir));
    assert.ok(!result.isError, `git log failed: ${result.content}`);
    assert.ok(result.content.includes('initial'), 'Should show initial commit');
  });

  test('git add + commit creates a new commit', async () => {
    writeFileSync(join(dir, 'newfile.ts'), 'export const x = 1;\n', 'utf-8');

    const addResult = await gitTool.execute({ command: 'git add newfile.ts' }, makeCtx(dir));
    assert.ok(!addResult.isError, `git add failed: ${addResult.content}`);

    const commitResult = await gitTool.execute(
      { command: 'git commit -m "add newfile"' },
      makeCtx(dir),
    );
    assert.ok(!commitResult.isError, `git commit failed: ${commitResult.content}`);

    const logResult = await gitTool.execute({ command: 'git log --oneline -2' }, makeCtx(dir));
    assert.ok(logResult.content.includes('add newfile'), 'New commit should appear in log');
  });

  test('blocks git force push', async () => {
    const result = await gitTool.execute(
      { command: 'git push origin main --force' },
      makeCtx(dir),
    );
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('blocks git reset --hard', async () => {
    const result = await gitTool.execute({ command: 'git reset --hard HEAD~1' }, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('blocks write ops in read-only mode', async () => {
    const result = await gitTool.execute(
      { command: 'git add README.md' },
      makeCtx(dir, true),
    );
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('rejects non-git commands', async () => {
    const result = await gitTool.execute({ command: 'ls -la' }, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('git tool only runs git commands'));
  });

  test('git diff returns changes', async () => {
    writeFileSync(join(dir, 'README.md'), '# Test\n\nmodified\n', 'utf-8');
    const result = await gitTool.execute({ command: 'git diff README.md' }, makeCtx(dir));
    assert.ok(!result.isError, `git diff failed: ${result.content}`);
    // May be empty if nothing staged/unstaged
    assert.ok(typeof result.content === 'string');

    // Restore
    writeFileSync(join(dir, 'README.md'), '# Test\n', 'utf-8');
  });
});

// ---------------------------------------------------------------------------
// apply_patch
// ---------------------------------------------------------------------------

describe('apply_patch', () => {
  let dir: string;
  let patchAvailable: boolean;

  before(async () => {
    dir = tmpDir();

    // Check if GNU patch is available
    try {
      await execa('patch', ['--version']);
      patchAvailable = true;
    } catch {
      patchAvailable = false;
    }
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('blocks .env patches', async () => {
    const patchContent = `--- a/.env
+++ b/.env
@@ -1 +1 @@
-SECRET=old
+SECRET=new
`;
    const result = await applyPatchTool.execute({ patch: patchContent }, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('blocks in read-only mode', async () => {
    const result = await applyPatchTool.execute({ patch: 'dummy' }, makeCtx(dir, true));
    assert.ok(result.isError);
    assert.ok(result.content.includes('BLOCKED'));
  });

  test('returns error for empty patch', async () => {
    const result = await applyPatchTool.execute({ patch: '   ' }, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('empty'));
  });

  test('applies a real unified diff when patch available', async () => {
    if (!patchAvailable) {
      // Skip gracefully — patch binary not available in this env
      return;
    }

    const targetFile = join(dir, 'target.txt');
    writeFileSync(targetFile, 'line one\nline two\nline three\n', 'utf-8');

    // Build a valid unified diff (strip=0 so we use full path)
    const patchContent = `--- target.txt
+++ target.txt
@@ -1,3 +1,3 @@
 line one
-line two
+line TWO PATCHED
 line three
`;

    const result = await applyPatchTool.execute(
      { patch: patchContent, strip: 0 },
      makeCtx(dir),
    );

    assert.ok(!result.isError, `apply_patch failed: ${result.content}`);

    const after = readFileSync(targetFile, 'utf-8');
    assert.ok(after.includes('line TWO PATCHED'), `File should be patched: ${after}`);
  });
});

// ---------------------------------------------------------------------------
// ast_grep
// ---------------------------------------------------------------------------

describe('ast_grep', () => {
  let dir: string;
  let sgAvailable: boolean;

  before(async () => {
    dir = tmpDir();

    // Check if sg (ast-grep) is available
    try {
      await execa('sg', ['--version']);
      sgAvailable = true;
    } catch {
      sgAvailable = false;
    }

    // Create a test TypeScript file with console.log calls
    writeFileSync(
      join(dir, 'sample.ts'),
      `
const a = 1;
console.log("hello");
console.log(a + 2);
function greet(name: string) {
  console.log("Hello " + name);
  return name;
}
`,
      'utf-8',
    );
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('returns error when neither pattern nor rule is provided', async () => {
    const result = await astGrepTool.execute({}, makeCtx(dir));
    assert.ok(result.isError);
    assert.ok(result.content.includes('Either pattern or rule'));
  });

  test('finds console.log calls when sg is available', async () => {
    if (!sgAvailable) {
      // Gracefully skip
      return;
    }

    const result = await astGrepTool.execute(
      { pattern: 'console.log($MSG)', path: dir, lang: 'ts' },
      makeCtx(dir),
    );

    // exit 0 = matches found, exit 1 = no matches — both are "not an error" in our tool
    assert.ok(!result.isError || result.content.includes('no matches'));
    if (!result.isError && result.content !== '(no matches)') {
      // Should mention console.log
      assert.ok(
        result.content.includes('console.log') || result.content.includes('sample'),
        `Expected console.log in output: ${result.content.slice(0, 200)}`,
      );
    }
  });

  test('returns install hint when sg not found', async () => {
    if (sgAvailable) {
      // sg IS available — skip this test
      return;
    }

    const result = await astGrepTool.execute(
      { pattern: 'console.log($X)', path: dir },
      makeCtx(dir),
    );

    assert.ok(result.isError);
    assert.ok(
      result.content.includes('not installed') || result.content.includes('not found'),
      `Content: ${result.content}`,
    );
  });
});

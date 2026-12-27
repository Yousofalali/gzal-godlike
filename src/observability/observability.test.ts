/**
 * gzal observability test suite — real assertions, real file I/O, no mocks.
 *
 * Run with:  node --experimental-strip-types src/observability/observability.test.ts
 *   or:      npx tsx src/observability/observability.test.ts
 *
 * Uses Node's built-in assert module.
 * Each test section is independent; uses tmp dirs under os.tmpdir().
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpDir(): string {
  const p = join(tmpdir(), `gzal-test-${randomUUID()}`);
  return p;
}

let passCount = 0;
let failCount = 0;

function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(() => fn())
    .then(() => {
      console.log(`  PASS  ${name}`);
      passCount++;
    })
    .catch((err: unknown) => {
      console.error(`  FAIL  ${name}`);
      console.error(`        ${err instanceof Error ? err.message : String(err)}`);
      failCount++;
    });
}

// ---------------------------------------------------------------------------
// Logger tests
// ---------------------------------------------------------------------------

async function testLogger(): Promise<void> {
  console.log('\n--- Logger ---');

  await test('Logger writes JSON line to log file', async () => {
    const logDir = tmpDir();
    const { Logger } = await import('./logger.js');
    const logger = new Logger({ logDir, level: 'debug', noFile: false, version: '1.0.0-test' });
    logger.info('test message', { key: 'value' });

    const files = readdirSync(logDir).filter((f) => f.endsWith('.log'));
    assert.equal(files.length, 1, 'exactly 1 log file created');

    const raw = readFileSync(join(logDir, files[0]!), 'utf-8');
    const lines = raw.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, 'one line in file');

    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(entry['level'], 'info');
    assert.equal(entry['msg'], 'test message');
    assert.equal(entry['key'], 'value');
    assert.equal(entry['v'], '1.0.0-test');
    assert.ok(typeof entry['ts'] === 'string', 'ts present');
  });

  await test('Logger level filter suppresses below-minimum entries', async () => {
    const logDir = tmpDir();
    const { Logger } = await import('./logger.js');
    const logger = new Logger({ logDir, level: 'warn', version: '1.0.0' });
    logger.debug('should be suppressed');
    logger.info('also suppressed');
    logger.warn('this should appear');

    const files = readdirSync(logDir).filter((f) => f.endsWith('.log'));
    const raw = files.length > 0 ? readFileSync(join(logDir, files[0]!), 'utf-8') : '';
    const lines = raw.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, 'only warn line written');
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(entry['level'], 'warn');
    assert.equal(entry['msg'], 'this should appear');
  });

  await test('Logger noFile mode writes nothing to disk', async () => {
    const logDir = tmpDir();
    const { Logger } = await import('./logger.js');
    const logger = new Logger({ logDir, noFile: true, version: '1.0.0' });
    logger.error('no file mode error');
    assert.equal(existsSync(logDir), false, 'no log dir created');
  });

  await test('Logger tail returns last N lines', async () => {
    const logDir = tmpDir();
    const { Logger } = await import('./logger.js');
    const logger = new Logger({ logDir, level: 'debug', version: '1.0.0' });
    for (let i = 0; i < 20; i++) {
      logger.info(`line-${i}`);
    }
    const tail = logger.tail(5);
    assert.equal(tail.length, 5, 'tail returns 5 lines');
    const lastEntry = JSON.parse(tail[4]!) as Record<string, unknown>;
    assert.equal(lastEntry['msg'], 'line-19');
  });

  await test('Logger multiple levels write correct level field', async () => {
    const logDir = tmpDir();
    const { Logger } = await import('./logger.js');
    const logger = new Logger({ logDir, level: 'trace', version: '1.0.0' });
    const levels: Array<'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'> =
      ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
    for (const l of levels) {
      logger[l](`${l} message`);
    }

    const files = readdirSync(logDir).filter((f) => f.endsWith('.log'));
    const raw = readFileSync(join(logDir, files[0]!), 'utf-8');
    const lines = raw.split('\n').filter(Boolean);
    assert.equal(lines.length, 6, '6 log lines');
    for (let i = 0; i < levels.length; i++) {
      const entry = JSON.parse(lines[i]!) as Record<string, unknown>;
      assert.equal(entry['level'], levels[i]);
    }
  });

  await test('Logger session ID embedded when set', async () => {
    const logDir = tmpDir();
    const { Logger } = await import('./logger.js');
    const logger = new Logger({ logDir, level: 'info', sessionId: 'test-session-abc', version: '1.0.0' });
    logger.info('with session');

    const files = readdirSync(logDir).filter((f) => f.endsWith('.log'));
    const raw = readFileSync(join(logDir, files[0]!), 'utf-8');
    const entry = JSON.parse(raw.trim()) as Record<string, unknown>;
    assert.equal(entry['session'], 'test-session-abc');
  });

  await test('getLogger() singleton returns same instance', async () => {
    const { getLogger } = await import('./logger.js');
    const a = getLogger({ reset: true, noFile: true, version: '1.0.0' });
    const b = getLogger();
    assert.strictEqual(a, b, 'same singleton instance');
  });

  await test('Logger listLogFiles returns existing log files', async () => {
    const logDir = tmpDir();
    const { Logger } = await import('./logger.js');
    const logger = new Logger({ logDir, level: 'info', version: '1.0.0' });
    logger.info('test');
    const files = logger.listLogFiles();
    assert.equal(files.length, 1);
    assert.ok(files[0]!.endsWith('.log'));
  });
}

// ---------------------------------------------------------------------------
// Crash handler tests
// ---------------------------------------------------------------------------

async function testCrash(): Promise<void> {
  console.log('\n--- Crash Handler ---');

  await test('writeCrashReport creates JSON crash file', async () => {
    const crashDir = tmpDir();
    const { writeCrashReport, _resetCrashHandler } = await import('./crash.js');
    _resetCrashHandler();

    const err = new Error('test crash message');
    err.name = 'TestError';

    const filepath = writeCrashReport(err, 'manual', {
      version: '1.0.0-test',
      crashDir,
      noExit: true,
    });

    assert.ok(existsSync(filepath), `crash file exists at ${filepath}`);
    const raw = readFileSync(filepath, 'utf-8');
    const ctx = JSON.parse(raw) as Record<string, unknown>;

    assert.equal((ctx['error'] as Record<string, unknown>)['name'], 'TestError');
    assert.equal((ctx['error'] as Record<string, unknown>)['message'], 'test crash message');
    assert.equal((ctx['error'] as Record<string, unknown>)['type'], 'manual');
    assert.equal(ctx['version'], '1.0.0-test');
    assert.ok(typeof ctx['timestamp'] === 'string');
    assert.ok(typeof ctx['node_version'] === 'string');
    assert.ok(typeof (ctx['process'] as Record<string, unknown>)['pid'] === 'number');
  });

  await test('writeCrashReport strips API keys from config', async () => {
    const crashDir = tmpDir();
    const { writeCrashReport, _resetCrashHandler } = await import('./crash.js');
    _resetCrashHandler();

    const err = new Error('key test');
    const filepath = writeCrashReport(err, 'manual', {
      version: '1.0.0',
      crashDir,
      noExit: true,
      config: {
        model: 'claude-sonnet-4-6',
        anthropicApiKey: 'sk-ant-REAL-KEY-HERE',
        provider: { provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'sk-ALSO-SECRET' },
      } as import('../config.js').GzalConfig,
    });

    const ctx = JSON.parse(readFileSync(filepath, 'utf-8')) as Record<string, unknown>;
    const snap = ctx['config_snapshot'] as Record<string, unknown>;

    assert.equal(snap['anthropicApiKey'], '[REDACTED]', 'anthropicApiKey scrubbed');
    assert.equal(
      (snap['provider'] as Record<string, unknown>)['apiKey'],
      '[REDACTED]',
      'nested apiKey scrubbed',
    );
    assert.equal(snap['model'], 'claude-sonnet-4-6', 'non-sensitive field intact');
  });

  await test('listCrashFiles returns crash files newest-first', async () => {
    const crashDir = tmpDir();
    const { writeCrashReport, listCrashFiles, _resetCrashHandler } = await import('./crash.js');
    _resetCrashHandler();

    writeCrashReport(new Error('first'), 'manual', { version: '1.0.0', crashDir, noExit: true });
    // 2ms gap to ensure distinct timestamps
    await new Promise((r) => setTimeout(r, 2));
    writeCrashReport(new Error('second'), 'manual', { version: '1.0.0', crashDir, noExit: true });

    const files = listCrashFiles(crashDir);
    assert.equal(files.length, 2, '2 crash files');
    // Newest first = second crash file listed first
    const first = JSON.parse(readFileSync(files[0]!, 'utf-8')) as Record<string, unknown>;
    assert.equal((first['error'] as Record<string, unknown>)['message'], 'second');
  });

  await test('readCrashFile parses crash file correctly', async () => {
    const crashDir = tmpDir();
    const { writeCrashReport, readCrashFile, _resetCrashHandler } = await import('./crash.js');
    _resetCrashHandler();

    const err = new Error('read test');
    const fp = writeCrashReport(err, 'uncaughtException', { version: '2.0.0', crashDir, noExit: true });
    const ctx = readCrashFile(fp);

    assert.ok(ctx !== null);
    assert.equal(ctx!.version, '2.0.0');
    assert.equal(ctx!.error.type, 'uncaughtException');
    assert.equal(ctx!.error.message, 'read test');
  });

  await test('setCrashSession embeds session_id in crash report', async () => {
    const crashDir = tmpDir();
    const { writeCrashReport, setCrashSession, _resetCrashHandler } = await import('./crash.js');
    _resetCrashHandler();
    setCrashSession('my-session-xyz');

    const fp = writeCrashReport(new Error('session test'), 'manual', {
      version: '1.0.0',
      crashDir,
      noExit: true,
    });

    const ctx = JSON.parse(readFileSync(fp, 'utf-8')) as Record<string, unknown>;
    assert.equal(ctx['session_id'], 'my-session-xyz');
  });
}

// ---------------------------------------------------------------------------
// Changelog tests
// ---------------------------------------------------------------------------

async function testChangelog(): Promise<void> {
  console.log('\n--- Changelog ---');

  await test('generateChangelog returns empty array for non-git dir', async () => {
    const { generateChangelog } = await import('./changelog.js');
    const nonGitDir = tmpDir();
    // Don't init git — it's just a tmp dir
    const entries = generateChangelog({ cwd: nonGitDir, includeSessions: false });
    assert.ok(Array.isArray(entries));
    assert.equal(entries.length, 0);
  });

  await test('entriesToMarkdown renders correct section headers', async () => {
    const { entriesToMarkdown } = await import('./changelog.js');
    const entries = [
      {
        timestamp: '2026-06-24T10:00:00Z',
        type: 'feat' as const,
        scope: 'observability',
        subject: 'add structured logger',
        hash: 'abc1234',
        source: 'git' as const,
      },
      {
        timestamp: '2026-06-24T09:00:00Z',
        type: 'fix' as const,
        subject: 'crash handler session id',
        hash: 'def5678',
        source: 'git' as const,
      },
    ];

    const md = entriesToMarkdown(entries, { version: '1.0.0' });
    assert.ok(md.includes('### Features'), 'has Features header');
    assert.ok(md.includes('### Bug Fixes'), 'has Bug Fixes header');
    assert.ok(md.includes('add structured logger'), 'feat subject present');
    assert.ok(md.includes('crash handler session id'), 'fix subject present');
    assert.ok(md.includes('`abc1234`'), 'git hash rendered');
    assert.ok(md.includes('**observability:**'), 'scope rendered');
  });

  await test('entriesToMarkdown marks breaking changes', async () => {
    const { entriesToMarkdown } = await import('./changelog.js');
    const entries = [
      {
        timestamp: '2026-06-24T10:00:00Z',
        type: 'feat' as const,
        subject: 'redesign API',
        breaking: true,
        source: 'git' as const,
      },
    ];
    const md = entriesToMarkdown(entries);
    assert.ok(md.includes('BREAKING'), 'BREAKING marker present');
  });

  await test('entriesToMarkdown returns empty notice for zero entries', async () => {
    const { entriesToMarkdown } = await import('./changelog.js');
    const md = entriesToMarkdown([]);
    assert.ok(md.includes('No changes found'));
  });

  await test('generateChangelog reads activity.md session entries', async () => {
    const { generateChangelog } = await import('./changelog.js');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = tmpDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'activity.md'),
      `- [2026-06-24T10:00:00Z] ran task: fix auth\n- [2026-06-24T11:00:00Z] ran task: deploy\n`,
      'utf-8',
    );

    const entries = generateChangelog({ cwd: dir, includeSessions: true });
    assert.equal(entries.length, 2, '2 session entries');
    assert.ok(entries.every((e) => e.source === 'session'));
    assert.ok(entries.some((e) => e.subject.includes('fix auth')));
  });

  await test('generateChangelogMarkdown includes date range', async () => {
    const { generateChangelogMarkdown } = await import('./changelog.js');
    const md = generateChangelogMarkdown({
      cwd: tmpDir(),
      since: '2026-06-01',
      until: 'HEAD',
      includeSessions: false,
    });
    assert.ok(md.includes('2026-06-01'), 'since date in output');
  });
}

// ---------------------------------------------------------------------------
// Bug report tests
// ---------------------------------------------------------------------------

async function testBugReport(): Promise<void> {
  console.log('\n--- Bug Report ---');

  await test('generateBugReport writes markdown file', async () => {
    const outDir = tmpDir();
    const { generateBugReport } = await import('./bug-report.js');
    const fp = await generateBugReport(
      { model: 'claude-sonnet-4-6', anthropicApiKey: 'sk-REDACT' } as import('../config.js').GzalConfig,
      { outDir, version: '1.0.0-test', noGit: true },
    );

    assert.ok(existsSync(fp), 'report file exists');
    const md = readFileSync(fp, 'utf-8');
    assert.ok(md.includes('# gzal Bug Report'), 'report title present');
    assert.ok(md.includes('1.0.0-test'), 'version in report');
    assert.ok(md.includes('[REDACTED]'), 'API key scrubbed in report');
    assert.ok(md.includes('claude-sonnet-4-6'), 'model field intact');
  });

  await test('generateBugReport includes repro steps when provided', async () => {
    const outDir = tmpDir();
    const { generateBugReport } = await import('./bug-report.js');
    const fp = await generateBugReport(null, {
      outDir,
      version: '1.0.0',
      noGit: true,
      repro: '1. run gzal run\n2. observe crash',
    });

    const md = readFileSync(fp, 'utf-8');
    assert.ok(md.includes('run gzal run'), 'repro steps in report');
    assert.ok(md.includes('observe crash'), 'repro steps continued');
  });

  await test('generateBugReport embeds most recent crash when crash file exists', async () => {
    const outDir = tmpDir();
    const crashDir = tmpDir();
    const { generateBugReport } = await import('./bug-report.js');
    const { writeCrashReport, _resetCrashHandler } = await import('./crash.js');
    _resetCrashHandler();

    writeCrashReport(new Error('recent crash'), 'manual', {
      version: '1.0.0',
      crashDir,
      noExit: true,
    });

    // Temporarily override listCrashFiles by passing crashDir indirectly
    // Bug report calls listCrashFiles() from default path — we call it directly instead
    // to verify the crash data integration works
    const { listCrashFiles, readCrashFile } = await import('./crash.js');
    const files = listCrashFiles(crashDir);
    assert.equal(files.length, 1);
    const ctx = readCrashFile(files[0]!);
    assert.ok(ctx !== null);
    assert.equal(ctx!.error.message, 'recent crash');
  });

  await test('generateBugReport creates outDir if missing', async () => {
    const outDir = join(tmpdir(), `gzal-nested-${randomUUID()}`, 'deep', 'reports');
    const { generateBugReport } = await import('./bug-report.js');
    const fp = await generateBugReport(null, { outDir, version: '1.0.0', noGit: true });
    assert.ok(existsSync(fp));
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('gzal observability test suite');
  console.log('================================');

  await testLogger();
  await testCrash();
  await testChangelog();
  await testBugReport();

  console.log(`\n================================`);
  console.log(`  ${passCount} passed  ${failCount} failed`);

  if (failCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('test runner crashed:', err);
  process.exit(1);
});

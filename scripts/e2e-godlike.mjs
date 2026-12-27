#!/usr/bin/env node
/**
 * End-to-end GODLIKE P0 smoke test — NO paid API calls.
 *
 * Spins up a local HTTP server that speaks the Anthropic Messages API shape
 * (a deterministic fake provider), points a temp repo's gzal.config.json at
 * it, and drives the BUILT CLI (dist/cli.js) through:
 *
 *   1. `gzal run`    — structuredOutput=true; first turn calls write_file,
 *                      second turn emits the typed loop-output JSON contract.
 *   2. `gzal dispatch --lanes 2` — two real git worktrees/branches; each lane
 *                      writes a file via a tool call, then emits the structured
 *                      contract; lane commits land on distinct branches and
 *                      worktrees are cleaned up.
 *
 * The fake provider is the only network endpoint (127.0.0.1); no Anthropic /
 * OpenAI / other external API is called. Requires `npm run build` first.
 *
 * Run: npm run test:e2e
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'dist', 'cli.js');
const tempDirs = [];

function fail(message) {
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(repo, args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf-8', windowsHide: true });
  if (res.status !== 0) {
    fail(`git ${args.join(' ')} failed (exit ${res.status}): ${res.stderr}`);
  }
  return (res.stdout ?? '').trim();
}

function initRepo(port) {
  const repo = makeTempDir('gzal-e2e-repo-');
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'gzal-e2e']);
  git(repo, ['config', 'user.email', 'gzal-e2e@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(
    join(repo, '.gitignore'),
    'node_modules/\ndist/\nactivity.md\nplan.md\nPROMPT.md\n.gzal/\n.gzal-wt/\n',
    'utf-8',
  );
  writeFileSync(join(repo, 'README.md'), '# gzal e2e temp repo\n', 'utf-8');
  const config = {
    model: 'fake-model',
    provider: { provider: 'anthropic', model: 'fake-model' },
    maxIterations: 3,
    maxBudgetUsd: 2,
    completionToken: 'COMPLETE',
    structuredOutput: true,
    allowedTools: ['write_file'],
    taskTier: 'implement',
    router: {
      tiers: {
        implement: [
          {
            provider: 'anthropic',
            model: 'fake-model',
            apiKey: 'test-key-no-real-calls',
            baseUrl: `http://127.0.0.1:${port}`,
            maxTokens: 512,
          },
        ],
      },
      defaultTier: 'implement',
      autoFallback: true,
      maxFallbacks: 1,
    },
  };
  writeFileSync(join(repo, 'gzal.config.json'), JSON.stringify(config, null, 2), 'utf-8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'initial commit']);
  return repo;
}

function makeChildEnv(home) {
  const env = { ...process.env };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'GZAL_MODEL',
    'GZAL_PACKAGE_ROOT',
    'GZAL_DRY_RUN',
    'GZAL_CLOUD_URL',
  ]) {
    delete env[key];
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.NO_COLOR = '1';
  return env;
}

function runCli(args, { cwd, env, timeoutMs = 90_000 }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function messageHasToolResult(messages) {
  return (messages ?? []).some(
    (message) =>
      (Array.isArray(message.content) &&
        message.content.some((block) => block && block.type === 'tool_result')) ||
      (typeof message.content === 'string' && /^\[(OK|ERROR)\]/.test(message.content)),
  );
}

function makeMockAnthropic() {
  const stats = { pings: 0, toolTurns: 0, completeTurns: 0, total: 0 };
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad json' } }));
        return;
      }
      stats.total++;
      const envelope = (content, stopReason) => ({
        id: `msg_fake_${stats.total}`,
        type: 'message',
        role: 'assistant',
        model: parsed.model ?? 'fake-model',
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 8 },
      });
      let payload;
      if (parsed.max_tokens === 1 && Array.isArray(parsed.messages) && parsed.messages[0]?.content === 'ping') {
        // Router healthCheck ping.
        stats.pings++;
        payload = envelope([{ type: 'text', text: 'pong' }], 'end_turn');
      } else if (messageHasToolResult(parsed.messages)) {
        // Final structured turn.
        stats.completeTurns++;
        payload = envelope(
          [
            {
              type: 'text',
              text: JSON.stringify({
                status: 'complete',
                summary: 'fake provider completed the lane',
                filesModified: ['lane-artifact.txt'],
                completionToken: 'COMPLETE',
              }),
            },
          ],
          'end_turn',
        );
      } else {
        // First turn: write a file through the real tool executor.
        stats.toolTurns++;
        payload = envelope(
          [
            { type: 'text', text: 'Writing the lane artifact.' },
            {
              type: 'tool_use',
              id: `toolu_fake_${stats.total}`,
              name: 'write_file',
              input: {
                path: 'lane-artifact.txt',
                content: 'artifact from the mock anthropic provider\n',
              },
            },
          ],
          'tool_use',
        );
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: address.port, stats });
    });
  });
}

async function main() {
  if (!existsSync(CLI)) {
    fail(`Built CLI not found at ${CLI}. Run "npm run build" first (or use "npm run test:e2e").`);
  }
  const { server, port, stats } = await makeMockAnthropic();
  const home = makeTempDir('gzal-e2e-home-');
  const env = makeChildEnv(home);
  const results = [];

  try {
    // ---- 1. gzal run: structured output through the provider path ---------
    const runRepo = initRepo(port);
    const run = await runCli(['run', '--no-init', '--cwd', runRepo, 'produce the lane artifact'], {
      cwd: runRepo,
      env,
    });
    assert(run.code === 0, `gzal run exited ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert(
      run.stdout.includes('fake provider completed the lane'),
      `gzal run did not surface the structured summary:\n${run.stdout}`,
    );
    assert(run.stdout.includes('status:     complete'), `gzal run output missing complete status:\n${run.stdout}`);
    assert(existsSync(join(runRepo, 'lane-artifact.txt')), 'gzal run did not execute the write_file tool call');
    results.push({
      name: 'gzal run (structuredOutput + mock provider)',
      exit: run.code,
      stdout: run.stdout.trim(),
    });

    // ---- 2. gzal dispatch: real worktrees/branches, structured lanes ------
    const dispatchRepo = initRepo(port);
    const baseSha = git(dispatchRepo, ['rev-parse', 'HEAD']);
    const dispatch = await runCli(
      ['dispatch', '--no-init', '--cwd', dispatchRepo, '--lanes', '2', 'write alpha artifact + write beta artifact'],
      { cwd: dispatchRepo, env },
    );
    assert(
      dispatch.code === 0,
      `gzal dispatch exited ${dispatch.code}\nstdout:\n${dispatch.stdout}\nstderr:\n${dispatch.stderr}`,
    );
    assert(dispatch.stdout.includes('Lane 1: complete'), `dispatch lane 1 not complete:\n${dispatch.stdout}`);
    assert(dispatch.stdout.includes('Lane 2: complete'), `dispatch lane 2 not complete:\n${dispatch.stdout}`);
    assert(dispatch.stdout.includes('commit='), `dispatch lanes did not commit:\n${dispatch.stdout}`);
    assert(existsSync(join(dispatchRepo, '.gzal-wt')) === false, '.gzal-wt should be removed after dispatch');
    assert(git(dispatchRepo, ['status', '--porcelain']) === '', 'main checkout should be clean after dispatch');
    assert(git(dispatchRepo, ['rev-parse', 'HEAD']) === baseSha, 'main HEAD should not move during dispatch');

    const branches = git(dispatchRepo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/gzal/lane-*'])
      .split(/\r?\n/)
      .filter(Boolean);
    assert(branches.length === 2, `expected 2 lane branches, got ${JSON.stringify(branches)}`);
    for (const branch of branches) {
      const artifact = git(dispatchRepo, ['show', `${branch}:lane-artifact.txt`]);
      assert(
        artifact === 'artifact from the mock anthropic provider',
        `branch ${branch} missing lane-artifact.txt (got ${JSON.stringify(artifact)})`,
      );
    }
    results.push({
      name: 'gzal dispatch --lanes 2 (real worktrees + structured lanes)',
      exit: dispatch.code,
      branches,
      stdout: dispatch.stdout.trim(),
    });

    console.log('GODLIKE P0 e2e smoke: PASS');
    console.log(
      JSON.stringify(
        {
          mockProvider: { port, ...stats },
          checks: results.map((r) => r.name),
        },
        null,
        2,
      ),
    );
    for (const result of results) {
      console.log(`\n=== ${result.name} (exit ${result.exit}) ===\n${result.stdout}`);
      if (result.branches) console.log(`branches: ${result.branches.join(', ')}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

main().catch((err) => {
  console.error(`GODLIKE P0 e2e smoke: FAIL\n${err instanceof Error ? err.stack : String(err)}`);
  process.exitCode = 1;
});

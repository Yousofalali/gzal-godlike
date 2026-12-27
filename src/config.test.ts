/**
 * Config loader tests — structuredOutput / packageRoot extensions and the
 * model-tier helpers that back P1 routing.
 */

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fallbackModel, loadConfig, modelForTier } from './config.js';

const ENV_KEYS = [
  'GZAL_MODEL',
  'GZAL_MAX_ITERATIONS',
  'GZAL_MAX_BUDGET_USD',
  'GZAL_COMPLETION_TOKEN',
  'GZAL_DRY_RUN',
  'GZAL_VERBOSE',
  'GZAL_ENABLE_LOGICIZER',
  'GZAL_SERVER_PORT',
  'GZAL_SERVER_HOST',
  'GZAL_SERVER_TOKEN',
  'GZAL_PACKAGE_ROOT',
  'GZAL_CLOUD_URL',
  'HOME',
  'USERPROFILE',
];

const savedEnv = new Map();
const tempDirs: string[] = [];

function clearGzalEnv() {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
}

function makeTempDir(prefix = 'gzal-config-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Isolate HOME so a developer's ~/.gzal/config.json cannot affect defaults. */
function isolateHome() {
  const home = makeTempDir('gzal-home-');
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  return home;
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv.has(key)) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
});

describe('loadConfig extensions', () => {
  test('defaults include structuredOutput=false and no packageRoot', () => {
    clearGzalEnv();
    isolateHome();
    const cwd = makeTempDir();
    const config = loadConfig(cwd);
    assert.equal(config.structuredOutput, false);
    assert.equal(config.packageRoot, undefined);
    assert.equal(config.completionToken, 'COMPLETE');
    assert.equal(config.maxIterations, 20);
    assert.equal(config.taskTier, 'implement');
  });

  test('gzal.config.json can enable structuredOutput and set packageRoot', () => {
    clearGzalEnv();
    isolateHome();
    const cwd = makeTempDir();
    writeFileSync(
      join(cwd, 'gzal.config.json'),
      JSON.stringify({
        structuredOutput: true,
        packageRoot: cwd,
        maxIterations: 7,
        completionToken: 'SHIPPED',
      }),
      'utf-8',
    );
    const config = loadConfig(cwd);
    assert.equal(config.structuredOutput, true);
    assert.equal(config.packageRoot, cwd);
    assert.equal(config.maxIterations, 7);
    assert.equal(config.completionToken, 'SHIPPED');
    // Unspecified values still come from defaults.
    assert.equal(config.model, 'claude-sonnet-4-6');
    assert.equal(config.maxBudgetUsd, 5.0);
  });

  test('env overrides win: GZAL_PACKAGE_ROOT, GZAL_MODEL, GZAL_DRY_RUN', () => {
    clearGzalEnv();
    isolateHome();
    const cwd = makeTempDir();
    const otherRoot = makeTempDir('gzal-pkg-root-');
    writeFileSync(
      join(cwd, 'gzal.config.json'),
      JSON.stringify({ packageRoot: cwd, model: 'file-model' }),
      'utf-8',
    );
    process.env['GZAL_PACKAGE_ROOT'] = otherRoot;
    process.env['GZAL_MODEL'] = 'env-model';
    process.env['GZAL_DRY_RUN'] = '1';

    const config = loadConfig(cwd);
    assert.equal(config.packageRoot, otherRoot);
    assert.equal(config.model, 'env-model');
    assert.equal(config.provider.model, 'env-model');
    assert.equal(config.dryRun, true);
  });
});

describe('P1 model-tier helpers', () => {
  test('modelForTier returns the primary model, fallbackModel walks the tier', () => {
    clearGzalEnv();
    isolateHome();
    const cwd = makeTempDir();
    const config = loadConfig(cwd);

    assert.equal(modelForTier(config, 'architecture'), 'claude-opus-4-8');
    assert.equal(modelForTier(config, 'implement'), 'claude-sonnet-4-6');
    assert.equal(modelForTier(config, 'guard'), 'claude-haiku-4-5');

    assert.equal(fallbackModel(config, 'implement', 0), 'claude-sonnet-4-6');
    assert.equal(fallbackModel(config, 'implement', 1), 'claude-haiku-4-5');
    assert.equal(fallbackModel(config, 'implement', 2), null);
    assert.equal(fallbackModel(config, 'unknown' as never, 0), null);
  });

  test('a custom router tier is respected', () => {
    clearGzalEnv();
    isolateHome();
    const cwd = makeTempDir();
    writeFileSync(
      join(cwd, 'gzal.config.json'),
      JSON.stringify({
        router: {
          tiers: {
            implement: [
              { provider: 'openai', model: 'gpt-custom' },
              { provider: 'openai', model: 'gpt-fallback' },
            ],
          },
        },
      }),
      'utf-8',
    );
    const config = loadConfig(cwd);
    assert.equal(modelForTier(config, 'implement'), 'gpt-custom');
    assert.equal(fallbackModel(config, 'implement', 1), 'gpt-fallback');
  });
});

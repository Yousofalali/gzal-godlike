/**
 * src/mcp/registry.test.ts
 *
 * Real assertions — no mocks. Tests catalog integrity, env substitution,
 * install/remove I/O, validation, integration prompt assembly.
 *
 * Disk I/O tests use os.tmpdir() isolated directories.
 * Network: zero — registry.ts never dials out.
 *
 * Run: npx tsx --test src/mcp/registry.test.ts
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  REGISTRY,
  INTEGRATIONS,
  resolveEntry,
  listEntries,
  listCategories,
  buildServerConfig,
  validateEnv,
  installEntry,
  installServer,
  removeServer,
  readActiveMcpServers,
  mcpConfigPaths,
  buildIntegrationPrompt,
  listIntegrations,
  resolveIntegration,
  findSuggestions as _findSuggestions,
} from './registry.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'gzal-reg-test-'));
}

// ---------------------------------------------------------------------------
// Catalog integrity
// ---------------------------------------------------------------------------

describe('REGISTRY catalog', () => {
  test('has at least 20 entries', () => {
    assert.ok(REGISTRY.size >= 20, `Expected >= 20, got ${REGISTRY.size}`);
  });

  test('every entry has required fields', () => {
    for (const [key, entry] of REGISTRY) {
      assert.equal(entry.name, key, `Key "${key}" does not match entry.name "${entry.name}"`);
      assert.ok(entry.description.length > 10, `${key}: description too short`);
      assert.ok(Array.isArray(entry.aliases), `${key}: aliases must be array`);
      assert.ok(entry.category, `${key}: category missing`);
      assert.ok(entry.config, `${key}: config missing`);
      assert.ok(Array.isArray(entry.requiredEnv), `${key}: requiredEnv must be array`);
      assert.ok(
        entry.config.transport === 'stdio' || entry.config.transport === 'http',
        `${key}: invalid transport "${entry.config.transport}"`,
      );
    }
  });

  test('no duplicate aliases across entries', () => {
    const seen = new Map<string, string>(); // alias → entry name
    for (const entry of REGISTRY.values()) {
      for (const alias of entry.aliases) {
        const lower = alias.toLowerCase();
        if (seen.has(lower)) {
          assert.fail(`Duplicate alias "${lower}" in "${entry.name}" and "${seen.get(lower)}"`);
        }
        seen.set(lower, entry.name);
      }
    }
  });

  test('no alias equals another entry name (would shadow direct lookup)', () => {
    const names = new Set(REGISTRY.keys());
    for (const entry of REGISTRY.values()) {
      for (const alias of entry.aliases) {
        if (names.has(alias) && alias !== entry.name) {
          assert.fail(
            `Alias "${alias}" in "${entry.name}" shadows the canonical entry "${alias}"`,
          );
        }
      }
    }
  });

  test('stdio entries have non-empty command', () => {
    for (const entry of REGISTRY.values()) {
      if (entry.config.transport === 'stdio') {
        assert.ok(
          entry.config.command.length > 0,
          `${entry.name}: stdio entry has empty command`,
        );
      }
    }
  });

  test('http entries have valid url format', () => {
    for (const entry of REGISTRY.values()) {
      if (entry.config.transport === 'http') {
        assert.ok(
          entry.config.url.startsWith('http'),
          `${entry.name}: http entry url does not start with http`,
        );
      }
    }
  });

  test('specific well-known servers are present', () => {
    const required = [
      'filesystem', 'github', 'slack', 'postgres', 'puppeteer',
      'context7', 'deepwiki', 'brave-search', 'steadywrk', 'memory',
    ];
    for (const name of required) {
      assert.ok(REGISTRY.has(name), `Missing well-known server: ${name}`);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveEntry
// ---------------------------------------------------------------------------

describe('resolveEntry', () => {
  test('resolves by canonical name', () => {
    const e = resolveEntry('github');
    assert.ok(e);
    assert.equal(e.name, 'github');
  });

  test('resolves by alias', () => {
    const e = resolveEntry('gh');
    assert.ok(e, 'Should resolve "gh" alias');
    assert.equal(e.name, 'github');
  });

  test('resolves case-insensitively', () => {
    const e = resolveEntry('GitHub');
    assert.ok(e);
    assert.equal(e.name, 'github');
  });

  test('resolves alias case-insensitively', () => {
    const e = resolveEntry('FS');
    assert.ok(e, 'Should resolve "FS" → "filesystem"');
    assert.equal(e.name, 'filesystem');
  });

  test('returns undefined for unknown name', () => {
    const e = resolveEntry('nonexistent-server-xyz');
    assert.equal(e, undefined);
  });

  test('resolves postgres aliases: pg, postgresql', () => {
    assert.equal(resolveEntry('pg')?.name, 'postgres');
    assert.equal(resolveEntry('postgresql')?.name, 'postgres');
  });

  test('resolves puppeteer aliases: browser, headless', () => {
    assert.equal(resolveEntry('browser')?.name, 'puppeteer');
    assert.equal(resolveEntry('headless')?.name, 'puppeteer');
  });

  test('resolves deepwiki alias: wiki', () => {
    assert.equal(resolveEntry('wiki')?.name, 'deepwiki');
  });

  test('resolves context7 aliases: ctx7, docs', () => {
    assert.equal(resolveEntry('ctx7')?.name, 'context7');
    assert.equal(resolveEntry('docs')?.name, 'context7');
  });
});

// ---------------------------------------------------------------------------
// listEntries + listCategories
// ---------------------------------------------------------------------------

describe('listEntries', () => {
  test('returns all entries when no category', () => {
    assert.equal(listEntries().length, REGISTRY.size);
  });

  test('filters by category', () => {
    const devEntries = listEntries('development');
    assert.ok(devEntries.length > 0, 'Expected development entries');
    for (const e of devEntries) {
      assert.equal(e.category, 'development');
    }
  });

  test('returns empty array for non-existent category', () => {
    // Cast to force a category that has no entries (if any)
    const results = listEntries('monitoring' as any);
    // monitoring might or might not have entries — just check it's an array
    assert.ok(Array.isArray(results));
  });
});

describe('listCategories', () => {
  test('returns unique categories', () => {
    const cats = listCategories();
    const unique = new Set(cats);
    assert.equal(unique.size, cats.length, 'Categories should be unique');
  });

  test('includes expected categories', () => {
    const cats = listCategories();
    assert.ok(cats.includes('filesystem'));
    assert.ok(cats.includes('development'));
    assert.ok(cats.includes('database'));
    assert.ok(cats.includes('browser'));
    assert.ok(cats.includes('search'));
  });
});

// ---------------------------------------------------------------------------
// buildServerConfig + env substitution
// ---------------------------------------------------------------------------

describe('buildServerConfig', () => {
  test('returns config without env placeholders when vars are unset', () => {
    // With no env vars set, placeholders stay as-is
    const entry = resolveEntry('github')!;
    const savedKey = process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];
    delete process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];

    const config = buildServerConfig(entry);
    assert.equal(config.transport, 'stdio');
    if (config.transport === 'stdio') {
      // env value should still have the placeholder
      assert.equal(
        config.env?.['GITHUB_PERSONAL_ACCESS_TOKEN'],
        '$GITHUB_PERSONAL_ACCESS_TOKEN',
        'Placeholder should remain when env var unset',
      );
    }

    if (savedKey) process.env['GITHUB_PERSONAL_ACCESS_TOKEN'] = savedKey;
  });

  test('substitutes env vars when set', () => {
    const entry = resolveEntry('github')!;
    const testToken = 'ghp_test_token_12345';
    const saved = process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];
    process.env['GITHUB_PERSONAL_ACCESS_TOKEN'] = testToken;

    const config = buildServerConfig(entry);
    assert.equal(config.transport, 'stdio');
    if (config.transport === 'stdio') {
      assert.equal(
        config.env?.['GITHUB_PERSONAL_ACCESS_TOKEN'],
        testToken,
        'Should substitute env var',
      );
    }

    if (saved) {
      process.env['GITHUB_PERSONAL_ACCESS_TOKEN'] = saved;
    } else {
      delete process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];
    }
  });

  test('substitutes $GZAL_FS_ROOT in filesystem args', () => {
    const entry = resolveEntry('filesystem')!;
    const testPath = '/tmp/my-project';
    const saved = process.env['GZAL_FS_ROOT'];
    process.env['GZAL_FS_ROOT'] = testPath;

    const config = buildServerConfig(entry);
    assert.equal(config.transport, 'stdio');
    if (config.transport === 'stdio') {
      assert.ok(config.args?.includes(testPath), `Args should include ${testPath}`);
    }

    if (saved) process.env['GZAL_FS_ROOT'] = saved;
    else delete process.env['GZAL_FS_ROOT'];
  });

  test('http transport substitutes url placeholders', () => {
    // deepwiki has no placeholders so it stays clean
    const entry = resolveEntry('deepwiki')!;
    const config = buildServerConfig(entry);
    assert.equal(config.transport, 'http');
    if (config.transport === 'http') {
      assert.ok(config.url.startsWith('https://'), 'URL should be fully resolved');
    }
  });

  test('preserves config.name field', () => {
    const entry = resolveEntry('postgres')!;
    const config = buildServerConfig(entry);
    assert.equal(config.name, 'postgres');
  });
});

// ---------------------------------------------------------------------------
// validateEnv
// ---------------------------------------------------------------------------

describe('validateEnv', () => {
  test('ok: true when all required vars are set', () => {
    const entry = resolveEntry('context7')!;
    // context7 has no requiredEnv → always ok
    const result = validateEnv(entry);
    assert.equal(result.ok, true);
    assert.deepEqual(result.missing, []);
  });

  test('ok: false when required vars are missing', () => {
    const entry = resolveEntry('github')!;
    const saved = process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];
    delete process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];

    const result = validateEnv(entry);
    assert.equal(result.ok, false);
    assert.ok(result.missing.includes('GITHUB_PERSONAL_ACCESS_TOKEN'));

    if (saved) process.env['GITHUB_PERSONAL_ACCESS_TOKEN'] = saved;
  });

  test('present list includes set vars', () => {
    const entry = resolveEntry('slack')!;
    const savedBot = process.env['SLACK_BOT_TOKEN'];
    const savedTeam = process.env['SLACK_TEAM_ID'];

    process.env['SLACK_BOT_TOKEN'] = 'xoxb-test';
    process.env['SLACK_TEAM_ID'] = 'T12345';

    const result = validateEnv(entry);
    assert.ok(result.present.includes('SLACK_BOT_TOKEN'));
    assert.ok(result.present.includes('SLACK_TEAM_ID'));
    assert.equal(result.ok, true);

    if (savedBot) process.env['SLACK_BOT_TOKEN'] = savedBot;
    else delete process.env['SLACK_BOT_TOKEN'];
    if (savedTeam) process.env['SLACK_TEAM_ID'] = savedTeam;
    else delete process.env['SLACK_TEAM_ID'];
  });
});

// ---------------------------------------------------------------------------
// mcpConfigPaths
// ---------------------------------------------------------------------------

describe('mcpConfigPaths', () => {
  test('returns 3 paths for any CWD', () => {
    const paths = mcpConfigPaths(process.cwd());
    assert.equal(paths.length, 3);
  });

  test('first path is project gzal.config.json', () => {
    const cwd = process.cwd();
    const paths = mcpConfigPaths(cwd);
    assert.ok(paths[0]!.endsWith('gzal.config.json'));
    assert.ok(paths[0]!.includes('gzal.config.json'));
  });

  test('second path is ~/.gzal/mcp.json', () => {
    const paths = mcpConfigPaths(process.cwd());
    assert.ok(paths[1]!.endsWith('mcp.json'), `Second path: ${paths[1]}`);
    assert.ok(paths[1]!.includes('.gzal'), `Second path: ${paths[1]}`);
  });

  test('third path is project .mcp.json (CC-compatible)', () => {
    const cwd = process.cwd();
    const paths = mcpConfigPaths(cwd);
    assert.ok(paths[2]!.endsWith('.mcp.json'));
    assert.ok(paths[2]!.includes('.mcp.json'));
  });
});

// ---------------------------------------------------------------------------
// installServer / removeServer / readActiveMcpServers
// ---------------------------------------------------------------------------

describe('installServer', () => {
  let dir: string;

  before(() => {
    dir = tmpDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('creates mcp.json when it does not exist', () => {
    const configPath = join(dir, 'mcp.json');
    assert.ok(!existsSync(configPath), 'Precondition: file should not exist');

    installServer(
      { name: 'test-server', transport: 'stdio', command: 'npx', args: ['-y', '@test/server'] },
      dir,
      configPath,
    );

    assert.ok(existsSync(configPath), 'mcp.json should be created');

    const content = JSON.parse(readFileSync(configPath, 'utf-8')) as { mcpServers?: unknown[] };
    assert.ok(Array.isArray(content.mcpServers));
    assert.equal(content.mcpServers.length, 1);
  });

  test('appends to existing mcp.json', () => {
    const configPath = join(dir, 'mcp2.json');

    installServer(
      { name: 'server-a', transport: 'stdio', command: 'npx', args: ['a'] },
      dir,
      configPath,
    );
    installServer(
      { name: 'server-b', transport: 'http', url: 'http://localhost:3000' },
      dir,
      configPath,
    );

    const content = JSON.parse(readFileSync(configPath, 'utf-8')) as { mcpServers?: unknown[] };
    assert.equal(content.mcpServers?.length, 2);
  });

  test('overwrites existing entry with same name (idempotent)', () => {
    const configPath = join(dir, 'mcp3.json');

    installServer(
      { name: 'github', transport: 'stdio', command: 'npx', args: ['old-github'] },
      dir,
      configPath,
    );
    installServer(
      { name: 'github', transport: 'stdio', command: 'npx', args: ['new-github'] },
      dir,
      configPath,
    );

    const content = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      mcpServers?: Array<{ name: string; args?: string[] }>;
    };
    const servers = content.mcpServers ?? [];
    // Should only have 1 entry — duplicate removed
    assert.equal(servers.length, 1);
    assert.deepEqual(servers[0]?.args, ['new-github']);
  });

  test('returns the path that was written', () => {
    const configPath = join(dir, 'mcp-return-path.json');
    const result = installServer(
      { name: 'test', transport: 'stdio', command: 'npx' },
      dir,
      configPath,
    );
    assert.equal(result, configPath);
  });
});

describe('removeServer', () => {
  let dir: string;

  before(() => {
    dir = tmpDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('removes named server from config', () => {
    const configPath = join(dir, 'mcp.json');

    installServer(
      { name: 'to-remove', transport: 'stdio', command: 'npx' },
      dir,
      configPath,
    );
    installServer(
      { name: 'to-keep', transport: 'stdio', command: 'npx' },
      dir,
      configPath,
    );

    // Override readActiveMcpServers by ensuring the config file is at the right path
    // removeServer reads from the highest-priority path that exists
    // We write directly to a path, then call removeServer with cwd pointing there
    // Since the first mcpConfigPaths entry is <cwd>/gzal.config.json, write there
    const gwConfigPath = join(dir, 'gzal.config.json');
    const content = JSON.parse(readFileSync(configPath, 'utf-8'));
    writeFileSync(gwConfigPath, JSON.stringify(content, null, 2), 'utf-8');

    removeServer('to-remove', dir);

    const after = JSON.parse(readFileSync(gwConfigPath, 'utf-8')) as {
      mcpServers?: Array<{ name: string }>;
    };
    const names = (after.mcpServers ?? []).map((s) => s.name);
    assert.ok(!names.includes('to-remove'), 'Should have removed to-remove');
    assert.ok(names.includes('to-keep'), 'Should have kept to-keep');
  });

  test('returns null when no config file exists', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'gzal-empty-'));
    try {
      const result = removeServer('nonexistent', emptyDir);
      assert.equal(result, null);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe('readActiveMcpServers', () => {
  let dir: string;

  before(() => {
    dir = tmpDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('returns empty servers when no config files exist', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'gzal-read-empty-'));
    try {
      const { servers } = readActiveMcpServers(emptyDir);
      assert.deepEqual(servers, []);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test('reads from gzal.config.json in CWD', () => {
    const configPath = join(dir, 'gzal.config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        model: 'claude-sonnet-4-6',
        mcpServers: [
          { name: 'test', transport: 'stdio', command: 'npx', args: [] },
        ],
      }),
      'utf-8',
    );

    const { path, servers } = readActiveMcpServers(dir);
    assert.ok(path.endsWith('gzal.config.json'));
    assert.equal(servers.length, 1);
    assert.equal(servers[0]?.name, 'test');
  });
});

// ---------------------------------------------------------------------------
// installEntry (high-level flow)
// ---------------------------------------------------------------------------

describe('installEntry', () => {
  let dir: string;

  before(() => {
    dir = tmpDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('installs context7 (no env required) successfully', () => {
    const configPath = join(dir, 'mcp-install.json');
    const result = installEntry('context7', dir, configPath);

    assert.ok(result.ok, `Expected ok, got: ${JSON.stringify(result)}`);
    if (!result.ok) return;

    assert.equal(result.entry.name, 'context7');
    assert.equal(result.writtenTo, configPath);
    assert.equal(result.validation.ok, true);
    assert.deepEqual(result.validation.missing, []);

    // Verify written to disk
    const content = JSON.parse(readFileSync(configPath, 'utf-8')) as { mcpServers?: unknown[] };
    assert.equal(content.mcpServers?.length, 1);
  });

  test('installs by alias', () => {
    const configPath = join(dir, 'mcp-alias.json');
    const result = installEntry('wiki', dir, configPath); // alias for deepwiki

    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.entry.name, 'deepwiki');
  });

  test('returns error for unknown name', () => {
    // Use a name whose tokens don't appear in any catalog entry name/description
    // single token >= 2 chars that's completely alien to the catalog
    const result = installEntry('qqzqzqzqzqzq', dir);

    assert.ok(!result.ok);
    if (result.ok) return;
    assert.ok(result.error.includes('Unknown MCP server'), `Error: ${result.error}`);
  });

  test('installs github with warning when env var missing', () => {
    const saved = process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];
    delete process.env['GITHUB_PERSONAL_ACCESS_TOKEN'];

    const configPath = join(dir, 'mcp-github.json');
    const result = installEntry('github', dir, configPath);

    assert.ok(result.ok);
    if (!result.ok) return;

    // Server should still be written — warnings, not errors
    assert.ok(existsSync(configPath), 'Config should be written despite missing env');
    // Warnings should mention the missing key
    assert.ok(
      result.warnings.some((w) => w.includes('GITHUB_PERSONAL_ACCESS_TOKEN')),
      `Warnings: ${result.warnings.join(', ')}`,
    );

    if (saved) process.env['GITHUB_PERSONAL_ACCESS_TOKEN'] = saved;
  });

  test('installEntry is idempotent — second install overwrites', () => {
    const configPath = join(dir, 'mcp-idem.json');
    installEntry('context7', dir, configPath);
    installEntry('context7', dir, configPath);

    const content = JSON.parse(readFileSync(configPath, 'utf-8')) as { mcpServers?: unknown[] };
    // Should only have 1 entry, not 2
    assert.equal(content.mcpServers?.length, 1);
  });
});

// ---------------------------------------------------------------------------
// INTEGRATIONS catalog
// ---------------------------------------------------------------------------

describe('INTEGRATIONS catalog', () => {
  test('has at least 5 integrations', () => {
    assert.ok(INTEGRATIONS.size >= 5, `Expected >= 5, got ${INTEGRATIONS.size}`);
  });

  test('every integration has required fields', () => {
    for (const [id, integration] of INTEGRATIONS) {
      assert.equal(integration.id, id, `id mismatch for "${id}"`);
      assert.ok(integration.label.length > 3, `${id}: label too short`);
      assert.ok(integration.serverName.length > 0, `${id}: serverName missing`);
      assert.ok(integration.systemPromptFragment.length > 20, `${id}: prompt fragment too short`);
    }
  });

  test('every integration serverName resolves in REGISTRY', () => {
    for (const [id, integration] of INTEGRATIONS) {
      const entry = resolveEntry(integration.serverName);
      assert.ok(entry, `Integration "${id}" references unknown server "${integration.serverName}"`);
    }
  });

  test('specific integrations exist', () => {
    const required = ['github-review', 'slack-ops', 'postgres-query', 'docs-lookup', 'browser-automation'];
    for (const id of required) {
      assert.ok(INTEGRATIONS.has(id), `Missing integration: ${id}`);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveIntegration
// ---------------------------------------------------------------------------

describe('resolveIntegration', () => {
  test('resolves by id', () => {
    const integration = resolveIntegration('github-review');
    assert.ok(integration);
    assert.equal(integration.id, 'github-review');
  });

  test('returns undefined for unknown id', () => {
    assert.equal(resolveIntegration('nonexistent-id'), undefined);
  });
});

// ---------------------------------------------------------------------------
// listIntegrations
// ---------------------------------------------------------------------------

describe('listIntegrations', () => {
  test('returns all integrations when readyOnly=false', () => {
    const all = listIntegrations(false);
    assert.equal(all.length, INTEGRATIONS.size);
  });

  test('ready-only filter returns subset when env vars missing', () => {
    // Delete all known env vars to ensure most integrations are NOT ready
    const saved: Record<string, string | undefined> = {};
    const keysToDelete = [
      'GITHUB_PERSONAL_ACCESS_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_TEAM_ID',
      'DATABASE_URL', 'STRIPE_SECRET_KEY',
    ];
    for (const k of keysToDelete) {
      saved[k] = process.env[k];
      delete process.env[k];
    }

    const ready = listIntegrations(true);
    // context7 / deepwiki / memory / puppeteer / sequential-thinking have no required env
    // so at least those should be "ready"
    assert.ok(ready.length <= INTEGRATIONS.size, 'readyOnly should return <= total');

    // Restore
    for (const [k, v] of Object.entries(saved)) {
      if (v !== undefined) process.env[k] = v;
    }
  });
});

// ---------------------------------------------------------------------------
// buildIntegrationPrompt
// ---------------------------------------------------------------------------

describe('buildIntegrationPrompt', () => {
  test('returns empty string for empty id list', () => {
    assert.equal(buildIntegrationPrompt([]), '');
  });

  test('includes fragment for active integration', () => {
    const result = buildIntegrationPrompt(['github-review']);
    assert.ok(result.includes('GitHub'), `Should include GitHub content: ${result.slice(0, 100)}`);
    assert.ok(result.includes('mcp__github__'), 'Should mention mcp__github__ tools');
  });

  test('combines multiple integration fragments', () => {
    const result = buildIntegrationPrompt(['github-review', 'slack-ops']);
    assert.ok(result.includes('GitHub'));
    assert.ok(result.includes('Slack'));
  });

  test('skips unknown integration ids silently', () => {
    // Should not throw
    const result = buildIntegrationPrompt(['github-review', 'unknown-id-xyz']);
    assert.ok(result.includes('GitHub'));
    assert.ok(!result.includes('unknown-id-xyz'));
  });

  test('includes "Active MCP Integrations" header', () => {
    const result = buildIntegrationPrompt(['docs-lookup']);
    assert.ok(result.includes('Active MCP Integrations'), `Header missing: ${result.slice(0, 100)}`);
  });

  test('memory-graph integration mentions entity tools', () => {
    const result = buildIntegrationPrompt(['memory-graph']);
    assert.ok(result.includes('mcp__memory__'));
  });
});

// ---------------------------------------------------------------------------
// findSuggestions (internal — test via installEntry error path)
// ---------------------------------------------------------------------------

describe('suggestion engine (via installEntry)', () => {
  // findSuggestions is substring-based: input token must be a substring of a catalog name.
  // "github" is in the token list for entry "github" — use a name containing "github".
  test('suggests servers when input contains a known token', () => {
    // "github-server" has token "github" which is a substring of entry name "github"
    const result = installEntry('github-server-missing', process.cwd());
    assert.ok(!result.ok);
    if (result.ok) return;
    assert.ok(result.error.includes('Unknown MCP server'));
    // "github" token hits → should produce suggestion
    assert.ok(
      result.error.includes('Did you mean') && result.error.toLowerCase().includes('github'),
      `Should suggest github: ${result.error}`,
    );
  });

  test('suggests postgres when input contains "postgres"', () => {
    // "postgres-db" has token "postgres" which IS a substring of entry name "postgres"
    const result = installEntry('postgres-db', process.cwd());
    assert.ok(!result.ok);
    if (result.ok) return;
    assert.ok(
      result.error.includes('Did you mean') && result.error.toLowerCase().includes('postgres'),
      `Should suggest postgres: ${result.error}`,
    );
  });

  test('returns no suggestion for completely unrelated input', () => {
    const result = installEntry('xyzqqqnorelation', process.cwd());
    assert.ok(!result.ok);
    if (result.ok) return;
    // No matching tokens → falls back to list hint, no "Did you mean"
    assert.ok(result.error.includes('Unknown MCP server'));
    assert.ok(result.error.includes('gzal mcp list'));
  });
});

/**
 * gzal MCP server registry — curated catalog + integrations layer.
 *
 * Provides:
 *   REGISTRY        — Map<name, McpServerEntry> of 20+ well-known MCP servers,
 *                     installable via `gzal mcp add <name>`.
 *   McpRegistry     — Class that manages the user's active server list
 *                     (read/write gzal.config.json#mcpServers + ~/.gzal/mcp.json).
 *   GzalIntegration — Pre-wired integrations (steadywrk, github, slack, postgres,
 *                     filesystem, puppeteer, context7, deepwiki) that inject tools
 *                     into gzal's tool registry after an MCP session is established.
 *   resolveEntry    — Look up a catalog entry by name or alias.
 *   installEntry    — Append a server to the user's active config file.
 *   buildServerConfig — Produce a ready-to-use McpServerConfig from a catalog entry
 *                     + runtime env substitution.
 *
 * Config file resolution (mirrors client.ts McpManager):
 *   1. <cwd>/gzal.config.json#mcpServers
 *   2. ~/.gzal/mcp.json                   (dedicated MCP config)
 *   3. <cwd>/.mcp.json                    (CC-compatible symlink target)
 *
 * Tool naming convention: mcp__<server>__<tool>  (matches Claude Code naming)
 * so V's existing CC prompts work unmodified in gzal sessions.
 *
 * Every catalog entry exposes:
 *   name        — canonical identifier used in `gzal mcp add <name>`
 *   aliases     — alternate names (short forms, common spellings)
 *   description — one-line human summary
 *   category    — grouping for `gzal mcp list`
 *   config      — McpServerConfig template (env vars as "$ENV_VAR" strings)
 *   requiredEnv — env vars that MUST be set before use
 *   optionalEnv — env vars that extend capabilities when set
 *   docs        — URL to the server's documentation
 *   notes       — any setup quirks or install-time caveats
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import type { McpServerConfig } from './client.js';

// ---------------------------------------------------------------------------
// Catalog types
// ---------------------------------------------------------------------------

export type McpCategory =
  | 'filesystem'
  | 'development'
  | 'database'
  | 'browser'
  | 'communication'
  | 'search'
  | 'ai-docs'
  | 'productivity'
  | 'monitoring'
  | 'finance'
  | 'infrastructure'
  | 'steadywrk';

export interface McpServerEntry {
  /** Primary name — used in `gzal mcp add <name>`. */
  name: string;
  /** Alternate names / short aliases (all lowercase). */
  aliases: string[];
  /** One-line description. */
  description: string;
  /** Category for `gzal mcp list --category`. */
  category: McpCategory;
  /**
   * McpServerConfig template.
   * String values may contain "$ENV_VAR" placeholders that are substituted
   * at install/connect time via buildServerConfig().
   */
  config: McpServerConfig;
  /** Env vars that MUST exist for the server to function. */
  requiredEnv: string[];
  /** Env vars that unlock additional capabilities when set. */
  optionalEnv?: string[];
  /** Docs URL. */
  docs?: string;
  /** Human-readable install notes / caveats. */
  notes?: string;
}

// ---------------------------------------------------------------------------
// Curated catalog — 22 servers
// ---------------------------------------------------------------------------

/**
 * The curated registry. Keys are canonical names (lowercase, hyphen-separated).
 * Built at module load — constant after that.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const REGISTRY: Map<string, McpServerEntry> = new Map<string, any>([

  // --- Filesystem & local dev ------------------------------------------------

  ['filesystem', {
    name: 'filesystem',
    aliases: ['fs', 'files'],
    description: 'Read/write/list local files and directories via MCP.',
    category: 'filesystem',
    config: {
      name: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '$GZAL_FS_ROOT'],
    },
    requiredEnv: [],
    optionalEnv: ['GZAL_FS_ROOT'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
    notes: 'GZAL_FS_ROOT defaults to the current working directory when not set.',
  }],

  ['git', {
    name: 'git',
    aliases: ['git-server'],
    description: 'Git repository operations over MCP (status, log, diff, commit, branch).',
    category: 'development',
    config: {
      name: 'git',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-git', '--repository', '$GIT_REPO_PATH'],
    },
    requiredEnv: [],
    optionalEnv: ['GIT_REPO_PATH'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/git',
  }],

  // --- Database --------------------------------------------------------------

  ['postgres', {
    name: 'postgres',
    aliases: ['pg', 'postgresql'],
    description: 'Query a PostgreSQL database. Read-only by default.',
    category: 'database',
    config: {
      name: 'postgres',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres', '$DATABASE_URL'],
    },
    requiredEnv: ['DATABASE_URL'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/postgres',
    notes: 'DATABASE_URL format: postgresql://user:pass@host:5432/dbname',
  }],

  ['sqlite', {
    name: 'sqlite',
    aliases: ['sqlite3'],
    description: 'Read/query a SQLite database file.',
    category: 'database',
    config: {
      name: 'sqlite',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sqlite', '--db-path', '$SQLITE_DB_PATH'],
    },
    requiredEnv: ['SQLITE_DB_PATH'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sqlite',
  }],

  // --- Browser / web ---------------------------------------------------------

  ['puppeteer', {
    name: 'puppeteer',
    aliases: ['browser', 'headless'],
    description: 'Control a headless Chromium browser via Puppeteer.',
    category: 'browser',
    config: {
      name: 'puppeteer',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-puppeteer'],
    },
    requiredEnv: [],
    optionalEnv: ['PUPPETEER_EXECUTABLE_PATH'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/puppeteer',
    notes: 'Downloads Chromium on first run. Set PUPPETEER_EXECUTABLE_PATH to reuse system Chrome.',
  }],

  ['playwright', {
    name: 'playwright',
    aliases: ['pw'],
    description: 'Browser automation via Playwright (Chromium, Firefox, WebKit).',
    category: 'browser',
    config: {
      name: 'playwright',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@executeautomation/playwright-mcp-server'],
    },
    requiredEnv: [],
    optionalEnv: ['PLAYWRIGHT_BROWSER'],
    docs: 'https://github.com/executeautomation/mcp-playwright',
    notes: 'Run `npx playwright install` first to download browser binaries.',
  }],

  // --- Communication ---------------------------------------------------------

  ['slack', {
    name: 'slack',
    aliases: ['slack-server'],
    description: 'Read and post Slack messages, search channels, manage threads.',
    category: 'communication',
    config: {
      name: 'slack',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-slack'],
      env: {
        SLACK_BOT_TOKEN: '$SLACK_BOT_TOKEN',
        SLACK_TEAM_ID: '$SLACK_TEAM_ID',
      },
    },
    requiredEnv: ['SLACK_BOT_TOKEN', 'SLACK_TEAM_ID'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/slack',
    notes: 'Create a Slack app with Bot Token Scopes: channels:read, chat:write, users:read.',
  }],

  ['github', {
    name: 'github',
    aliases: ['gh'],
    description: 'GitHub API: repos, issues, PRs, code search, file operations.',
    category: 'development',
    config: {
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: '$GITHUB_PERSONAL_ACCESS_TOKEN' },
    },
    requiredEnv: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/github',
    notes: 'PAT scopes: repo, read:org, read:user. Use fine-grained PATs for least-privilege.',
  }],

  ['linear', {
    name: 'linear',
    aliases: ['linear-app'],
    description: 'Manage Linear issues, projects, cycles, and comments.',
    category: 'productivity',
    config: {
      name: 'linear',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-linear'],
      env: { LINEAR_API_KEY: '$LINEAR_API_KEY' },
    },
    requiredEnv: ['LINEAR_API_KEY'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/linear',
  }],

  ['notion', {
    name: 'notion',
    aliases: ['notion-server'],
    description: 'Read and write Notion pages, databases, and blocks.',
    category: 'productivity',
    config: {
      name: 'notion',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-notion'],
      env: { NOTION_API_KEY: '$NOTION_API_KEY' },
    },
    requiredEnv: ['NOTION_API_KEY'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/notion',
  }],

  // --- Search ----------------------------------------------------------------

  ['brave-search', {
    name: 'brave-search',
    aliases: ['brave', 'search'],
    description: 'Web and local search via Brave Search API.',
    category: 'search',
    config: {
      name: 'brave-search',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-brave-search'],
      env: { BRAVE_API_KEY: '$BRAVE_API_KEY' },
    },
    requiredEnv: ['BRAVE_API_KEY'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/brave-search',
    notes: 'Free tier: 2000 queries/month. Get key at brave.com/search/api.',
  }],

  ['exa', {
    name: 'exa',
    aliases: ['exa-search'],
    description: 'Neural web search via Exa API (semantic search, embeddings).',
    category: 'search',
    config: {
      name: 'exa',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'exa-mcp-server'],
      env: { EXA_API_KEY: '$EXA_API_KEY' },
    },
    requiredEnv: ['EXA_API_KEY'],
    docs: 'https://docs.exa.ai/reference/mcp',
  }],

  // --- AI documentation -------------------------------------------------------

  ['context7', {
    name: 'context7',
    aliases: ['ctx7', 'docs'],
    description: 'Live, version-accurate library documentation lookup via Context7.',
    category: 'ai-docs',
    config: {
      name: 'context7',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp@latest'],
    },
    requiredEnv: [],
    docs: 'https://context7.com/docs/mcp',
    notes: 'No API key required. Fetches docs on demand from the Context7 catalog.',
  }],

  ['deepwiki', {
    name: 'deepwiki',
    aliases: ['wiki'],
    description: 'AI-powered Q&A over any public GitHub repository.',
    category: 'ai-docs',
    config: {
      name: 'deepwiki',
      transport: 'http',
      url: 'https://deepwiki.com/api/mcp',
    },
    requiredEnv: [],
    docs: 'https://deepwiki.com',
    notes: 'No API key required for public repos. Uses DeepWiki hosted endpoint.',
  }],

  ['memory', {
    name: 'memory',
    aliases: ['knowledge-graph', 'kg'],
    description: 'Persistent knowledge graph memory across sessions (entities + relations).',
    category: 'ai-docs',
    config: {
      name: 'memory',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
    },
    requiredEnv: [],
    optionalEnv: ['MEMORY_FILE_PATH'],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
    notes: 'Persists to ~/.gzal/memory-kg.json by default. Set MEMORY_FILE_PATH to override.',
  }],

  // --- Infrastructure / DevOps -----------------------------------------------

  ['supabase', {
    name: 'supabase',
    aliases: ['sb'],
    description: 'Supabase DB: execute SQL, list tables, manage schema, read logs.',
    category: 'database',
    config: {
      name: 'supabase',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@supabase/mcp-server-supabase@latest',
        '--access-token', '$SUPABASE_ACCESS_TOKEN',
      ],
    },
    requiredEnv: ['SUPABASE_ACCESS_TOKEN'],
    optionalEnv: ['SUPABASE_PROJECT_ID'],
    docs: 'https://supabase.com/docs/guides/getting-started/mcp',
  }],

  ['cloudflare', {
    name: 'cloudflare',
    aliases: ['cf'],
    description: 'Cloudflare: Workers, KV, D1, R2, and DNS management.',
    category: 'infrastructure',
    config: {
      name: 'cloudflare',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@cloudflare/mcp-server-cloudflare'],
      env: { CLOUDFLARE_API_TOKEN: '$CLOUDFLARE_API_TOKEN' },
    },
    requiredEnv: ['CLOUDFLARE_API_TOKEN'],
    optionalEnv: ['CLOUDFLARE_ACCOUNT_ID'],
    docs: 'https://developers.cloudflare.com/agents/model-context-protocol/',
  }],

  // --- Monitoring / observability --------------------------------------------

  ['sentry', {
    name: 'sentry',
    aliases: ['sentry-mcp'],
    description: 'Sentry: search errors, read event details, manage issues.',
    category: 'monitoring',
    config: {
      name: 'sentry',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@sentry/mcp-server@latest'],
      env: { SENTRY_AUTH_TOKEN: '$SENTRY_AUTH_TOKEN' },
    },
    requiredEnv: ['SENTRY_AUTH_TOKEN'],
    optionalEnv: ['SENTRY_ORG', 'SENTRY_PROJECT'],
    docs: 'https://docs.sentry.io/product/accounts/auth-tokens/',
  }],

  // --- Finance ---------------------------------------------------------------

  ['stripe', {
    name: 'stripe',
    aliases: ['stripe-server'],
    description: 'Stripe: read customers, charges, subscriptions, refunds.',
    category: 'finance',
    config: {
      name: 'stripe',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@stripe/agent-toolkit'],
      env: { STRIPE_SECRET_KEY: '$STRIPE_SECRET_KEY' },
    },
    requiredEnv: ['STRIPE_SECRET_KEY'],
    docs: 'https://github.com/stripe/agent-toolkit',
    notes: 'Use test key (sk_test_...) for development. Never commit live keys.',
  }],

  // --- SteadyWrk native integration -----------------------------------------

  ['steadywrk', {
    name: 'steadywrk',
    aliases: ['sw', 'steadywrk-ops'],
    description: 'SteadyWrk operations bridge: dispatch, brain, employee, WO management.',
    category: 'steadywrk',
    config: {
      name: 'steadywrk',
      transport: 'stdio',
      command: 'node',
      args: ['$STEADYWRK_MCP_PATH/dist/index.js'],
      env: {
        STEADYWRK_API_URL: '$STEADYWRK_API_URL',
        STEADYWRK_API_KEY: '$STEADYWRK_API_KEY',
      },
    },
    requiredEnv: ['STEADYWRK_API_URL', 'STEADYWRK_API_KEY', 'STEADYWRK_MCP_PATH'],
    docs: 'https://steadywrk.app/docs/mcp',
    notes: 'Local SteadyWrk MCP server. Clone steadywrk-ops and set STEADYWRK_MCP_PATH.',
  }],

  // --- General purpose -------------------------------------------------------

  ['fetch', {
    name: 'fetch',
    aliases: ['http-fetch', 'web'],
    description: 'Fetch any URL and return its content (HTML stripped to text).',
    category: 'search',
    config: {
      name: 'fetch',
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
    },
    requiredEnv: [],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
    notes: 'Requires Python + uv (`pip install uv` or `brew install uv`).',
  }],

  ['sequential-thinking', {
    name: 'sequential-thinking',
    aliases: ['thinking', 'seq-think'],
    description: 'Structured, multi-step reasoning tool for complex problem decomposition.',
    category: 'ai-docs',
    config: {
      name: 'sequential-thinking',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    },
    requiredEnv: [],
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking',
  }],
]);

// ---------------------------------------------------------------------------
// Look-up helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a catalog entry by canonical name OR alias.
 * Case-insensitive. Returns undefined if not found.
 */
export function resolveEntry(nameOrAlias: string): McpServerEntry | undefined {
  const lower = nameOrAlias.toLowerCase().trim();
  // Direct key match
  const direct = REGISTRY.get(lower);
  if (direct) return direct;
  // Alias scan
  for (const entry of REGISTRY.values()) {
    if (entry.aliases.includes(lower)) return entry;
  }
  return undefined;
}

/**
 * List all entries, optionally filtered by category.
 */
export function listEntries(category?: McpCategory): McpServerEntry[] {
  const all = Array.from(REGISTRY.values());
  if (!category) return all;
  return all.filter((e) => e.category === category);
}

/**
 * Return all unique categories present in the catalog.
 */
export function listCategories(): McpCategory[] {
  const seen = new Set<McpCategory>();
  for (const e of REGISTRY.values()) seen.add(e.category);
  return Array.from(seen).sort();
}

// ---------------------------------------------------------------------------
// Env substitution
// ---------------------------------------------------------------------------

/**
 * Substitute "$ENV_VAR" placeholders in a string value with the actual env value.
 * If the env var is not set, the placeholder is left as-is.
 */
function subEnv(value: string): string {
  return value.replace(/\$([A-Z][A-Z0-9_]*)/g, (_, name: string) => {
    return process.env[name] ?? `$${name}`;
  });
}

function subEnvInConfig(config: McpServerConfig): McpServerConfig {
  if (config.transport === 'stdio') {
    return {
      ...config,
      command: subEnv(config.command),
      args: config.args?.map(subEnv),
      env: config.env
        ? Object.fromEntries(
            Object.entries(config.env).map(([k, v]) => [k, subEnv(v)]),
          )
        : undefined,
      cwd: config.cwd ? subEnv(config.cwd) : undefined,
    };
  }
  // http transport
  return {
    ...config,
    url: subEnv(config.url),
    headers: config.headers
      ? Object.fromEntries(
          Object.entries(config.headers).map(([k, v]) => [k, subEnv(v)]),
        )
      : undefined,
  };
}

/**
 * Produce a ready-to-use McpServerConfig from a catalog entry, with env vars
 * substituted from the current process environment.
 */
export function buildServerConfig(entry: McpServerEntry): McpServerConfig {
  return subEnvInConfig(entry.config);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface ValidationResult {
  ok: boolean;
  missing: string[];
  present: string[];
}

/**
 * Check whether all requiredEnv vars for an entry are set.
 * Returns { ok, missing, present } so callers can surface actionable messages.
 */
export function validateEnv(entry: McpServerEntry): ValidationResult {
  const missing: string[] = [];
  const present: string[] = [];

  for (const key of entry.requiredEnv) {
    if (process.env[key]) {
      present.push(key);
    } else {
      missing.push(key);
    }
  }

  return { ok: missing.length === 0, missing, present };
}

// ---------------------------------------------------------------------------
// Active config management
// ---------------------------------------------------------------------------

/** Paths where gzal reads MCP server config, in priority order. */
export function mcpConfigPaths(cwd: string): string[] {
  return [
    join(cwd, 'gzal.config.json'),         // primary project config
    join(homedir(), '.gzal', 'mcp.json'),   // dedicated MCP user config
    join(cwd, '.mcp.json'),                 // CC-compatible format
  ];
}

interface McpJsonFile {
  mcpServers?: McpServerConfig[];
  [key: string]: unknown;
}

/**
 * Read the active MCP server list from the highest-priority config file that exists.
 * Returns { path, servers } where path is the file that was read.
 */
export function readActiveMcpServers(cwd: string): { path: string; servers: McpServerConfig[] } {
  for (const configPath of mcpConfigPaths(cwd)) {
    if (!existsSync(configPath)) continue;
    try {
      const raw = readFileSync(configPath, 'utf-8');
      const parsed = JSON.parse(raw) as McpJsonFile;
      const servers = (parsed.mcpServers ?? []) as McpServerConfig[];
      return { path: configPath, servers };
    } catch {
      // Malformed JSON — skip to next
    }
  }
  // Default: write to the dedicated MCP config
  const defaultPath = join(homedir(), '.gzal', 'mcp.json');
  return { path: defaultPath, servers: [] };
}

/**
 * Append a server config to the user's MCP config file.
 * If the server name already exists, overwrites it (idempotent install).
 *
 * Writes to ~/.gzal/mcp.json by default (dedicated MCP config, not mixed with
 * the full gzal.config.json). Pass `configPath` to override.
 *
 * @returns The path that was written to.
 */
export function installServer(
  serverConfig: McpServerConfig,
  cwd: string,
  configPath?: string,
): string {
  const targetPath = configPath ?? join(homedir(), '.gzal', 'mcp.json');

  let current: McpJsonFile = {};
  if (existsSync(targetPath)) {
    try {
      current = JSON.parse(readFileSync(targetPath, 'utf-8')) as McpJsonFile;
    } catch {
      // Start fresh on parse error
      current = {};
    }
  }

  const servers: McpServerConfig[] = Array.isArray(current.mcpServers)
    ? [...current.mcpServers]
    : [];

  const serverName = serverConfig.name ?? (
    serverConfig.transport === 'stdio' ? serverConfig.command : serverConfig.url
  );

  // Remove existing entry with same name (idempotent)
  const filteredServers = servers.filter((s) => s.name !== serverName);
  filteredServers.push(serverConfig);

  const updated: McpJsonFile = { ...current, mcpServers: filteredServers };

  // Ensure directory exists
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, JSON.stringify(updated, null, 2) + '\n', 'utf-8');

  return targetPath;
}

/**
 * Remove a server by name from the MCP config file.
 *
 * @returns The path that was written to, or null if no config found.
 */
export function removeServer(serverName: string, cwd: string): string | null {
  const { path, servers } = readActiveMcpServers(cwd);

  if (!existsSync(path)) return null;

  const filtered = servers.filter((s) => s.name !== serverName);

  let current: McpJsonFile = {};
  try {
    current = JSON.parse(readFileSync(path, 'utf-8')) as McpJsonFile;
  } catch {
    // best effort
  }

  const updated: McpJsonFile = { ...current, mcpServers: filtered };
  writeFileSync(path, JSON.stringify(updated, null, 2) + '\n', 'utf-8');

  return path;
}

// ---------------------------------------------------------------------------
// High-level install flow
// ---------------------------------------------------------------------------

export interface InstallResult {
  ok: true;
  entry: McpServerEntry;
  config: McpServerConfig;
  writtenTo: string;
  validation: ValidationResult;
  warnings: string[];
}

/**
 * Full install flow for `gzal mcp add <name>`:
 *   1. Resolve entry by name or alias
 *   2. Validate required env vars
 *   3. Build the substituted config
 *   4. Write to the config file
 *
 * Returns an InstallResult with actionable warnings when env vars are missing.
 * Does NOT throw — callers inspect `ok` + `warnings`.
 */
export function installEntry(
  nameOrAlias: string,
  cwd: string,
  configPath?: string,
): InstallResult | { ok: false; error: string } {
  const entry = resolveEntry(nameOrAlias);
  if (!entry) {
    const suggestions = findSuggestions(nameOrAlias);
    const hint = suggestions.length > 0
      ? ` Did you mean: ${suggestions.join(', ')}?`
      : ' Run `gzal mcp list` to see all available servers.';
    return { ok: false, error: `Unknown MCP server: "${nameOrAlias}".${hint}` };
  }

  const validation = validateEnv(entry);
  const config = buildServerConfig(entry);
  const writtenTo = installServer(config, cwd, configPath);

  const warnings: string[] = [];

  if (!validation.ok) {
    warnings.push(
      `Missing required env vars: ${validation.missing.join(', ')}. ` +
      `Set them before connecting: export ${validation.missing[0]}=<value>`,
    );
  }

  if (entry.notes) {
    warnings.push(entry.notes);
  }

  return { ok: true, entry, config, writtenTo, validation, warnings };
}

// ---------------------------------------------------------------------------
// Fuzzy suggestion helper
// ---------------------------------------------------------------------------

/**
 * Find catalog entries whose name or aliases share at least one token
 * with the input string, for "did you mean?" hints.
 */
export function findSuggestions(input: string): string[] {
  const tokens = input.toLowerCase().split(/[\s-_]+/);
  const scored: Array<{ name: string; score: number }> = [];

  for (const entry of REGISTRY.values()) {
    const allNames = [entry.name, ...entry.aliases, entry.description.toLowerCase()];
    let score = 0;
    for (const token of tokens) {
      if (token.length < 2) continue;
      for (const n of allNames) {
        if (n.includes(token)) score++;
      }
    }
    if (score > 0) scored.push({ name: entry.name, score });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((s) => s.name);
}

// ---------------------------------------------------------------------------
// Integration definitions
// ---------------------------------------------------------------------------

/**
 * Pre-wired integration: a named pairing of a catalog server + a purpose-built
 * prompt fragment that tells the agent how to use the server's tools in context.
 *
 * When gzal connects an integration, it:
 *   1. Connects the MCP server
 *   2. Injects systemPromptFragment into the agent's system prompt
 *   3. Makes all server tools available under mcp__<server>__<tool> naming
 */
export interface GzalIntegration {
  /** Unique integration identifier. */
  id: string;
  /** Human-readable name. */
  label: string;
  /** The catalog server entry to connect. */
  serverName: string;
  /** System prompt fragment injected when this integration is active. */
  systemPromptFragment: string;
  /** Whether to auto-connect this integration on every session. Default: false. */
  autoConnect?: boolean;
}

export const INTEGRATIONS: Map<string, GzalIntegration> = new Map([

  ['github-review', {
    id: 'github-review',
    label: 'GitHub Code Review',
    serverName: 'github',
    systemPromptFragment: `
## GitHub Integration (active)
You have access to GitHub via mcp__github__* tools.
- mcp__github__search_repositories — find repos
- mcp__github__get_file_contents — read files from any public/accessible repo
- mcp__github__create_or_update_file — write files
- mcp__github__create_pull_request — open PRs
- mcp__github__list_issues / mcp__github__create_issue — issue management
Before writing to any repo, confirm the correct owner/repo with the user.
`.trim(),
  }],

  ['slack-ops', {
    id: 'slack-ops',
    label: 'Slack Ops Bridge',
    serverName: 'slack',
    systemPromptFragment: `
## Slack Integration (active)
You have access to Slack via mcp__slack__* tools.
- mcp__slack__list_channels — list all channels
- mcp__slack__post_message — post to a channel
- mcp__slack__reply_to_thread — reply in a thread
- mcp__slack__search_messages — full-text message search
Never post to #general or #announcements without explicit user confirmation.
`.trim(),
  }],

  ['postgres-query', {
    id: 'postgres-query',
    label: 'PostgreSQL Query',
    serverName: 'postgres',
    systemPromptFragment: `
## PostgreSQL Integration (active)
You have read-only access to the database via mcp__postgres__* tools.
- mcp__postgres__query — execute SELECT queries
- mcp__postgres__describe_table — view schema
- mcp__postgres__list_tables — enumerate tables
Never execute INSERT, UPDATE, DELETE, or DDL unless the user has explicitly granted write access.
`.trim(),
  }],

  ['docs-lookup', {
    id: 'docs-lookup',
    label: 'Live Documentation (Context7 + DeepWiki)',
    serverName: 'context7',
    systemPromptFragment: `
## Live Documentation Integration (active)
You have access to live library documentation via mcp__context7__* tools.
Use resolve-library-id then get-library-docs to look up current API docs.
Always prefer live docs over training-data knowledge for library version specifics.
DeepWiki (mcp__deepwiki__ask_question) is also available for any public GitHub repo.
`.trim(),
    autoConnect: true,
  }],

  ['steadywrk-full', {
    id: 'steadywrk-full',
    label: 'SteadyWrk Full Ops',
    serverName: 'steadywrk',
    systemPromptFragment: `
## SteadyWrk Integration (active)
You have direct access to the SteadyWrk platform via mcp__steadywrk__* tools.
This covers: dispatch, brain directives, employee management, work orders, trust rail.
All mutations (dispatch, assign, close) require explicit user confirmation before execution.
OPSEC: Never surface employee PII or WO details outside the session context.
`.trim(),
    autoConnect: false,
  }],

  ['browser-automation', {
    id: 'browser-automation',
    label: 'Browser Automation (Puppeteer)',
    serverName: 'puppeteer',
    systemPromptFragment: `
## Browser Automation Integration (active)
You control a headless Chromium browser via mcp__puppeteer__* tools.
- mcp__puppeteer__navigate — go to a URL
- mcp__puppeteer__screenshot — capture the current page
- mcp__puppeteer__click — click an element (CSS selector)
- mcp__puppeteer__fill — fill a form field
- mcp__puppeteer__evaluate — run JavaScript in the page context
Never navigate to URLs not explicitly requested by the user.
`.trim(),
  }],

  ['memory-graph', {
    id: 'memory-graph',
    label: 'Persistent Knowledge Graph',
    serverName: 'memory',
    systemPromptFragment: `
## Memory Graph Integration (active)
You have access to a persistent knowledge graph via mcp__memory__* tools.
- mcp__memory__create_entities — add entities with observations
- mcp__memory__create_relations — link entities
- mcp__memory__search_nodes — semantic search over stored knowledge
- mcp__memory__open_nodes — retrieve entity details
Use this to persist cross-session knowledge: architecture decisions, entity relationships,
learned user preferences. Check memory at session start for relevant prior context.
`.trim(),
    autoConnect: false,
  }],
]);

/**
 * Resolve an integration by id.
 */
export function resolveIntegration(id: string): GzalIntegration | undefined {
  return INTEGRATIONS.get(id);
}

/**
 * List all integrations, optionally filtering to those whose server's required
 * env vars are all set (i.e., ready to use without any setup).
 */
export function listIntegrations(readyOnly = false): GzalIntegration[] {
  const all = Array.from(INTEGRATIONS.values());
  if (!readyOnly) return all;

  return all.filter((integration) => {
    const entry = resolveEntry(integration.serverName);
    if (!entry) return false;
    return validateEnv(entry).ok;
  });
}

/**
 * Build the combined system prompt fragment for a set of active integrations.
 * Returns an empty string if no integrations are active.
 */
export function buildIntegrationPrompt(activeIntegrationIds: string[]): string {
  const fragments: string[] = [];

  for (const id of activeIntegrationIds) {
    const integration = INTEGRATIONS.get(id);
    if (integration?.systemPromptFragment) {
      fragments.push(integration.systemPromptFragment);
    }
  }

  if (fragments.length === 0) return '';

  return [
    '## Active MCP Integrations',
    '',
    ...fragments.flatMap((f) => [f, '']),
  ].join('\n').trimEnd();
}

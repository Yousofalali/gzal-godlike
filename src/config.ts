/**
 * gzal config loader.
 * Priority: gzal.config.json (CWD) → ~/.gzal/config.json → env overrides → defaults.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import type { ProviderConfig, RouterConfig, TaskTier } from './types.js';
import type { McpServerConfig } from './mcp/client.js';

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULTS: GzalConfig = {
  model: 'claude-sonnet-4-6',
  provider: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  maxIterations: 20,
  maxBudgetUsd: 5.0,
  completionToken: 'COMPLETE',
  promptFile: 'PROMPT.md',
  planFile: 'plan.md',
  activityFile: 'activity.md',
  allowedTools: [
    'Read',
    'Write',
    'Edit',
    'Bash(npm run *)',
    'Bash(git diff *)',
    'Bash(git status)',
    'Glob',
    'Grep',
  ],
  structuredOutput: false,
  modelFallback: true,
  taskTier: 'implement',
  verbose: false,
  dryRun: false,
  enableLogicizer: false,
  router: {
    tiers: {
      architecture: [
        { provider: 'anthropic', model: 'claude-opus-4-8', maxTokens: 8192 },
        { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
      ],
      implement: [
        { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
        { provider: 'anthropic', model: 'claude-haiku-4-5', maxTokens: 4096 },
      ],
      guard: [
        { provider: 'anthropic', model: 'claude-haiku-4-5', maxTokens: 2048 },
      ],
      research: [
        { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
        { provider: 'anthropic', model: 'claude-haiku-4-5', maxTokens: 4096 },
      ],
      auto: [
        { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
      ],
    },
    defaultTier: 'implement',
    autoFallback: true,
    maxFallbacks: 3,
  },
};

// ---------------------------------------------------------------------------
// Extended config type for internal use
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// G7: Zod schema for runtime validation of gzal.config.json
// ---------------------------------------------------------------------------

const ProviderConfigSchema = z.object({
  provider: z.string(),
  model: z.string(),
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  maxTokens: z.number().optional(),
}).passthrough();

const RouterTierEntrySchema = z.object({
  provider: z.string(),
  model: z.string(),
  maxTokens: z.number().optional(),
}).passthrough();

const RouterConfigSchema = z.object({
  tiers: z.record(z.array(RouterTierEntrySchema)).default({}),
  defaultTier: z.string().optional(),
  autoFallback: z.boolean().optional(),
  maxFallbacks: z.number().optional(),
}).passthrough();

const McpServerConfigSchema = z.union([
  z.object({
    transport: z.literal('stdio'),
    command: z.string(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    cwd: z.string().optional(),
    name: z.string().optional(),
  }),
  z.object({
    transport: z.literal('http'),
    url: z.string(),
    headers: z.record(z.string()).optional(),
    timeoutMs: z.number().optional(),
    name: z.string().optional(),
  }),
]);

// ---------------------------------------------------------------------------
// Extended Zod sub-schemas (WaveA+WaveB new modules)
// ---------------------------------------------------------------------------

const GzalTierSchema = z.enum(['free', 'pro', 'max', 'godlike']);

const ZillizConfigSchema = z.object({
  uri: z.string().optional(),
  token: z.string().optional(),
  collection: z.string().default('gzal_memory'),
  dimension: z.number().int().default(1536),
}).passthrough();

const ModeConfigSchema = z.object({
  execution: z.enum(['auto', 'plan', 'act', 'review', 'interactive']).default('auto'),
  signature: z.enum(['silent', 'minimal', 'standard', 'verbose']).default('standard'),
  permission: z.enum(['strict', 'normal', 'permissive']).default('normal'),
  output: z.enum(['compact', 'standard', 'rich']).default('standard'),
  effort: z.enum(['low', 'medium', 'high', 'max']).default('medium'),
}).passthrough();

const ObservabilityConfigSchema = z.object({
  logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'silent']).default('info'),
  logFile: z.string().optional(),
  logRotateDays: z.number().int().default(7),
  crashDir: z.string().optional(),
}).passthrough();

const CacheConfigSchema = z.object({
  ttlHours: z.number().default(24),
  disabled: z.boolean().default(false),
  maxIndexFiles: z.number().int().default(10000),
  cacheDir: z.string().optional(),
}).passthrough();

const HostedConfigSchema = z.object({
  enabled: z.boolean().default(false),
  cloudUrl: z.string().optional(),
  cloudKey: z.string().optional(),
  timeoutMs: z.number().int().default(5000),
}).passthrough();

const McpRegistryConfigSchema = z.object({
  configPath: z.string().optional(),
  autoConnect: z.array(z.string()).default([]),
}).passthrough();

export const GzalConfigSchema = z.object({
  model: z.string().default('claude-sonnet-4-6'),
  provider: ProviderConfigSchema.default({ provider: 'anthropic', model: 'claude-sonnet-4-6' }),
  maxIterations: z.number().int().positive().default(20),
  maxBudgetUsd: z.number().positive().optional(),
  completionToken: z.string().default('COMPLETE'),
  promptFile: z.string().default('PROMPT.md'),
  planFile: z.string().default('plan.md'),
  activityFile: z.string().default('activity.md'),
  sessionDbPath: z.string().optional(),
  packageRoot: z.string().optional(),
  allowedTools: z.array(z.string()).default([]),
  structuredOutput: z.boolean().default(false),
  modelFallback: z.boolean().default(true),
  taskTier: z.enum(['architecture', 'implement', 'guard', 'research', 'auto']).default('implement'),
  anthropicApiKey: z.string().optional(),
  openaiApiKey: z.string().optional(),
  cloudWorkerUrl: z.string().optional(),
  dryRun: z.boolean().default(false),
  verbose: z.boolean().default(false),
  enableLogicizer: z.boolean().default(false),
  router: RouterConfigSchema.default({
    tiers: {},
    defaultTier: 'implement',
    autoFallback: true,
    maxFallbacks: 3,
  }),
  mcpServers: z.array(McpServerConfigSchema).optional(),
  serverPort: z.number().int().positive().optional(),
  serverHost: z.string().optional(),
  serverToken: z.string().optional(),
  // --- WaveA+WaveB extended keys ---
  gzalTier: GzalTierSchema.optional(),
  zilliz: ZillizConfigSchema.optional(),
  modes: ModeConfigSchema.optional(),
  observability: ObservabilityConfigSchema.optional(),
  cache: CacheConfigSchema.optional(),
  hosted: HostedConfigSchema.optional(),
  mcpRegistry: McpRegistryConfigSchema.optional(),
});

export type GzalConfigInput = z.input<typeof GzalConfigSchema>;

export interface GzalConfig {
  model: string;
  provider: ProviderConfig;
  maxIterations: number;
  maxBudgetUsd?: number;
  completionToken: string;
  promptFile: string;
  planFile: string;
  activityFile: string;
  sessionDbPath?: string;
  /** Optional package root override for resolving bundled assets (e.g. the loop-output schema). */
  packageRoot?: string;
  allowedTools: string[];
  structuredOutput: boolean;
  modelFallback: boolean;
  taskTier: TaskTier;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  cloudWorkerUrl?: string;
  dryRun: boolean;
  verbose: boolean;
  enableLogicizer: boolean;
  router: RouterConfig;
  mcpServers?: McpServerConfig[];
  serverPort?: number;
  serverHost?: string;
  serverToken?: string;
  // --- WaveA+WaveB extended keys ---
  gzalTier?: 'free' | 'pro' | 'max' | 'godlike';
  zilliz?: {
    uri?: string;
    token?: string;
    collection?: string;
    dimension?: number;
    [key: string]: unknown;
  };
  modes?: {
    execution?: string;
    signature?: string;
    permission?: string;
    output?: string;
    effort?: string;
    [key: string]: unknown;
  };
  observability?: {
    logLevel?: string;
    logFile?: string;
    logRotateDays?: number;
    crashDir?: string;
    [key: string]: unknown;
  };
  cache?: {
    ttlHours?: number;
    disabled?: boolean;
    maxIndexFiles?: number;
    cacheDir?: string;
    [key: string]: unknown;
  };
  hosted?: {
    enabled?: boolean;
    cloudUrl?: string;
    cloudKey?: string;
    timeoutMs?: number;
    [key: string]: unknown;
  };
  mcpRegistry?: {
    configPath?: string;
    autoConnect?: string[];
    [key: string]: unknown;
  };
}

// ---------------------------------------------------------------------------
// File-based config loaders
// ---------------------------------------------------------------------------

function tryReadJson(filePath: string): Partial<GzalConfig> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    // G7: Zod validation on file config — partial parse (safeParse, not parse)
    const result = GzalConfigSchema.partial().safeParse(parsed);
    if (!result.success) {
      const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      process.stderr.write(`[gzal config] Validation warning in ${filePath}: ${issues}\n`);
      // Return the raw value as-is on validation failure (graceful degradation)
      return parsed as Partial<GzalConfig>;
    }
    return result.data as Partial<GzalConfig>;
  } catch {
    return null;
  }
}

function loadFileConfig(cwd: string): Partial<GzalConfig> {
  // CWD-level config wins over home-level
  const cwdConfig = tryReadJson(join(cwd, 'gzal.config.json'));
  if (cwdConfig) return cwdConfig;

  const homeConfig = tryReadJson(join(homedir(), '.gzal', 'config.json'));
  if (homeConfig) return homeConfig;

  return {};
}

// ---------------------------------------------------------------------------
// Env overrides
// ---------------------------------------------------------------------------

function loadEnvOverrides(): Partial<GzalConfig> {
  const overrides: Partial<GzalConfig> = {};

  const model = process.env['GZAL_MODEL'];
  if (model) {
    overrides.model = model;
    overrides.provider = { provider: 'anthropic', model };
  }

  const maxIter = process.env['GZAL_MAX_ITERATIONS'];
  if (maxIter) overrides.maxIterations = parseInt(maxIter, 10);

  const maxBudget = process.env['GZAL_MAX_BUDGET_USD'];
  if (maxBudget) overrides.maxBudgetUsd = parseFloat(maxBudget);

  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (apiKey) overrides.anthropicApiKey = apiKey;

  const openaiKey = process.env['OPENAI_API_KEY'];
  if (openaiKey) overrides.openaiApiKey = openaiKey;

  const cloudUrl = process.env['GZAL_CLOUD_URL'];
  if (cloudUrl) overrides.cloudWorkerUrl = cloudUrl;

  const completionToken = process.env['GZAL_COMPLETION_TOKEN'];
  if (completionToken) overrides.completionToken = completionToken;

  if (process.env['GZAL_DRY_RUN'] === '1' || process.env['GZAL_DRY_RUN'] === 'true') {
    overrides.dryRun = true;
  }

  if (process.env['GZAL_VERBOSE'] === '1' || process.env['GZAL_VERBOSE'] === 'true') {
    overrides.verbose = true;
  }

  if (process.env['GZAL_ENABLE_LOGICIZER'] === '1' || process.env['GZAL_ENABLE_LOGICIZER'] === 'true') {
    overrides.enableLogicizer = true;
  }

  const serverPort = process.env['GZAL_SERVER_PORT'];
  if (serverPort) overrides.serverPort = parseInt(serverPort, 10);

  const serverHost = process.env['GZAL_SERVER_HOST'];
  if (serverHost) overrides.serverHost = serverHost;

  const serverToken = process.env['GZAL_SERVER_TOKEN'];
  if (serverToken) overrides.serverToken = serverToken;

  const packageRoot = process.env['GZAL_PACKAGE_ROOT'];
  if (packageRoot) overrides.packageRoot = packageRoot;

  return overrides;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Load gzal config for the given CWD.
 * Returns a fully resolved config with all defaults applied.
 */
export function loadConfig(cwd: string = process.cwd()): GzalConfig {
  const fileConfig = loadFileConfig(cwd);
  const envOverrides = loadEnvOverrides();

  const merged: GzalConfig = {
    ...DEFAULTS,
    ...fileConfig,
    ...envOverrides,
  };

  // Sync model into provider if model was overridden
  if (merged.model && merged.provider.model !== merged.model) {
    merged.provider = { ...merged.provider, model: merged.model };
  }

  // Inject API key into provider if set
  if (merged.anthropicApiKey && merged.provider.provider === 'anthropic') {
    merged.provider = { ...merged.provider, apiKey: merged.anthropicApiKey };
  }

  return merged;
}

/**
 * Get model string for a task tier using the router config.
 * Returns primary model for the tier, or falls back to default.
 */
export function modelForTier(config: GzalConfig, tier: TaskTier): string {
  const tierModels = config.router.tiers[tier];
  if (tierModels && tierModels.length > 0 && tierModels[0]) {
    return tierModels[0].model;
  }
  return config.model;
}

/**
 * Get fallback model for a tier at given fallback index.
 * Returns null if no more fallbacks available.
 */
export function fallbackModel(
  config: GzalConfig,
  tier: TaskTier,
  fallbackIndex: number,
): string | null {
  const tierModels = config.router.tiers[tier];
  if (!tierModels) return null;
  const entry = tierModels[fallbackIndex];
  return entry?.model ?? null;
}

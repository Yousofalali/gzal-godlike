/**
 * gzal import — migration moat.
 *
 * Reads config from Claude Code, Cursor, Aider, OpenCode, Continue, Windsurf,
 * and Cline, then emits a GzalImportResult that callers can merge into
 * gzal.config.json / place skill/hook/agent files.
 *
 * CLI: `gzal import <tool>`
 * Wiring line (cli.ts switch):
 *   case 'import': {
 *     const { cmdImport } = await import('./import/index.js');
 *     await cmdImport(positional, flags, cwd);
 *     break;
 *   }
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

// ---------------------------------------------------------------------------
// Output contract — what every importer produces
// ---------------------------------------------------------------------------

export type SupportedTool =
  | 'claude-code'
  | 'cursor'
  | 'aider'
  | 'opencode'
  | 'continue'
  | 'windsurf'
  | 'cline';

export interface ImportedSkill {
  /** Skill name (slug, no spaces). */
  name: string;
  /** Raw markdown content — placed at ~/.gzal/skills/<name>.md */
  content: string;
  /** Where we found it. */
  sourcePath: string;
}

export interface ImportedAgent {
  /** Agent name (slug). */
  name: string;
  content: string;
  sourcePath: string;
}

export interface ImportedHook {
  /** gzal hook event name. */
  event: string;
  /** Matcher string (tool name filter), empty = all tools. */
  matcher: string;
  /** Shell command to run. */
  command: string;
  /** True if the original hook is async / fire-and-forget. */
  async: boolean;
}

export interface ImportedMcpServer {
  name: string;
  /** 'stdio' | 'http' */
  transport: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface ImportedRule {
  /** Rule filename (slug). */
  name: string;
  content: string;
  sourcePath: string;
}

/** Partial gzal.config.json overlay produced by the import. */
export interface GzalConfigOverlay {
  model?: string;
  maxTokens?: number;
  allowedTools?: string[];
  env?: Record<string, string>;
  permissions?: { allow?: string[]; deny?: string[] };
}

export interface GzalImportResult {
  tool: SupportedTool;
  /** Files that were found and read. */
  sourcesFound: string[];
  /** Files that were looked for but absent. */
  sourcesMissing: string[];
  skills: ImportedSkill[];
  agents: ImportedAgent[];
  hooks: ImportedHook[];
  mcpServers: ImportedMcpServer[];
  rules: ImportedRule[];
  configOverlay: GzalConfigOverlay;
  /** Plain-text warnings generated during import. */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readUtf8(p: string): string {
  return readFileSync(p, 'utf-8');
}

function tryRead(p: string): string | null {
  if (!existsSync(p)) return null;
  try {
    return readUtf8(p);
  } catch {
    return null;
  }
}

function parseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Convert a CC hook event name to the closest gzal event name. */
function ccEventToGzal(ccEvent: string): string {
  const map: Record<string, string> = {
    SessionStart: 'sessionStart',
    SessionEnd: 'sessionEnd',
    PreToolUse: 'preToolUse',
    PostToolUse: 'postToolUse',
    PreCompact: 'preCompact',
    UserPromptSubmit: 'preIteration',
    Notification: 'notification',
    Stop: 'stop',
    SubagentStart: 'subagentStart',
    SubagentStop: 'subagentStop',
  };
  return map[ccEvent] ?? ccEvent.charAt(0).toLowerCase() + ccEvent.slice(1);
}

// ---------------------------------------------------------------------------
// Claude Code importer
// ---------------------------------------------------------------------------

interface CcHookEntry {
  matcher?: string;
  hooks?: Array<{ type: string; command?: string; async?: boolean }>;
}

interface CcSettingsJson {
  env?: Record<string, string>;
  permissions?: { allow?: string[]; deny?: string[] };
  /** Each event key maps to an array of hook blocks (each block has matcher + hooks[]). */
  hooks?: Record<string, CcHookEntry[]>;
  mcpServers?: Record<string, unknown>;
}

interface CcMcpJson {
  mcpServers?: Record<string, {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    transport?: string;
    url?: string;
    headers?: Record<string, string>;
  }>;
}

interface CcSkillFrontmatter {
  name?: string;
  description?: string;
  trigger?: string;
}

/** Parse the YAML-lite frontmatter in a CC skill markdown file. */
function parseFrontmatter(content: string): CcSkillFrontmatter {
  const fm: CcSkillFrontmatter = {};
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match || !match[1]) return fm;
  for (const line of match[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1] as keyof CcSkillFrontmatter;
    (fm as Record<string, string>)[key] = kv[2]!.trim();
  }
  return fm;
}

export function importClaudeCode(searchCwd: string = process.cwd()): GzalImportResult {
  const home = homedir();
  const claudeDir = join(home, '.claude');
  const result: GzalImportResult = {
    tool: 'claude-code',
    sourcesFound: [],
    sourcesMissing: [],
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    rules: [],
    configOverlay: {},
    warnings: [],
  };

  // --- settings.json (global) ---
  const settingsPath = join(claudeDir, 'settings.json');
  const settingsRaw = tryRead(settingsPath);
  if (settingsRaw) {
    result.sourcesFound.push(settingsPath);
    const settings = parseJson<CcSettingsJson>(settingsRaw);
    if (settings) {
      if (settings.env) result.configOverlay.env = settings.env;
      if (settings.permissions) result.configOverlay.permissions = settings.permissions;

      // Hooks — CC format: { [EventName]: Array<{ matcher, hooks: [{type, command}] }> }
      if (settings.hooks) {
        for (const [ccEvent, hookBlocks] of Object.entries(settings.hooks)) {
          const gzalEvent = ccEventToGzal(ccEvent);
          // hookBlocks is an array of { matcher, hooks: [...] }
          for (const block of Array.isArray(hookBlocks) ? hookBlocks : [hookBlocks]) {
            if (!block) continue;
            const matcher = (block as CcHookEntry).matcher ?? '';
            for (const h of (block as CcHookEntry).hooks ?? []) {
              if (h.type === 'command' && h.command) {
                result.hooks.push({
                  event: gzalEvent,
                  matcher,
                  command: h.command,
                  async: h.async ?? false,
                });
              }
            }
          }
        }
      }
    }
  } else {
    result.sourcesMissing.push(settingsPath);
  }

  // --- CLAUDE.md (project-level) ---
  const claudeMdPath = join(searchCwd, 'CLAUDE.md');
  const globalClaudeMd = join(claudeDir, 'CLAUDE.md');
  for (const p of [claudeMdPath, globalClaudeMd]) {
    const raw = tryRead(p);
    if (raw) {
      result.sourcesFound.push(p);
      result.rules.push({
        name: p === claudeMdPath ? 'claude-md-project' : 'claude-md-global',
        content: raw,
        sourcePath: p,
      });
    } else {
      result.sourcesMissing.push(p);
    }
  }

  // --- rules/*.md ---
  const rulesDir = join(claudeDir, 'rules');
  if (existsSync(rulesDir)) {
    // readdirSync imported at top
    for (const f of readdirSync(rulesDir)) {
      if (!f.endsWith('.md')) continue;
      const p = join(rulesDir, f);
      const raw = tryRead(p);
      if (raw) {
        result.sourcesFound.push(p);
        result.rules.push({ name: f.replace(/\.md$/, ''), content: raw, sourcePath: p });
      }
    }
  }

  // --- skills/ (both flat .md and subdirectory SKILL.md) ---
  const skillsDir = join(claudeDir, 'skills');
  if (existsSync(skillsDir)) {
    // readdirSync, statSync imported at top
    for (const entry of readdirSync(skillsDir)) {
      const entryPath = join(skillsDir, entry);
      let skillPath: string | null = null;
      let skillName = entry.replace(/\.md$/, '');

      if (entry.endsWith('.md')) {
        skillPath = entryPath;
      } else if (statSync(entryPath).isDirectory()) {
        const nested = join(entryPath, 'SKILL.md');
        if (existsSync(nested)) {
          skillPath = nested;
          skillName = entry;
        }
      }

      if (skillPath) {
        const raw = tryRead(skillPath);
        if (raw) {
          result.sourcesFound.push(skillPath);
          const fm = parseFrontmatter(raw);
          result.skills.push({
            name: fm.name ?? skillName,
            content: raw,
            sourcePath: skillPath,
          });
        }
      }
    }
  }

  // --- agents/ ---
  const agentsDir = join(claudeDir, 'agents');
  if (existsSync(agentsDir)) {
    // readdirSync imported at top
    for (const f of readdirSync(agentsDir)) {
      if (!f.endsWith('.md')) continue;
      const p = join(agentsDir, f);
      const raw = tryRead(p);
      if (raw) {
        result.sourcesFound.push(p);
        result.agents.push({
          name: f.replace(/\.md$/, ''),
          content: raw,
          sourcePath: p,
        });
      }
    }
  }

  // --- .mcp.json (project-level) ---
  const projectMcp = join(searchCwd, '.mcp.json');
  const globalMcp = join(home, '.mcp.json');
  for (const mcpPath of [projectMcp, globalMcp]) {
    const raw = tryRead(mcpPath);
    if (raw) {
      result.sourcesFound.push(mcpPath);
      const mcp = parseJson<CcMcpJson>(raw);
      if (mcp?.mcpServers) {
        for (const [name, cfg] of Object.entries(mcp.mcpServers)) {
          if (!cfg) continue;
          const transport = cfg.transport ?? (cfg.url ? 'http' : 'stdio');
          result.mcpServers.push({
            name,
            transport,
            command: cfg.command,
            args: cfg.args,
            env: cfg.env,
            url: cfg.url,
            headers: cfg.headers,
          });
        }
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Cursor importer
// ---------------------------------------------------------------------------

export function importCursor(searchCwd: string = process.cwd()): GzalImportResult {
  const result: GzalImportResult = {
    tool: 'cursor',
    sourcesFound: [],
    sourcesMissing: [],
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    rules: [],
    configOverlay: {},
    warnings: [],
  };

  // .cursorrules (legacy flat file)
  const cursorRules = join(searchCwd, '.cursorrules');
  const raw = tryRead(cursorRules);
  if (raw) {
    result.sourcesFound.push(cursorRules);
    result.rules.push({ name: 'cursorrules', content: raw, sourcePath: cursorRules });
  } else {
    result.sourcesMissing.push(cursorRules);
  }

  // .cursor/rules/ directory (new format — each file is a named rule)
  const cursorRulesDir = join(searchCwd, '.cursor', 'rules');
  if (existsSync(cursorRulesDir)) {
    // readdirSync imported at top
    for (const f of readdirSync(cursorRulesDir)) {
      if (!f.endsWith('.md') && !f.endsWith('.mdc') && !f.endsWith('.txt')) continue;
      const p = join(cursorRulesDir, f);
      const r = tryRead(p);
      if (r) {
        result.sourcesFound.push(p);
        result.rules.push({
          name: f.replace(/\.(md|mdc|txt)$/, ''),
          content: r,
          sourcePath: p,
        });
      }
    }
  }

  // .cursor/mcp.json
  const mcpPath = join(searchCwd, '.cursor', 'mcp.json');
  const mcpRaw = tryRead(mcpPath);
  if (mcpRaw) {
    result.sourcesFound.push(mcpPath);
    const mcp = parseJson<{ mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string }> }>(mcpRaw);
    if (mcp?.mcpServers) {
      for (const [name, cfg] of Object.entries(mcp.mcpServers)) {
        if (!cfg) continue;
        result.mcpServers.push({
          name,
          transport: cfg.url ? 'http' : 'stdio',
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          url: cfg.url,
        });
      }
    }
  }

  if (result.sourcesFound.length === 0) {
    result.warnings.push('No Cursor config found in ' + searchCwd + '. Expected .cursorrules or .cursor/rules/');
  }

  return result;
}

// ---------------------------------------------------------------------------
// Aider importer
// ---------------------------------------------------------------------------

interface AiderConf {
  model?: string;
  'weak-model'?: string;
  'editor-model'?: string;
  'max-tokens'?: number;
  'read'?: string[];
  'map-tokens'?: number;
  'auto-commits'?: boolean;
  'gitignore'?: boolean;
  'aiderignore'?: string;
  'dark-mode'?: boolean;
  'light-mode'?: boolean;
}

export function importAider(searchCwd: string = process.cwd()): GzalImportResult {
  const result: GzalImportResult = {
    tool: 'aider',
    sourcesFound: [],
    sourcesMissing: [],
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    rules: [],
    configOverlay: {},
    warnings: [],
  };

  // Aider looks for config in: CWD/.aider.conf.yml, ~/.aider.conf.yml
  const home = homedir();
  const candidates = [
    join(searchCwd, '.aider.conf.yml'),
    join(home, '.aider.conf.yml'),
    join(searchCwd, '.aider.model.settings.yml'),
  ];

  let foundYml = false;
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) { result.sourcesMissing.push(p); continue; }
    result.sourcesFound.push(p);
    foundYml = true;

    // Minimal YAML parser — only key: value (no nested, no arrays for now)
    const conf: AiderConf = {};
    for (const line of raw.split('\n')) {
      const kv = line.match(/^([a-z][a-z0-9-]*):\s*(.+)$/);
      if (!kv) continue;
      const k = kv[1] as string;
      const v = kv[2]!.trim();
      if (k === 'model') conf.model = v;
      if (k === 'max-tokens') conf['max-tokens'] = parseInt(v, 10);
    }

    if (conf.model) result.configOverlay.model = conf.model;
    if (conf['max-tokens']) result.configOverlay.maxTokens = conf['max-tokens'];
  }

  // .aider.conf.yml SYSTEM PROMPT sections → rules
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) continue;
    // aider supports read: [path, path] for context files
    for (const line of raw.split('\n')) {
      const m = line.match(/^-\s+(.+\.md)$/);
      if (!m) continue;
      const filePath = resolve(searchCwd, m[1]!.trim());
      const fileRaw = tryRead(filePath);
      if (fileRaw) {
        result.sourcesFound.push(filePath);
        result.rules.push({ name: 'aider-read-' + m[1]!.replace(/\//g, '-').replace(/\.md$/, ''), content: fileRaw, sourcePath: filePath });
      }
    }
  }

  if (!foundYml) {
    result.warnings.push('No Aider config found. Expected .aider.conf.yml in CWD or home.');
  }

  return result;
}

// ---------------------------------------------------------------------------
// OpenCode importer
// ---------------------------------------------------------------------------

interface OpenCodeConfig {
  model?: string;
  provider?: string;
  system?: string;
  rules?: string[];
  tools?: Record<string, boolean>;
  mcp?: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string }>;
}

export function importOpencode(searchCwd: string = process.cwd()): GzalImportResult {
  const result: GzalImportResult = {
    tool: 'opencode',
    sourcesFound: [],
    sourcesMissing: [],
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    rules: [],
    configOverlay: {},
    warnings: [],
  };

  const home = homedir();
  const candidates = [
    join(searchCwd, 'opencode.json'),
    join(searchCwd, '.opencode.json'),
    join(home, '.opencode.json'),
    join(home, '.config', 'opencode', 'config.json'),
  ];

  let found = false;
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) { result.sourcesMissing.push(p); continue; }
    result.sourcesFound.push(p);
    found = true;

    const cfg = parseJson<OpenCodeConfig>(raw);
    if (!cfg) { result.warnings.push(`Could not parse ${p} as JSON`); continue; }

    if (cfg.model) result.configOverlay.model = cfg.model;

    if (cfg.system) {
      result.rules.push({ name: 'opencode-system-prompt', content: cfg.system, sourcePath: p });
    }

    if (cfg.rules) {
      for (const rule of cfg.rules) {
        const rulePath = resolve(searchCwd, rule);
        const ruleRaw = tryRead(rulePath);
        if (ruleRaw) {
          result.sourcesFound.push(rulePath);
          result.rules.push({ name: rule.replace(/\//g, '-').replace(/\.md$/, ''), content: ruleRaw, sourcePath: rulePath });
        }
      }
    }

    if (cfg.mcp) {
      for (const [name, srv] of Object.entries(cfg.mcp)) {
        if (!srv) continue;
        result.mcpServers.push({
          name,
          transport: srv.url ? 'http' : 'stdio',
          command: srv.command,
          args: srv.args,
          env: srv.env,
          url: srv.url,
        });
      }
    }
  }

  if (!found) {
    result.warnings.push('No OpenCode config found. Expected opencode.json or .opencode.json');
  }

  return result;
}

// ---------------------------------------------------------------------------
// Continue importer
// ---------------------------------------------------------------------------

interface ContinueConfig {
  models?: Array<{ model?: string; provider?: string; apiKey?: string; title?: string }>;
  systemMessage?: string;
  contextProviders?: Array<{ name: string; params?: Record<string, unknown> }>;
  mcpServers?: Array<{ name?: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; transport?: string }>;
  rules?: Array<{ name?: string; rule?: string; globs?: string }>;
  docs?: Array<{ title?: string; startUrl?: string }>;
}

export function importContinue(searchCwd: string = process.cwd()): GzalImportResult {
  const result: GzalImportResult = {
    tool: 'continue',
    sourcesFound: [],
    sourcesMissing: [],
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    rules: [],
    configOverlay: {},
    warnings: [],
  };

  const home = homedir();
  const candidates = [
    join(searchCwd, '.continue', 'config.json'),
    join(home, '.continue', 'config.json'),
    join(searchCwd, '.continue', 'config.yaml'),
    join(home, '.continue', 'config.yaml'),
  ];

  let found = false;
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) { result.sourcesMissing.push(p); continue; }
    result.sourcesFound.push(p);
    found = true;

    const cfg = parseJson<ContinueConfig>(raw);
    if (!cfg) { result.warnings.push(`Could not parse ${p} — YAML support requires manual review`); continue; }

    // First model with a name → default model
    if (cfg.models && cfg.models.length > 0) {
      const m = cfg.models[0]!;
      if (m.model) result.configOverlay.model = m.model;
    }

    if (cfg.systemMessage) {
      result.rules.push({ name: 'continue-system-message', content: cfg.systemMessage, sourcePath: p });
    }

    if (cfg.mcpServers) {
      for (const srv of cfg.mcpServers) {
        result.mcpServers.push({
          name: srv.name ?? 'unnamed-mcp',
          transport: srv.transport ?? (srv.url ? 'http' : 'stdio'),
          command: srv.command,
          args: srv.args,
          env: srv.env,
          url: srv.url,
        });
      }
    }

    if (cfg.rules) {
      for (const r of cfg.rules) {
        if (r.rule) {
          result.rules.push({
            name: r.name ?? 'continue-rule',
            content: r.rule,
            sourcePath: p,
          });
        }
      }
    }
  }

  // .continue/rules/ directory
  const rulesDir = join(searchCwd, '.continue', 'rules');
  const globalRulesDir = join(home, '.continue', 'rules');
  for (const dir of [rulesDir, globalRulesDir]) {
    if (!existsSync(dir)) continue;
    // readdirSync imported at top
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const p = join(dir, f);
      const r = tryRead(p);
      if (r) {
        result.sourcesFound.push(p);
        result.rules.push({ name: f.replace(/\.md$/, ''), content: r, sourcePath: p });
        found = true;
      }
    }
  }

  if (!found) {
    result.warnings.push('No Continue config found. Expected ~/.continue/config.json');
  }

  return result;
}

// ---------------------------------------------------------------------------
// Windsurf importer
// ---------------------------------------------------------------------------

interface WindsurfMcpSettings {
  mcpServers?: Record<string, {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    type?: string;
  }>;
}

export function importWindsurf(searchCwd: string = process.cwd()): GzalImportResult {
  const result: GzalImportResult = {
    tool: 'windsurf',
    sourcesFound: [],
    sourcesMissing: [],
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    rules: [],
    configOverlay: {},
    warnings: [],
  };

  const home = homedir();

  // Windsurf rules: .windsurfrules in project root
  const windsurfRules = join(searchCwd, '.windsurfrules');
  const raw = tryRead(windsurfRules);
  if (raw) {
    result.sourcesFound.push(windsurfRules);
    result.rules.push({ name: 'windsurfrules', content: raw, sourcePath: windsurfRules });
  } else {
    result.sourcesMissing.push(windsurfRules);
  }

  // Windsurf MCP settings: ~/.codeium/windsurf/mcp_settings.json
  const mcpCandidates = [
    join(home, '.codeium', 'windsurf', 'mcp_settings.json'),
    join(searchCwd, '.windsurf', 'mcp_settings.json'),
  ];

  for (const p of mcpCandidates) {
    const mcpRaw = tryRead(p);
    if (!mcpRaw) { result.sourcesMissing.push(p); continue; }
    result.sourcesFound.push(p);
    const mcp = parseJson<WindsurfMcpSettings>(mcpRaw);
    if (mcp?.mcpServers) {
      for (const [name, cfg] of Object.entries(mcp.mcpServers)) {
        if (!cfg) continue;
        result.mcpServers.push({
          name,
          transport: (cfg.type === 'http' || cfg.url) ? 'http' : 'stdio',
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          url: cfg.url,
        });
      }
    }
  }

  if (result.sourcesFound.length === 0) {
    result.warnings.push('No Windsurf config found. Expected .windsurfrules or ~/.codeium/windsurf/mcp_settings.json');
  }

  return result;
}

// ---------------------------------------------------------------------------
// Cline importer
// ---------------------------------------------------------------------------

interface ClineSettings {
  apiProvider?: string;
  apiModelId?: string;
  openAiModelId?: string;
  anthropicBaseUrl?: string;
  customInstructions?: string;
  alwaysAllowReadOnly?: boolean;
  alwaysAllowWrite?: boolean;
  alwaysAllowBash?: boolean;
  mcpServers?: Record<string, {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    type?: string;
    disabled?: boolean;
  }>;
}

export function importCline(searchCwd: string = process.cwd()): GzalImportResult {
  const result: GzalImportResult = {
    tool: 'cline',
    sourcesFound: [],
    sourcesMissing: [],
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    rules: [],
    configOverlay: {},
    warnings: [],
  };

  const home = homedir();

  // Cline settings: VS Code extension stores config in globalStorage
  // ~/.vscode/extensions/../globalStorage/saoudrizwan.claude-dev/settings/cline_settings.json
  // Also: ~/.cline/settings.json (newer versions), APPDATA\Code\User\globalStorage\saoudrizwan.claude-dev\settings
  const isWindows = process.platform === 'win32';
  const appData = process.env['APPDATA'] ?? join(home, 'AppData', 'Roaming');

  const candidates = [
    join(searchCwd, '.clinerules'),
    join(home, '.cline', 'settings.json'),
    join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_settings.json'),
  ];

  // On non-Windows, try XDG
  if (!isWindows) {
    const xdgConfig = process.env['XDG_CONFIG_HOME'] ?? join(home, '.config');
    candidates.push(join(xdgConfig, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_settings.json'));
  }

  let found = false;
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) { result.sourcesMissing.push(p); continue; }
    result.sourcesFound.push(p);
    found = true;

    // .clinerules is markdown (system prompt)
    if (p.endsWith('.clinerules')) {
      result.rules.push({ name: 'clinerules', content: raw, sourcePath: p });
      continue;
    }

    const cfg = parseJson<ClineSettings>(raw);
    if (!cfg) { result.warnings.push(`Could not parse ${p}`); continue; }

    if (cfg.apiModelId) result.configOverlay.model = cfg.apiModelId;

    if (cfg.customInstructions) {
      result.rules.push({ name: 'cline-custom-instructions', content: cfg.customInstructions, sourcePath: p });
    }

    // Permission overlay
    const allow: string[] = [];
    if (cfg.alwaysAllowReadOnly) allow.push('Read(*)', 'Glob(*)', 'Grep(*)');
    if (cfg.alwaysAllowWrite) allow.push('Write(*)', 'Edit(*)');
    if (cfg.alwaysAllowBash) allow.push('Bash(*)');
    if (allow.length > 0) result.configOverlay.permissions = { allow };

    if (cfg.mcpServers) {
      for (const [name, srv] of Object.entries(cfg.mcpServers)) {
        if (!srv || srv.disabled) continue;
        result.mcpServers.push({
          name,
          transport: (srv.type === 'sse' || srv.url) ? 'http' : 'stdio',
          command: srv.command,
          args: srv.args,
          env: srv.env,
          url: srv.url,
        });
      }
    }
  }

  if (!found) {
    result.warnings.push('No Cline config found. Expected .clinerules or VS Code globalStorage settings.');
  }

  return result;
}

// ---------------------------------------------------------------------------
// Auto-detect — inspect the CWD and home for known config files
// ---------------------------------------------------------------------------

export interface DetectedTool {
  tool: SupportedTool;
  confidence: 'high' | 'medium' | 'low';
  path: string;
}

export function detectTools(searchCwd: string = process.cwd()): DetectedTool[] {
  const home = homedir();
  const detected: DetectedTool[] = [];

  const probes: Array<{ path: string; tool: SupportedTool; confidence: 'high' | 'medium' | 'low' }> = [
    { path: join(home, '.claude', 'settings.json'), tool: 'claude-code', confidence: 'high' },
    { path: join(home, '.claude', 'CLAUDE.md'), tool: 'claude-code', confidence: 'high' },
    { path: join(searchCwd, 'CLAUDE.md'), tool: 'claude-code', confidence: 'medium' },
    { path: join(searchCwd, '.cursorrules'), tool: 'cursor', confidence: 'high' },
    { path: join(searchCwd, '.cursor', 'rules'), tool: 'cursor', confidence: 'high' },
    { path: join(searchCwd, '.cursor', 'mcp.json'), tool: 'cursor', confidence: 'high' },
    { path: join(searchCwd, '.aider.conf.yml'), tool: 'aider', confidence: 'high' },
    { path: join(home, '.aider.conf.yml'), tool: 'aider', confidence: 'medium' },
    { path: join(searchCwd, 'opencode.json'), tool: 'opencode', confidence: 'high' },
    { path: join(searchCwd, '.opencode.json'), tool: 'opencode', confidence: 'high' },
    { path: join(home, '.continue', 'config.json'), tool: 'continue', confidence: 'high' },
    { path: join(searchCwd, '.continue', 'config.json'), tool: 'continue', confidence: 'medium' },
    { path: join(home, '.codeium', 'windsurf', 'mcp_settings.json'), tool: 'windsurf', confidence: 'high' },
    { path: join(searchCwd, '.windsurfrules'), tool: 'windsurf', confidence: 'high' },
    { path: join(searchCwd, '.clinerules'), tool: 'cline', confidence: 'high' },
    { path: join(home, '.cline', 'settings.json'), tool: 'cline', confidence: 'medium' },
  ];

  const seen = new Set<SupportedTool>();
  for (const probe of probes) {
    if (existsSync(probe.path) && !seen.has(probe.tool)) {
      detected.push({ tool: probe.tool, confidence: probe.confidence, path: probe.path });
      seen.add(probe.tool);
    }
  }

  return detected;
}

// ---------------------------------------------------------------------------
// Dispatch: run the right importer by tool name
// ---------------------------------------------------------------------------

const IMPORTERS: Record<SupportedTool, (cwd: string) => GzalImportResult> = {
  'claude-code': importClaudeCode,
  'cursor': importCursor,
  'aider': importAider,
  'opencode': importOpencode,
  'continue': importContinue,
  'windsurf': importWindsurf,
  'cline': importCline,
};

export function runImport(tool: SupportedTool, cwd: string = process.cwd()): GzalImportResult {
  const fn = IMPORTERS[tool];
  return fn(cwd);
}

// ---------------------------------------------------------------------------
// CLI entry point — `gzal import <tool>`
// Wiring line for cli.ts:
//   case 'import': {
//     const { cmdImport } = await import('./import/index.js');
//     await cmdImport(positional, flags, cwd);
//     break;
//   }
// ---------------------------------------------------------------------------

const isColor = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;
function green(s: string): string { return isColor ? `\x1b[32m${s}\x1b[0m` : s; }
function yellow(s: string): string { return isColor ? `\x1b[33m${s}\x1b[0m` : s; }
function red(s: string): string { return isColor ? `\x1b[31m${s}\x1b[0m` : s; }
function bold(s: string): string { return isColor ? `\x1b[1m${s}\x1b[0m` : s; }
function dim(s: string): string { return isColor ? `\x1b[2m${s}\x1b[0m` : s; }
function cyan(s: string): string { return isColor ? `\x1b[36m${s}\x1b[0m` : s; }

function printResult(r: GzalImportResult, jsonMode: boolean): void {
  if (jsonMode) {
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    return;
  }

  process.stdout.write(`\n${bold('gzal import')} ${cyan(r.tool)}\n\n`);
  process.stdout.write(`${dim('Sources found:')}    ${r.sourcesFound.length}\n`);
  process.stdout.write(`${dim('Sources missing:')}  ${r.sourcesMissing.length}\n`);
  process.stdout.write(`${dim('Skills:')}           ${r.skills.length}\n`);
  process.stdout.write(`${dim('Agents:')}           ${r.agents.length}\n`);
  process.stdout.write(`${dim('Hooks:')}            ${r.hooks.length}\n`);
  process.stdout.write(`${dim('MCP servers:')}      ${r.mcpServers.length}\n`);
  process.stdout.write(`${dim('Rules:')}            ${r.rules.length}\n`);

  if (r.sourcesFound.length > 0) {
    process.stdout.write(`\n${bold('Found:')}\n`);
    for (const p of r.sourcesFound) process.stdout.write(`  ${green('+')} ${p}\n`);
  }

  if (r.skills.length > 0) {
    process.stdout.write(`\n${bold('Skills:')}\n`);
    for (const s of r.skills) process.stdout.write(`  ${green('✓')} ${s.name} ${dim(s.sourcePath)}\n`);
  }

  if (r.agents.length > 0) {
    process.stdout.write(`\n${bold('Agents:')}\n`);
    for (const a of r.agents) process.stdout.write(`  ${green('✓')} ${a.name} ${dim(a.sourcePath)}\n`);
  }

  if (r.hooks.length > 0) {
    process.stdout.write(`\n${bold('Hooks:')}\n`);
    for (const h of r.hooks) {
      const matcher = h.matcher ? ` [${h.matcher}]` : '';
      process.stdout.write(`  ${green('↪')} ${h.event}${matcher}  ${dim(h.command.slice(0, 60))}\n`);
    }
  }

  if (r.mcpServers.length > 0) {
    process.stdout.write(`\n${bold('MCP Servers:')}\n`);
    for (const m of r.mcpServers) {
      const detail = m.command ?? m.url ?? '';
      process.stdout.write(`  ${green('⚡')} ${m.name} ${dim(`(${m.transport})`)} ${dim(detail.slice(0, 50))}\n`);
    }
  }

  if (r.rules.length > 0) {
    process.stdout.write(`\n${bold('Rules:')}\n`);
    for (const rule of r.rules) {
      const size = `${rule.content.length} chars`;
      process.stdout.write(`  ${green('📄')} ${rule.name} ${dim(size)}\n`);
    }
  }

  if (r.warnings.length > 0) {
    process.stdout.write(`\n${bold('Warnings:')}\n`);
    for (const w of r.warnings) process.stdout.write(`  ${yellow('!')} ${w}\n`);
  }

  if (r.configOverlay && Object.keys(r.configOverlay).length > 0) {
    process.stdout.write(`\n${bold('Config overlay:')} ${dim(JSON.stringify(r.configOverlay))}\n`);
  }

  process.stdout.write(`\n${dim('Pipe to --json to write gzal config programmatically.')}\n`);
}

export async function cmdImport(
  positional: string[],
  flags: Map<string, string | boolean>,
  cwd: string,
): Promise<void> {
  const toolArgRaw = positional[0]?.toLowerCase();
  const toolArg = toolArgRaw as SupportedTool | 'auto' | undefined;
  const jsonMode = flags.has('json');

  // Help
  if (!toolArgRaw || toolArgRaw === 'help') {
    process.stdout.write(`${bold('gzal import')} — migrate rules/skills/hooks/mcp from other tools

${bold('Usage:')}
  gzal import <tool>     Import from a specific tool
  gzal import auto       Auto-detect available tools and import all

${bold('Supported tools:')}
  claude-code   ~/.claude/ (settings.json, skills/, agents/, rules/, .mcp.json)
  cursor        .cursorrules, .cursor/rules/, .cursor/mcp.json
  aider         .aider.conf.yml (model, context files)
  opencode      opencode.json, .opencode.json
  continue      ~/.continue/config.json, .continue/rules/
  windsurf      .windsurfrules, ~/.codeium/windsurf/mcp_settings.json
  cline         .clinerules, VS Code globalStorage cline_settings.json

${bold('Flags:')}
  --json        Output raw JSON result (for piping to config writers)
  --cwd <path>  Search path (default: CWD)

${bold('Examples:')}
  gzal import claude-code
  gzal import cursor --json
  gzal import auto
`);
    return;
  }

  if (toolArg === 'auto') {
    const detected = detectTools(cwd);
    if (detected.length === 0) {
      process.stdout.write(yellow('No supported tool configs detected in ' + cwd + '\n'));
      return;
    }
    process.stdout.write(`${bold('Auto-detected:')} ${detected.map(d => d.tool).join(', ')}\n`);
    for (const d of detected) {
      const r = runImport(d.tool, cwd);
      printResult(r, jsonMode);
    }
    return;
  }

  if (!toolArg || !Object.keys(IMPORTERS).includes(toolArg)) {
    process.stderr.write(red(`Unknown tool: ${toolArgRaw ?? '(none)'}\n`));
    process.stderr.write('Supported: ' + Object.keys(IMPORTERS).join(', ') + '\n');
    process.exit(1);
  }

  const result = runImport(toolArg as SupportedTool, cwd);
  printResult(result, jsonMode);
}

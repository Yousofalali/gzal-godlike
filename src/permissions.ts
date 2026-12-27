/**
 * gzal Permissions — scope-gated tool authorization.
 *
 * Scopes: read | write | shell | network
 *
 * Each scope maps to a set of tool names. On first use of a tool whose scope
 * has not been granted, an interactive TTY prompt fires. The grant decision is
 * persisted to ~/.gzal/permissions.json so subsequent runs skip the prompt.
 *
 * --read-only enforcement: the Orchestrator passes readOnly=true in ToolContext,
 * which PermissionGuard translates into a hard deny for write/shell/network
 * scopes without prompting — no runtime side-effects allowed.
 *
 * Rebranded from Claude Code's permission model (weapon-claude-code-leak.md §1.12):
 * CC uses ~/.claude/settings.json "permissions.allow" array with pattern syntax.
 * gzal uses a scope-level grant table with per-session and persisted tiers.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Scope definitions
// ---------------------------------------------------------------------------

/**
 * The 4 permission scopes.
 *
 * read    — tools that only observe the filesystem or environment
 * write   — tools that mutate the filesystem
 * shell   — tools that execute arbitrary shell commands
 * network — tools that make outbound network requests
 */
export type PermissionScope = 'read' | 'write' | 'shell' | 'network';

/**
 * Mapping from gzal tool names to the scope(s) they require.
 * A tool may require multiple scopes; ALL must be granted for the call to proceed.
 */
export const TOOL_SCOPES: Record<string, PermissionScope[]> = {
  // Core tools (tools/index.ts)
  read_file:  ['read'],
  glob:       ['read'],
  grep:       ['read'],
  write_file: ['write'],
  edit_file:  ['write'],
  bash:       ['shell'],

  // Phase-1 additions (weapon-claude-code-leak.md §3.2 / §3.4)
  WebFetch:   ['network'],
  WebSearch:  ['network'],
  TodoRead:   ['read'],
  TodoWrite:  ['write'],

  // Phase-3 additions
  Task:       ['shell'],       // spawns child Orchestrator process
};

// ---------------------------------------------------------------------------
// Grant record
// ---------------------------------------------------------------------------

/**
 * Grant level for a scope.
 *
 * 'session'   — granted for the lifetime of this process; not persisted.
 * 'always'    — persisted to ~/.gzal/permissions.json; applies to all future runs.
 * 'once'      — granted for this tool call only; never stored.
 * 'denied'    — explicitly refused; subsequent calls return BLOCKED immediately.
 */
export type GrantLevel = 'session' | 'always' | 'once' | 'denied';

export interface ScopeGrant {
  scope: PermissionScope;
  level: GrantLevel;
  grantedAt: string; // ISO timestamp
}

// ---------------------------------------------------------------------------
// Persisted permissions file shape
// ---------------------------------------------------------------------------

interface PersistedPermissions {
  version: 1;
  /** Scopes granted at 'always' level. */
  always: PermissionScope[];
  /** Scopes explicitly denied permanently. */
  denied: PermissionScope[];
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// PermissionGuard class
// ---------------------------------------------------------------------------

export class PermissionGuard {
  private readonly filePath: string;
  /** In-process session grants (scope → level). Reset on new process. */
  private readonly sessionGrants = new Map<PermissionScope, GrantLevel>();
  /** Loaded from disk on construction. */
  private persisted: PersistedPermissions;
  /** When true, write/shell/network scopes are hard-denied without prompting. */
  private readonly readOnly: boolean;

  constructor(opts: { readOnly?: boolean } = {}) {
    this.readOnly = opts.readOnly ?? false;
    this.filePath = join(homedir(), '.gzal', 'permissions.json');
    this.persisted = this.load();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Check whether a tool call is authorized under the current permission state.
   *
   * Returns `{ allowed: true }` if all required scopes are granted.
   * Returns `{ allowed: false, reason }` if any scope is denied.
   *
   * Does NOT prompt — pure synchronous check for fast-path use in Executioner.
   * Use `ensureGranted()` for the full interactive flow.
   */
  check(toolName: string): { allowed: boolean; reason?: string } {
    const scopes = TOOL_SCOPES[toolName];
    if (!scopes || scopes.length === 0) {
      // Unknown tool — allow and let the Executioner's tool registry handle it
      return { allowed: true };
    }

    for (const scope of scopes) {
      const result = this.checkScope(scope);
      if (!result.allowed) {
        return {
          allowed: false,
          reason: result.reason,
        };
      }
    }
    return { allowed: true };
  }

  /**
   * Ensure a tool's required scopes are granted.
   * If a scope has not been granted yet, fires an interactive TTY prompt.
   * In non-TTY / CI environments, auto-denies with a clear message.
   *
   * Mutates internal state and may persist to disk.
   * Returns `{ allowed: boolean; reason? }`.
   */
  async ensureGranted(toolName: string): Promise<{ allowed: boolean; reason?: string }> {
    const scopes = TOOL_SCOPES[toolName];
    if (!scopes || scopes.length === 0) return { allowed: true };

    for (const scope of scopes) {
      const fast = this.checkScope(scope);
      if (fast.allowed) continue;

      // readOnly hard-deny — no prompt
      if (this.readOnly && (scope === 'write' || scope === 'shell' || scope === 'network')) {
        return {
          allowed: false,
          reason: `gzal --read-only: scope '${scope}' is blocked. Remove --read-only to allow.`,
        };
      }

      // Non-TTY / CI — auto-deny with guidance
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        return {
          allowed: false,
          reason: [
            `Permission required: scope '${scope}' for tool '${toolName}'.`,
            `Running in non-interactive mode — auto-denied.`,
            `Pre-grant via gzal.config.json: { "allowedScopes": ["${scope}"] }`,
            `Or run interactively to see the permission prompt.`,
          ].join(' '),
        };
      }

      // Interactive prompt
      const level = await this.prompt(scope, toolName);
      this.applyGrant(scope, level);

      if (level === 'denied') {
        return {
          allowed: false,
          reason: `Permission denied: scope '${scope}' for tool '${toolName}'.`,
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Pre-grant scopes without prompting. Used when:
   * - gzal.config.json contains `"allowedScopes"` array
   * - --read-only flag sets readOnly=true (handled separately)
   * - Programmatic grant from Orchestrator-level config
   */
  grant(scope: PermissionScope, level: Exclude<GrantLevel, 'once'>): void {
    this.applyGrant(scope, level);
  }

  /**
   * Revoke a previously granted scope from the session.
   * Does NOT modify the persisted file — call `revokePersisted()` for that.
   */
  revokeSession(scope: PermissionScope): void {
    this.sessionGrants.delete(scope);
  }

  /**
   * Revoke a persisted 'always' grant. Writes updated permissions.json.
   */
  revokePersisted(scope: PermissionScope): void {
    this.persisted.always = this.persisted.always.filter((s) => s !== scope);
    this.persisted.denied = this.persisted.denied.filter((s) => s !== scope);
    this.persisted.updatedAt = new Date().toISOString();
    this.save();
  }

  /**
   * Snapshot of current permission state — useful for TUI display and
   * for CLI `gzal permissions` introspection command.
   */
  snapshot(): {
    readOnly: boolean;
    sessionGrants: Array<{ scope: PermissionScope; level: GrantLevel }>;
    persistedAlways: PermissionScope[];
    persistedDenied: PermissionScope[];
  } {
    return {
      readOnly: this.readOnly,
      sessionGrants: Array.from(this.sessionGrants.entries()).map(([scope, level]) => ({
        scope,
        level,
      })),
      persistedAlways: [...this.persisted.always],
      persistedDenied: [...this.persisted.denied],
    };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private checkScope(scope: PermissionScope): { allowed: boolean; reason?: string } {
    // readOnly hard-deny for mutating scopes
    if (this.readOnly && (scope === 'write' || scope === 'shell' || scope === 'network')) {
      return {
        allowed: false,
        reason: `gzal --read-only: scope '${scope}' is hard-denied.`,
      };
    }

    // Persisted always-deny
    if (this.persisted.denied.includes(scope)) {
      return {
        allowed: false,
        reason: `Scope '${scope}' was permanently denied. Run 'gzal permissions reset ${scope}' to clear.`,
      };
    }

    // Persisted always-allow
    if (this.persisted.always.includes(scope)) {
      return { allowed: true };
    }

    // Session grant
    const sessionLevel = this.sessionGrants.get(scope);
    if (sessionLevel === 'session' || sessionLevel === 'once') {
      return { allowed: true };
    }
    if (sessionLevel === 'denied') {
      return {
        allowed: false,
        reason: `Scope '${scope}' denied this session.`,
      };
    }

    // Not granted yet — caller must prompt
    return {
      allowed: false,
      reason: `Scope '${scope}' has not been granted.`,
    };
  }

  private applyGrant(scope: PermissionScope, level: GrantLevel): void {
    if (level === 'always') {
      if (!this.persisted.always.includes(scope)) {
        this.persisted.always.push(scope);
      }
      this.persisted.denied = this.persisted.denied.filter((s) => s !== scope);
      this.persisted.updatedAt = new Date().toISOString();
      this.save();
    } else if (level === 'denied') {
      // Only persist a 'denied' decision if explicitly permanent (not from session)
      this.sessionGrants.set(scope, 'denied');
    } else {
      // 'session' or 'once' — in-memory only
      this.sessionGrants.set(scope, level);
    }
  }

  private async prompt(scope: PermissionScope, toolName: string): Promise<GrantLevel> {
    const SCOPE_DESC: Record<PermissionScope, string> = {
      read:    'read files and directories on disk',
      write:   'create, modify, or delete files on disk',
      shell:   'execute shell commands on your system',
      network: 'make outbound HTTP/network requests',
    };

    const desc = SCOPE_DESC[scope];

    process.stdout.write('\n');
    process.stdout.write(`  gzal permission request\n`);
    process.stdout.write(`  tool:  ${toolName}\n`);
    process.stdout.write(`  scope: ${scope} — ${desc}\n`);
    process.stdout.write(`\n`);
    process.stdout.write(`  Grant options:\n`);
    process.stdout.write(`    [1] once    — allow this call only\n`);
    process.stdout.write(`    [2] session — allow for this run\n`);
    process.stdout.write(`    [3] always  — allow and remember (saved to ~/.gzal/permissions.json)\n`);
    process.stdout.write(`    [4] deny    — block this call\n`);
    process.stdout.write(`\n`);

    return new Promise<GrantLevel>((resolve) => {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: false,
      });

      const cleanup = (answer: string) => {
        rl.close();
        const trimmed = answer.trim().toLowerCase();
        if (trimmed === '1' || trimmed === 'once') return resolve('once');
        if (trimmed === '2' || trimmed === 'session') return resolve('session');
        if (trimmed === '3' || trimmed === 'always') return resolve('always');
        // '4', 'deny', empty, or anything else → deny
        return resolve('denied');
      };

      // Single-question readline prompt
      process.stdout.write(`  Choice [1/2/3/4]: `);
      rl.once('line', cleanup);
      // If stdin closes without input, deny
      rl.once('close', () => resolve('denied'));
    });
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private load(): PersistedPermissions {
    if (!existsSync(this.filePath)) {
      return this.blank();
    }
    try {
      const raw = readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedPermissions>;
      return {
        version: 1,
        always: Array.isArray(parsed.always) ? (parsed.always as PermissionScope[]) : [],
        denied: Array.isArray(parsed.denied) ? (parsed.denied as PermissionScope[]) : [],
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    } catch {
      return this.blank();
    }
  }

  private save(): void {
    const dir = join(homedir(), '.gzal');
    mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.persisted, null, 2), 'utf-8');
  }

  private blank(): PersistedPermissions {
    return {
      version: 1,
      always: [],
      denied: [],
      updatedAt: new Date().toISOString(),
    };
  }
}

// ---------------------------------------------------------------------------
// Module-level singleton — shared across Orchestrator + Executioner in one process
// ---------------------------------------------------------------------------

let _guard: PermissionGuard | null = null;

/**
 * Get or create the process-level PermissionGuard singleton.
 * Pass `readOnly: true` on first call to enforce --read-only at Orchestrator level.
 * Subsequent calls without opts return the already-initialized instance.
 */
export function getPermissionGuard(opts?: { readOnly?: boolean }): PermissionGuard {
  if (!_guard) {
    _guard = new PermissionGuard(opts ?? {});
  }
  return _guard;
}

/**
 * Pre-grant a list of scopes as 'session' grants (no prompt, no persist).
 * Convenience for Orchestrator to apply config-level `allowedScopes`.
 */
export function preGrantScopes(
  guard: PermissionGuard,
  scopes: PermissionScope[],
  level: Exclude<GrantLevel, 'once'> = 'session',
): void {
  for (const scope of scopes) {
    guard.grant(scope, level);
  }
}

/**
 * Map a CC-style allowedTools pattern to the equivalent gzal scope grants.
 *
 * CC patterns like `"Bash(npm run *)"`, `"Read"`, `"Write"` are rebranded:
 * - Any "Read" / "Glob" / "Grep" pattern → read scope
 * - Any "Write" / "Edit" pattern         → write scope
 * - Any "Bash" pattern                   → shell scope
 * - Any "WebFetch" / "WebSearch" pattern → network scope
 *
 * This is the CC permission model rebrand described in weapon-claude-code-leak.md §1.12.
 */
export function scopesFromAllowedTools(allowedTools: string[]): PermissionScope[] {
  const granted = new Set<PermissionScope>();
  for (const pattern of allowedTools) {
    const base = pattern.split('(')[0]?.toLowerCase() ?? '';
    if (['read_file', 'glob', 'grep', 'todoread'].includes(base)) granted.add('read');
    if (['write_file', 'edit_file', 'todowrite'].includes(base)) granted.add('write');
    if (['bash'].includes(base)) granted.add('shell');
    if (['webfetch', 'websearch'].includes(base)) granted.add('network');
    // CC-style names (Read, Write, Bash, etc.)
    if (['read'].includes(base)) granted.add('read');
    if (['write', 'edit'].includes(base)) granted.add('write');
    if (['bash'].includes(base)) granted.add('shell');
    if (['webfetch', 'websearch'].includes(base)) granted.add('network');
  }
  return Array.from(granted);
}

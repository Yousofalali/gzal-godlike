/**
 * gzal AI 1.0 — Lifecycle Hook System
 *
 * Mirrors Claude Code's 12-event hook architecture, rebranded for gzal.
 * Supports two execution modes per hook:
 *   - JS handler: async (ctx: HookContext) => void
 *   - Shell command: string — spawned as subprocess via execa
 *
 * Config shape (gzal.config.json#hooks):
 *
 * "hooks": {
 *   "sessionStart":  [{ "type": "command", "command": "node hooks/on-start.js" }],
 *   "preToolUse":    [{ "type": "command", "command": "node hooks/guard.js", "matcher": "Write" }],
 *   "postToolUse":   [{ "type": "command", "command": "npx biome format --write", "matcher": "Write" }],
 *   "preIteration":  [{ "type": "handler" }],
 *   "postIteration": [{ "type": "command", "command": "node hooks/log-iter.js" }],
 *   "sessionEnd":    [{ "type": "command", "command": "node hooks/persist.js" }],
 *   "stop":          [{ "type": "command", "command": "node hooks/sound.js" }]
 * }
 *
 * Wire into Orchestrator:
 *   const bus = createEventBus(config, sessionId, cwd);
 *   await bus.emit('sessionStart', { cwd, sessionId });
 *   // before each tool call:
 *   await bus.emit('preToolUse', { cwd, sessionId, tool: call.name, args: call.arguments });
 *   // after each tool call:
 *   await bus.emit('postToolUse', { cwd, sessionId, tool: call.name, args: call.arguments, result: toolResult });
 *
 * Shell command hooks receive all context fields as JSON in GZAL_HOOK_CONTEXT env var.
 * A non-zero exit from a shell hook on PreToolUse BLOCKS the tool call.
 * All other shell hook failures are logged to stderr but do not propagate.
 */

// ---------------------------------------------------------------------------
// Event types — mirrors CC's 12 events, mapped to gzal naming
// ---------------------------------------------------------------------------

/**
 * Lifecycle events fired by the gzal runtime.
 *
 * Mapping to Claude Code equivalents:
 *   sessionStart     ← CC SessionStart
 *   sessionEnd       ← CC SessionEnd
 *   preToolUse       ← CC PreToolUse
 *   postToolUse      ← CC PostToolUse (all tool variants)
 *   preIteration     ← CC (no direct match — gzal loop iteration start)
 *   postIteration    ← CC (no direct match — gzal loop iteration end)
 *   stop             ← CC Stop (loop/run completion signal)
 *   preCompact       ← CC PreCompact (context compaction imminent)
 *   notification     ← CC Notification
 *   subagentStart    ← CC SubagentStart
 *   subagentStop     ← CC SubagentStop
 *   toolError        ← CC (derived from PostToolUse with isError=true)
 */
export type GzalHookEvent =
  | 'sessionStart'
  | 'sessionEnd'
  | 'preToolUse'
  | 'postToolUse'
  | 'preIteration'
  | 'postIteration'
  | 'stop'
  | 'preCompact'
  | 'notification'
  | 'subagentStart'
  | 'subagentStop'
  | 'toolError';

// ---------------------------------------------------------------------------
// Hook context — every handler receives this
// ---------------------------------------------------------------------------

export interface HookContext {
  /** The lifecycle event that fired. */
  event: GzalHookEvent;
  /** Working directory of the gzal session. */
  cwd: string;
  /** Stable ID for the current session. */
  sessionId: string;
  /** Tool name — populated for preToolUse / postToolUse / toolError. */
  tool?: string;
  /** Tool call arguments — populated for preToolUse / postToolUse / toolError. */
  args?: Record<string, unknown>;
  /** Tool result content — populated for postToolUse / toolError. */
  result?: string;
  /** Whether the tool call produced an error — populated for postToolUse / toolError. */
  isError?: boolean;
  /** Current loop iteration number — populated for preIteration / postIteration. */
  iteration?: number;
  /** Max iterations for the session — populated for preIteration / postIteration. */
  maxIterations?: number;
  /** Arbitrary key-value bag for custom handler state. */
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Handler types
// ---------------------------------------------------------------------------

/**
 * Async JS handler.
 * Throw to BLOCK execution on preToolUse (only event where throw has effect).
 * Errors on all other events are caught and logged to stderr.
 */
export type HookHandler = (ctx: HookContext) => Promise<void> | void;

/**
 * Shell command hook — launched as a subprocess.
 * The full HookContext is JSON-serialized into the GZAL_HOOK_CONTEXT env var.
 * Non-zero exit on preToolUse → tool call is BLOCKED (error propagated to orchestrator).
 * Non-zero exit on any other event → logged to stderr, execution continues.
 */
export interface ShellHookDef {
  type: 'command';
  /** Shell command to run. Executed with `sh -c` on POSIX, `cmd /C` on Windows. */
  command: string;
  /**
   * Optional tool name matcher (substring match against ctx.tool).
   * If set, the hook only fires when ctx.tool includes this string.
   * Example: "Write" fires for tools named "write_file", "Write", etc.
   */
  matcher?: string;
}

/** JS handler hook definition. */
export interface HandlerHookDef {
  type: 'handler';
  handler: HookHandler;
  /** Logical name for logging/debugging. */
  name: string;
  /** Optional tool name matcher (substring match). */
  matcher?: string;
}

export type HookDefinition = ShellHookDef | HandlerHookDef;

// ---------------------------------------------------------------------------
// Config shape (matches gzal.config.json#hooks)
// ---------------------------------------------------------------------------

export type HooksConfig = Partial<Record<GzalHookEvent, HookDefinition[]>>;

// ---------------------------------------------------------------------------
// EventBus
// ---------------------------------------------------------------------------

export class EventBus {
  private readonly handlers: Map<GzalHookEvent, HookDefinition[]> = new Map();
  private readonly verbose: boolean;

  constructor(verbose = false) {
    this.verbose = verbose;
  }

  /**
   * Register a hook definition for an event.
   * Multiple hooks per event are supported; they run in registration order.
   */
  register(event: GzalHookEvent, def: HookDefinition): void {
    const list = this.handlers.get(event) ?? [];
    list.push(def);
    this.handlers.set(event, list);
  }

  /**
   * Emit a lifecycle event.
   *
   * For preToolUse: if any hook throws or its shell command exits non-zero,
   * the error is RE-THROWN so the orchestrator/executioner can block the tool.
   *
   * For all other events: errors are caught and written to stderr; execution continues.
   */
  async emit(event: GzalHookEvent, partial: Omit<HookContext, 'event'>): Promise<void> {
    const ctx: HookContext = { ...partial, event };
    const defs = this.handlers.get(event) ?? [];
    const isBlocking = event === 'preToolUse';

    for (const def of defs) {
      // Matcher filter
      if (def.matcher && ctx.tool) {
        if (!ctx.tool.toLowerCase().includes(def.matcher.toLowerCase())) continue;
      } else if (def.matcher && !ctx.tool) {
        // matcher set but no tool in context — skip
        continue;
      }

      try {
        if (def.type === 'handler') {
          await def.handler(ctx);
        } else {
          await this.runShellHook(def, ctx, isBlocking);
        }
      } catch (err) {
        if (isBlocking) {
          // Re-throw so orchestrator blocks the tool call
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[gzal/hooks] ${event} hook failed (non-blocking): ${msg}\n`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Shell hook runner
  // ---------------------------------------------------------------------------

  private async runShellHook(
    def: ShellHookDef,
    ctx: HookContext,
    blocking: boolean,
  ): Promise<void> {
    const { execa } = await import('execa');

    // Serialize context as JSON into env var
    const contextJson = JSON.stringify(ctx);
    const hookEnv = {
      ...process.env,
      GZAL_HOOK_CONTEXT: contextJson,
      GZAL_HOOK_EVENT: ctx.event,
      GZAL_HOOK_TOOL: ctx.tool ?? '',
      GZAL_HOOK_SESSION_ID: ctx.sessionId,
      GZAL_HOOK_CWD: ctx.cwd,
    };

    if (this.verbose) {
      process.stderr.write(`[gzal/hooks] ${ctx.event} → shell: ${def.command}\n`);
    }

    // Choose shell — Git Bash (Windows) uses sh, POSIX uses /bin/sh
    const isWindows = process.platform === 'win32';
    const shell = isWindows ? true : '/bin/sh';

    const result = await execa(def.command, {
      shell,
      cwd: ctx.cwd,
      env: hookEnv,
      reject: false,     // never throw on non-zero — we handle manually below
      timeout: 30_000,   // 30s hard cap per hook
    });

    if (result.stderr && this.verbose) {
      process.stderr.write(`[gzal/hooks] ${ctx.event} hook stderr: ${result.stderr}\n`);
    }

    if (result.exitCode !== 0 && result.exitCode != null) {
      const msg =
        result.stdout.trim() ||
        result.stderr.trim() ||
        `shell hook exited ${result.exitCode}`;
      if (blocking) {
        // Throw so the emit() call re-throws and the orchestrator blocks the tool
        throw new Error(`[gzal/hooks] preToolUse blocked: ${msg}`);
      }
      process.stderr.write(`[gzal/hooks] ${ctx.event} hook non-zero exit (${result.exitCode}): ${msg}\n`);
    }
  }

  // ---------------------------------------------------------------------------
  // Introspection
  // ---------------------------------------------------------------------------

  /** Returns event names that have at least one registered handler. */
  registeredEvents(): GzalHookEvent[] {
    return Array.from(this.handlers.keys()).filter(
      (k) => (this.handlers.get(k)?.length ?? 0) > 0,
    );
  }

  /** Count of registered hooks across all events. */
  hookCount(): number {
    let n = 0;
    for (const list of this.handlers.values()) n += list.length;
    return n;
  }
}

// ---------------------------------------------------------------------------
// Built-in hooks (mirrors CC's 12 active hooks in V's runtime)
// ---------------------------------------------------------------------------

/**
 * Register built-in hooks that mirror Claude Code's default active hooks.
 *
 * These are always-on defaults. They can be overridden by registering
 * additional hooks with higher precedence (later-registered hooks run after
 * these for the same event) or by conditionally not calling this function.
 *
 * Built-in set:
 *   1. opsec-file-guard    (preToolUse/Write)  — block .env/.pem/.key writes
 *   2. auto-format         (postToolUse/Write) — biome format if available
 *   3. session-start-log   (sessionStart)      — CWD + branch + node version log
 *   4. pre-compact-armor   (preCompact)        — write ~/.gzal/LAST-COMPACT.md
 *   5. stop-log            (stop)              — log completion to activity.md
 */
export function registerBuiltinHooks(bus: EventBus, cwd: string): void {
  // 1. OPSEC file guard — block writes to sensitive paths
  bus.register('preToolUse', {
    type: 'handler',
    name: 'opsec-file-guard',
    matcher: 'write',   // matches "write_file", "Write", etc.
    handler: async (ctx) => {
      const path = (ctx.args?.['file_path'] ?? ctx.args?.['path'] ?? '') as string;
      if (/\.(env|pem|key|p12|pfx|secret)(\.|$)|credentials/i.test(path)) {
        throw new Error(`BLOCKED: gzal refuses to write to sensitive path: ${path}`);
      }
    },
  });

  // 2. Auto-format on Write — run biome if installed, ruff for Python
  bus.register('postToolUse', {
    type: 'handler',
    name: 'auto-format',
    matcher: 'write',
    handler: async (ctx) => {
      const path = (ctx.args?.['file_path'] ?? ctx.args?.['path'] ?? '') as string;
      if (!path) return;
      try {
        const { execa } = await import('execa');
        if (/\.(ts|tsx|js|jsx|json|css)$/.test(path)) {
          await execa('npx', ['biome', 'format', '--write', path], {
            cwd: ctx.cwd,
            reject: false,
            timeout: 10_000,
          });
        } else if (/\.py$/.test(path)) {
          await execa('ruff', ['format', path], {
            cwd: ctx.cwd,
            reject: false,
            timeout: 10_000,
          });
        }
      } catch {
        // formatter not installed — skip silently
      }
    },
  });

  // 3. Session start — log CWD, git branch, node version to activity.md
  bus.register('sessionStart', {
    type: 'handler',
    name: 'session-start-log',
    handler: async (ctx) => {
      let branch = 'unknown';
      try {
        const { execSync } = await import('node:child_process');
        branch = execSync('git branch --show-current', { cwd: ctx.cwd, stdio: 'pipe' })
          .toString()
          .trim();
      } catch {
        // not a git repo — fine
      }
      const entry =
        `\n## Session ${ctx.sessionId}\n` +
        `- Start: ${new Date().toISOString()}\n` +
        `- CWD: ${ctx.cwd}\n` +
        `- Branch: ${branch}\n` +
        `- Node: ${process.version}\n`;
      try {
        const { appendFileSync } = await import('node:fs');
        appendFileSync(`${cwd}/activity.md`, entry, 'utf-8');
      } catch {
        // activity.md not writable — non-fatal
      }
    },
  });

  // 4. Pre-compact armor — persist minimal state before context compaction
  bus.register('preCompact', {
    type: 'handler',
    name: 'pre-compact-armor',
    handler: async (ctx) => {
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const { homedir } = await import('node:os');
      const { join } = await import('node:path');
      const dir = join(homedir(), '.gzal');
      mkdirSync(dir, { recursive: true });
      const content =
        `# LAST-COMPACT\n` +
        `- Time: ${new Date().toISOString()}\n` +
        `- CWD: ${ctx.cwd}\n` +
        `- Session: ${ctx.sessionId}\n` +
        `- Iteration: ${ctx.iteration ?? 'N/A'}\n`;
      writeFileSync(join(dir, 'LAST-COMPACT.md'), content, 'utf-8');
    },
  });

  // 5. Stop log — write completion notice to activity.md
  bus.register('stop', {
    type: 'handler',
    name: 'stop-log',
    handler: async (ctx) => {
      const entry = `\n## Session ended — ${new Date().toISOString()}\n- Session: ${ctx.sessionId}\n`;
      try {
        const { appendFileSync } = await import('node:fs');
        appendFileSync(`${cwd}/activity.md`, entry, 'utf-8');
      } catch {
        // non-fatal
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Config-driven hook loader
// ---------------------------------------------------------------------------

/**
 * Load hooks from the HooksConfig (parsed from gzal.config.json#hooks).
 * Registers each definition into the EventBus.
 *
 * Only shell-command definitions are supported via config — JS handler hooks
 * must be registered programmatically via bus.register().
 */
export function loadConfigHooks(bus: EventBus, hooksConfig: HooksConfig): void {
  for (const [eventKey, defs] of Object.entries(hooksConfig)) {
    const event = eventKey as GzalHookEvent;
    if (!defs) continue;
    for (const def of defs) {
      bus.register(event, def);
    }
  }
}

// ---------------------------------------------------------------------------
// Factory — createEventBus
// ---------------------------------------------------------------------------

/**
 * Create and wire up an EventBus for a session.
 *
 * Steps:
 *   1. Create bare EventBus
 *   2. Register built-in hooks (always-on defaults)
 *   3. Load config-driven shell command hooks from hooksConfig
 *
 * Usage:
 *   const bus = createEventBus({ hooksConfig, cwd, verbose });
 *   await bus.emit('sessionStart', { cwd, sessionId });
 */
export function createEventBus(opts: {
  hooksConfig?: HooksConfig;
  cwd: string;
  verbose?: boolean;
}): EventBus {
  const bus = new EventBus(opts.verbose ?? false);
  registerBuiltinHooks(bus, opts.cwd);
  if (opts.hooksConfig) {
    loadConfigHooks(bus, opts.hooksConfig);
  }
  return bus;
}

// ---------------------------------------------------------------------------
// Session ID generator
// ---------------------------------------------------------------------------

/**
 * Generate a stable session ID for the current run.
 * Format: gzal-<YYYYMMDD>-<6 random hex chars>
 * This is intentionally deterministic-ish (date-stamped) for log readability.
 */
export function generateSessionId(): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0');
  return `gzal-${date}-${rand}`;
}

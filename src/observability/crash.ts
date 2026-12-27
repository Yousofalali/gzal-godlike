/**
 * gzal AI 1.0 — Global Crash Handler
 *
 * Installs process-level uncaughtException + unhandledRejection handlers.
 * On crash:
 *   1. Writes ~/.gzal/crashes/<ISO-timestamp>.json with full context
 *   2. Emits a human-readable crash summary to stderr
 *   3. Exits with code 1
 *
 * Context captured in crash JSON:
 *   - timestamp, gzal version, Node version, platform, arch
 *   - error: message, name, stack
 *   - process: pid, cwd, argv, uptime
 *   - config: model, provider, taskTier (scrubbed of API keys)
 *   - session_id (if set via setCrashSession)
 *   - recent_log_lines: last 50 lines from today's log file
 *
 * Wire in cli.ts main():
 *   import { installCrashHandler } from './observability/crash.js';
 *   installCrashHandler({ version: PKG_VERSION, config });
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { GzalConfig } from '../config.js';
import { getLogger } from './logger.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CrashErrorType = 'uncaughtException' | 'unhandledRejection' | 'manual';

export interface CrashContext {
  timestamp: string;
  version: string;
  node_version: string;
  platform: string;
  arch: string;
  error: {
    name: string;
    message: string;
    stack: string | undefined;
    type: CrashErrorType;
  };
  process: {
    pid: number;
    cwd: string;
    argv: string[];
    uptime_s: number;
  };
  config_snapshot: Record<string, unknown> | null;
  session_id: string | null;
  recent_log_lines: string[];
}

export interface CrashHandlerOptions {
  version: string;
  /** Partial config — API keys are stripped before writing. */
  config?: Partial<GzalConfig>;
  /** Override crash directory. Default: ~/.gzal/crashes */
  crashDir?: string;
  /** If true, do NOT call process.exit(1) after writing. For testing. */
  noExit?: boolean;
}

// ---------------------------------------------------------------------------
// Module state (mutable so tests can inject)
// ---------------------------------------------------------------------------

let _sessionId: string | null = null;
let _handlerInstalled = false;
let _opts: CrashHandlerOptions | null = null;

/**
 * Set the current session ID to embed in crash reports.
 * Call this when a new TUI/run session starts.
 */
export function setCrashSession(sessionId: string): void {
  _sessionId = sessionId;
}

/**
 * Install global uncaughtException + unhandledRejection handlers.
 * Safe to call multiple times — only installs once unless force=true.
 */
export function installCrashHandler(opts: CrashHandlerOptions, force = false): void {
  if (_handlerInstalled && !force) return;
  _opts = opts;
  _handlerInstalled = true;

  process.on('uncaughtException', (err: Error) => {
    handleCrash(err, 'uncaughtException', opts);
  });

  process.on('unhandledRejection', (reason: unknown) => {
    const err =
      reason instanceof Error
        ? reason
        : new Error(typeof reason === 'string' ? reason : JSON.stringify(reason));
    handleCrash(err, 'unhandledRejection', opts);
  });
}

/**
 * Write a crash report manually (e.g. from a caught fatal error path).
 * Returns the path to the written crash file.
 */
export function writeCrashReport(
  err: Error,
  type: CrashErrorType,
  opts?: CrashHandlerOptions,
): string {
  const effectiveOpts = opts ?? _opts ?? { version: '?' };
  return _writeCrash(err, type, effectiveOpts);
}

// ---------------------------------------------------------------------------
// Internal
// ---------------------------------------------------------------------------

function handleCrash(
  err: Error,
  type: 'uncaughtException' | 'unhandledRejection',
  opts: CrashHandlerOptions,
): void {
  const crashPath = _writeCrash(err, type, opts);

  // Emit human-readable summary to stderr (always — no TTY check, crash is always visible)
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
  const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
  const amber = (s: string) => `\x1b[38;2;229;138;15m${s}\x1b[0m`;

  process.stderr.write('\n');
  process.stderr.write(red(`  gzal crashed — ${type}\n`));
  process.stderr.write(`  ${amber(err.name)}: ${err.message}\n`);
  if (err.stack) {
    const stackLines = err.stack.split('\n').slice(1, 4);
    for (const line of stackLines) {
      process.stderr.write(dim(`  ${line.trim()}\n`));
    }
  }
  process.stderr.write(`\n  ${dim('crash report:')} ${crashPath}\n`);
  process.stderr.write(`  ${dim('run')} gzal bug ${dim('to attach it to a bug report')}\n`);
  process.stderr.write('\n');

  if (!opts.noExit) {
    process.exit(1);
  }
}

function _writeCrash(
  err: Error,
  type: CrashErrorType,
  opts: CrashHandlerOptions,
): string {
  const crashDir = opts.crashDir ?? join(homedir(), '.gzal', 'crashes');

  if (!existsSync(crashDir)) {
    mkdirSync(crashDir, { recursive: true });
  }

  // Collect recent log lines (best-effort)
  let recentLogs: string[] = [];
  try {
    const logger = getLogger();
    recentLogs = logger.tail(50);
  } catch {
    // logger may not be initialized
  }

  // Config snapshot — strip API keys
  let configSnapshot: Record<string, unknown> | null = null;
  if (opts.config) {
    configSnapshot = scrubConfig(opts.config);
  }

  const ctx: CrashContext = {
    timestamp: new Date().toISOString(),
    version: opts.version,
    node_version: process.version,
    platform: process.platform,
    arch: process.arch,
    error: {
      name: err.name,
      message: err.message,
      stack: err.stack,
      type,
    },
    process: {
      pid: process.pid,
      cwd: process.cwd(),
      argv: process.argv,
      uptime_s: Math.round(process.uptime()),
    },
    config_snapshot: configSnapshot,
    session_id: _sessionId,
    recent_log_lines: recentLogs,
  };

  // Filename: ISO timestamp with colons replaced (Windows-safe)
  const ts = ctx.timestamp.replace(/:/g, '-').replace(/\./g, '-');
  const filename = `crash-${ts}.json`;
  const filepath = join(crashDir, filename);

  try {
    writeFileSync(filepath, JSON.stringify(ctx, null, 2), 'utf-8');
  } catch {
    // If we can't write the crash file, emit to stderr as fallback
    process.stderr.write(JSON.stringify(ctx) + '\n');
  }

  return filepath;
}

/**
 * Strip sensitive fields from config before writing to crash report.
 */
function scrubConfig(config: Partial<GzalConfig>): Record<string, unknown> {
  const SCRUB_KEYS = new Set([
    'anthropicApiKey',
    'openaiApiKey',
    'apiKey',
    'serverToken',
    'key',
    'secret',
    'password',
    'token',
  ]);

  function scrubValue(val: unknown, depth = 0): unknown {
    if (depth > 5) return '[deep]';
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean') return val;
    if (Array.isArray(val)) return val.map((v) => scrubValue(v, depth + 1));
    if (typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (SCRUB_KEYS.has(k)) {
          out[k] = '[REDACTED]';
        } else {
          out[k] = scrubValue(v, depth + 1);
        }
      }
      return out;
    }
    return String(val);
  }

  return scrubValue(config) as Record<string, unknown>;
}

/**
 * List all crash files, newest first.
 */
export function listCrashFiles(crashDir?: string): string[] {
  const dir = crashDir ?? join(homedir(), '.gzal', 'crashes');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith('crash-') && f.endsWith('.json'))
    .map((f) => join(dir, f))
    .sort()
    .reverse();
}

/**
 * Read and parse a crash file.
 */
export function readCrashFile(filePath: string): CrashContext | null {
  try {
    const raw = readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as CrashContext;
  } catch {
    return null;
  }
}

/**
 * Reset handler state (test use only).
 */
export function _resetCrashHandler(): void {
  _handlerInstalled = false;
  _sessionId = null;
  _opts = null;
}

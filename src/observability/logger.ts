/**
 * gzal AI 1.0 — Structured Leveled Logger
 *
 * Features:
 *   - Levels: TRACE < DEBUG < INFO < WARN < ERROR < FATAL
 *   - Dual output: JSON (file, machine-readable) + pretty (TTY, human-readable)
 *   - Auto-rotation: new log file every day, max 7 files retained (~/.gzal/logs/)
 *   - NO_COLOR + non-TTY: JSON-only, no ANSI bleed into piped output
 *   - Structured fields: timestamp (ISO 8601), level, message, metadata, session_id, version
 *   - Zero external deps (node:fs, node:path, node:os only)
 *   - Singleton: getLogger() always returns the same instance
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const LEVEL_NUM: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

export interface LogEntry {
  ts: string;         // ISO 8601
  level: LogLevel;
  msg: string;
  session?: string;   // session ID, if set
  v: string;          // gzal version
  [key: string]: unknown;
}

export interface LoggerOptions {
  /** Minimum log level to emit. Default: 'info'. */
  level?: LogLevel;
  /** Directory for log files. Default: ~/.gzal/logs */
  logDir?: string;
  /** Max rotated log files to keep. Default: 7. */
  maxFiles?: number;
  /** Session ID injected into every log entry. */
  sessionId?: string;
  /** gzal version string. */
  version?: string;
  /** If true, skip writing to file (test mode). */
  noFile?: boolean;
}

// ---------------------------------------------------------------------------
// ANSI helpers (TTY-aware)
// ---------------------------------------------------------------------------

const IS_TTY = process.stderr.isTTY && process.env['NO_COLOR'] === undefined;

const ANSI = {
  reset:  '\x1b[0m',
  dim:    '\x1b[2m',
  bold:   '\x1b[1m',
  amber:  '\x1b[38;2;229;138;15m',
  yellow: '\x1b[33m',
  red:    '\x1b[31m',
  blue:   '\x1b[34m',
  green:  '\x1b[32m',
  purple: '\x1b[35m',
  cyan:   '\x1b[36m',
};

function color(code: string, s: string): string {
  return IS_TTY ? `${code}${s}${ANSI.reset}` : s;
}

const LEVEL_COLOR: Record<LogLevel, string> = {
  trace: ANSI.dim,
  debug: ANSI.blue,
  info:  ANSI.amber,
  warn:  ANSI.yellow,
  error: ANSI.red,
  fatal: ANSI.purple,
};

const LEVEL_LABEL: Record<LogLevel, string> = {
  trace: 'TRC',
  debug: 'DBG',
  info:  'INF',
  warn:  'WRN',
  error: 'ERR',
  fatal: 'FTL',
};

// ---------------------------------------------------------------------------
// Log rotation helpers
// ---------------------------------------------------------------------------

/** Returns YYYY-MM-DD in local time. */
function todayStr(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildLogPath(dir: string, dateStr: string): string {
  return join(dir, `gzal-${dateStr}.log`);
}

/**
 * Prune old log files, keeping the N most-recent by mtime.
 */
function pruneOldLogs(dir: string, maxFiles: number): void {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.startsWith('gzal-') && f.endsWith('.log'))
      .map((f) => ({ name: f, mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);

    for (const file of files.slice(maxFiles)) {
      try {
        unlinkSync(join(dir, file.name));
      } catch {
        // best-effort
      }
    }
  } catch {
    // directory not accessible — skip
  }
}

// ---------------------------------------------------------------------------
// Logger class
// ---------------------------------------------------------------------------

export class Logger {
  private readonly minLevel: number;
  private readonly logDir: string;
  private readonly maxFiles: number;
  // sessionId is not readonly so setSession can mutate it
  private sessionId: string | undefined;
  private readonly version: string;
  private readonly noFile: boolean;
  private currentDate: string;
  private currentLogPath: string | null;

  constructor(opts: LoggerOptions = {}) {
    this.minLevel = LEVEL_NUM[opts.level ?? 'info'];
    this.logDir = opts.logDir ?? join(homedir(), '.gzal', 'logs');
    this.maxFiles = opts.maxFiles ?? 7;
    this.sessionId = opts.sessionId;
    this.version = opts.version ?? '?';
    this.noFile = opts.noFile ?? false;
    this.currentDate = todayStr();
    this.currentLogPath = null;

    if (!this.noFile) {
      this.ensureLogDir();
      this.currentLogPath = buildLogPath(this.logDir, this.currentDate);
      pruneOldLogs(this.logDir, this.maxFiles);
    }
  }

  // ---------------------------------------------------------------------------
  // Public level methods
  // ---------------------------------------------------------------------------

  trace(msg: string, meta?: Record<string, unknown>): void { this.emit('trace', msg, meta); }
  debug(msg: string, meta?: Record<string, unknown>): void { this.emit('debug', msg, meta); }
  info (msg: string, meta?: Record<string, unknown>): void { this.emit('info',  msg, meta); }
  warn (msg: string, meta?: Record<string, unknown>): void { this.emit('warn',  msg, meta); }
  error(msg: string, meta?: Record<string, unknown>): void { this.emit('error', msg, meta); }
  fatal(msg: string, meta?: Record<string, unknown>): void { this.emit('fatal', msg, meta); }

  /**
   * Set or update session ID (called when a new TUI session begins).
   */
  setSession(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /**
   * Return the current log file path (or null in noFile mode).
   */
  get currentFile(): string | null {
    return this.currentLogPath;
  }

  /**
   * Return all log files in the log directory, sorted newest-first.
   */
  listLogFiles(): string[] {
    if (this.noFile || !existsSync(this.logDir)) return [];
    return readdirSync(this.logDir)
      .filter((f) => f.startsWith('gzal-') && f.endsWith('.log'))
      .map((f) => join(this.logDir, f))
      .sort()
      .reverse();
  }

  /**
   * Read the N most-recent lines from the current log file.
   * Returns raw JSON lines (not parsed).
   */
  tail(n = 50): string[] {
    if (!this.currentLogPath || !existsSync(this.currentLogPath)) return [];
    let raw = '';
    try {
      raw = readFileSync(this.currentLogPath, 'utf-8');
    } catch {
      return [];
    }
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n);
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private emit(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
    if (LEVEL_NUM[level] < this.minLevel) return;

    // Date rotation — if the day has rolled, update the path
    const today = todayStr();
    if (!this.noFile && today !== this.currentDate) {
      this.currentDate = today;
      this.currentLogPath = buildLogPath(this.logDir, today);
      pruneOldLogs(this.logDir, this.maxFiles);
    }

    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      msg,
      v: this.version,
      ...(this.sessionId ? { session: this.sessionId } : {}),
      ...(meta ?? {}),
    };

    // File output — one JSON line per entry
    if (!this.noFile && this.currentLogPath) {
      const line = JSON.stringify(entry) + '\n';
      try {
        appendFileSync(this.currentLogPath, line, 'utf-8');
      } catch {
        // best-effort — log dir may have been removed
      }
    }

    // Stderr pretty output (only for warn+ or when verbose/debug level set)
    if (LEVEL_NUM[level] >= LEVEL_NUM['warn'] || this.minLevel <= LEVEL_NUM['debug']) {
      this.prettyEmit(entry);
    }
  }

  private prettyEmit(entry: LogEntry): void {
    const timeStr = color(ANSI.dim, entry.ts.slice(11, 23)); // HH:MM:SS.mmm
    const lvlStr  = color(LEVEL_COLOR[entry.level] ?? '', LEVEL_LABEL[entry.level] ?? entry.level.toUpperCase());
    const msgStr  = entry.level === 'error' || entry.level === 'fatal'
      ? color(LEVEL_COLOR[entry.level] ?? '', entry.msg)
      : entry.msg;

    // Strip standard fields, pretty-print remaining as key=value
    const { ts: _ts, level: _level, msg: _msg, v: _v, session: _session, ...rest } = entry;
    const metaParts = Object.entries(rest).map(([k, val]) => {
      const valStr = typeof val === 'object' ? JSON.stringify(val) : String(val);
      return `${color(ANSI.cyan, k)}=${valStr}`;
    });

    const sessionTag = entry.session ? color(ANSI.dim, ` [${String(entry.session).slice(0, 8)}]`) : '';
    const metaStr = metaParts.length > 0 ? `  ${metaParts.join(' ')}` : '';

    process.stderr.write(`${timeStr} ${lvlStr}${sessionTag} ${msgStr}${metaStr}\n`);
  }

  private ensureLogDir(): void {
    if (!existsSync(this.logDir)) {
      mkdirSync(this.logDir, { recursive: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Module singleton
// ---------------------------------------------------------------------------

let _instance: Logger | null = null;

/**
 * Get or create the process-global logger singleton.
 * First call sets options; subsequent calls return the same instance.
 * Pass `reset: true` in opts to force recreation (test use only).
 */
export function getLogger(opts?: LoggerOptions & { reset?: boolean }): Logger {
  if (opts?.reset) {
    _instance = null;
  }
  if (!_instance) {
    _instance = new Logger(opts ?? {});
  }
  return _instance;
}

/**
 * Initialize the singleton with explicit options.
 * Must be called early in process startup (cli.ts main()).
 */
export function initLogger(opts: LoggerOptions): Logger {
  _instance = new Logger(opts);
  return _instance;
}

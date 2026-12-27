/**
 * gzal AI 1.0 — Session Persistence
 *
 * SQLite-backed session store (node:sqlite, Node 24 built-in, zero extra deps).
 * Falls back to JSON on older Node versions gracefully.
 *
 * Each session = one TUI run. On every turn, onSave() appends the updated
 * message history + cumulative token usage. On resume, loadSession() restores
 * them so the TUI starts with full context pre-loaded.
 *
 * CLI surface:
 *   gzal sessions                   — list recent sessions (newest first)
 *   gzal tui --resume <session-id>  — resume a prior session
 *
 * onSave wiring target in cli.ts cmdTui:
 *   onSave: (messages, usage) => sessionStore.save(sessionId, messages, usage),
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { TuiMessage } from './tui/index.js';
import type { TokenUsage } from './types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SessionRecord {
  id: string;
  createdAt: string;    // ISO 8601 — first save
  updatedAt: string;    // ISO 8601 — last save
  model: string;
  messageCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** First user message, truncated to 120 chars — summary for list view. */
  title: string;
}

export interface SessionData {
  record: SessionRecord;
  messages: TuiMessage[];
  usage: TokenUsage;
}

// ---------------------------------------------------------------------------
// SQLite optional backend (same pattern as memory/store.ts)
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SQLiteDB = any;

async function tryOpenSQLite(dbPath: string): Promise<SQLiteDB | null> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id          TEXT PRIMARY KEY,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        model       TEXT NOT NULL DEFAULT '',
        title       TEXT NOT NULL DEFAULT '',
        msg_count   INTEGER NOT NULL DEFAULT 0,
        in_tokens   INTEGER NOT NULL DEFAULT 0,
        out_tokens  INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

      CREATE TABLE IF NOT EXISTS session_data (
        session_id  TEXT PRIMARY KEY,
        messages    TEXT NOT NULL,
        usage       TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
    `);
    return db;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// JSON fallback store
// ---------------------------------------------------------------------------

interface JsonStore {
  sessions: Record<string, { record: SessionRecord; messages: TuiMessage[]; usage: TokenUsage }>;
}

// ---------------------------------------------------------------------------
// SessionStore class
// ---------------------------------------------------------------------------

export class SessionStore {
  private readonly gzalHome: string;
  private readonly dbPath: string;
  private readonly jsonPath: string;
  private db: SQLiteDB | null = null;
  private jsonFallback: JsonStore | null = null;
  private initialized = false;

  constructor(homePath?: string) {
    this.gzalHome = homePath ?? join(homedir(), '.gzal');
    this.dbPath = join(this.gzalHome, 'sessions.db');
    this.jsonPath = join(this.gzalHome, 'sessions.json');
  }

  // ---------------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------------

  private async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (!existsSync(this.gzalHome)) {
      await mkdir(this.gzalHome, { recursive: true });
    }

    this.db = await tryOpenSQLite(this.dbPath);

    if (!this.db) {
      // JSON fallback
      if (existsSync(this.jsonPath)) {
        try {
          const raw = await readFile(this.jsonPath, 'utf-8');
          this.jsonFallback = JSON.parse(raw) as JsonStore;
        } catch {
          this.jsonFallback = { sessions: {} };
        }
      } else {
        this.jsonFallback = { sessions: {} };
      }
    }
  }

  private async persistJson(): Promise<void> {
    if (!this.jsonFallback) return;
    await writeFile(this.jsonPath, JSON.stringify(this.jsonFallback, null, 2), 'utf-8');
  }

  // ---------------------------------------------------------------------------
  // newSessionId — generate a fresh session ID for this TUI run
  // ---------------------------------------------------------------------------

  newSessionId(): string {
    return randomUUID();
  }

  // ---------------------------------------------------------------------------
  // save — called by TuiDeps.onSave on every turn
  // ---------------------------------------------------------------------------

  async save(sessionId: string, messages: TuiMessage[], usage: TokenUsage, model?: string): Promise<void> {
    await this.init();

    const now = new Date().toISOString();
    const title = deriveTitle(messages);
    const msgCount = messages.length;
    const inTokens = usage.inputTokens;
    const outTokens = usage.outputTokens;
    const modelStr = model ?? '';

    if (this.db) {
      // Upsert session record
      const existing = this.db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId) as
        | { id: string }
        | undefined;

      if (existing) {
        this.db
          .prepare(
            `UPDATE sessions SET updated_at=?, model=?, title=?, msg_count=?, in_tokens=?, out_tokens=?
             WHERE id=?`,
          )
          .run(now, modelStr, title, msgCount, inTokens, outTokens, sessionId);
      } else {
        this.db
          .prepare(
            `INSERT INTO sessions (id, created_at, updated_at, model, title, msg_count, in_tokens, out_tokens)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(sessionId, now, now, modelStr, title, msgCount, inTokens, outTokens);
      }

      // Upsert session data
      const messagesJson = JSON.stringify(messages);
      const usageJson = JSON.stringify(usage);
      const existingData = this.db
        .prepare('SELECT session_id FROM session_data WHERE session_id = ?')
        .get(sessionId) as { session_id: string } | undefined;

      if (existingData) {
        this.db
          .prepare('UPDATE session_data SET messages=?, usage=? WHERE session_id=?')
          .run(messagesJson, usageJson, sessionId);
      } else {
        this.db
          .prepare('INSERT INTO session_data (session_id, messages, usage) VALUES (?, ?, ?)')
          .run(sessionId, messagesJson, usageJson);
      }
    } else if (this.jsonFallback) {
      const existing = this.jsonFallback.sessions[sessionId];
      const createdAt = existing?.record.createdAt ?? now;

      this.jsonFallback.sessions[sessionId] = {
        record: {
          id: sessionId,
          createdAt,
          updatedAt: now,
          model: modelStr,
          title,
          messageCount: msgCount,
          totalInputTokens: inTokens,
          totalOutputTokens: outTokens,
        },
        messages,
        usage,
      };

      await this.persistJson();
    }
  }

  // ---------------------------------------------------------------------------
  // load — restore a session by ID
  // ---------------------------------------------------------------------------

  async load(sessionId: string): Promise<SessionData | null> {
    await this.init();

    if (this.db) {
      const record = this.db
        .prepare('SELECT * FROM sessions WHERE id = ?')
        .get(sessionId) as
        | {
            id: string;
            created_at: string;
            updated_at: string;
            model: string;
            title: string;
            msg_count: number;
            in_tokens: number;
            out_tokens: number;
          }
        | undefined;

      if (!record) return null;

      const data = this.db
        .prepare('SELECT messages, usage FROM session_data WHERE session_id = ?')
        .get(sessionId) as { messages: string; usage: string } | undefined;

      if (!data) return null;

      return {
        record: mapRecord(record),
        messages: JSON.parse(data.messages) as TuiMessage[],
        usage: JSON.parse(data.usage) as TokenUsage,
      };
    } else if (this.jsonFallback) {
      const entry = this.jsonFallback.sessions[sessionId];
      if (!entry) return null;
      return entry as SessionData;
    }

    return null;
  }

  // ---------------------------------------------------------------------------
  // list — recent sessions for `gzal sessions`
  // ---------------------------------------------------------------------------

  async list(limit = 20): Promise<SessionRecord[]> {
    await this.init();

    if (this.db) {
      const rows = this.db
        .prepare(
          `SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(limit) as Array<{
          id: string;
          created_at: string;
          updated_at: string;
          model: string;
          title: string;
          msg_count: number;
          in_tokens: number;
          out_tokens: number;
        }>;

      return rows.map(mapRecord);
    } else if (this.jsonFallback) {
      return Object.values(this.jsonFallback.sessions)
        .map((e) => e.record)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
    }

    return [];
  }

  // ---------------------------------------------------------------------------
  // delete — remove a session
  // ---------------------------------------------------------------------------

  async delete(sessionId: string): Promise<boolean> {
    await this.init();

    if (this.db) {
      const result = this.db
        .prepare('DELETE FROM sessions WHERE id = ?')
        .run(sessionId) as { changes: number };
      this.db.prepare('DELETE FROM session_data WHERE session_id = ?').run(sessionId);
      return result.changes > 0;
    } else if (this.jsonFallback) {
      const existed = sessionId in this.jsonFallback.sessions;
      delete this.jsonFallback.sessions[sessionId];
      if (existed) await this.persistJson();
      return existed;
    }

    return false;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function deriveTitle(messages: TuiMessage[]): string {
  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .filter((p) => p.type === 'text')
            .map((p) => p.text ?? '')
            .join(' ');
      return text.slice(0, 120).replace(/\n/g, ' ').trim();
    }
  }
  return '(no user message)';
}

function mapRecord(row: {
  id: string;
  created_at: string;
  updated_at: string;
  model: string;
  title: string;
  msg_count: number;
  in_tokens: number;
  out_tokens: number;
}): SessionRecord {
  return {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    model: row.model,
    title: row.title,
    messageCount: row.msg_count,
    totalInputTokens: row.in_tokens,
    totalOutputTokens: row.out_tokens,
  };
}

// ---------------------------------------------------------------------------
// Module-level singleton for cli.ts convenience
// ---------------------------------------------------------------------------

let _store: SessionStore | null = null;

/**
 * Get or create the module-level SessionStore singleton.
 * Uses the default ~/.gzal path unless overridden.
 */
export function getSessionStore(homePath?: string): SessionStore {
  if (!_store) {
    _store = new SessionStore(homePath);
  }
  return _store;
}

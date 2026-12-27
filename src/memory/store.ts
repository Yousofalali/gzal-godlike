/**
 * gzal AI 1.0 — Persistent Memory Store
 *
 * Stores EvolveMemoryEntry records in ~/.gzal/memory.json (JSON, always-on).
 * SQLite backend via node:sqlite (Node 24 built-in, zero extra deps) is
 * activated automatically when the JSON store grows past 500 entries —
 * it's faster for keyword recall at scale but degrades gracefully to JSON.
 *
 * Keyword-based semantic recall (v1):
 *   search('deploy') returns entries whose lesson, tags, or keywords contain
 *   the term, ranked by recency then keyword density.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MemorySource = 'loop_output' | 'user_feedback' | 'correction' | 'manual';

export interface EvolveMemoryEntry {
  id: string;
  timestamp: string;   // ISO 8601
  lesson: string;      // The distilled lesson text
  source: MemorySource;
  tags: string[];      // High-level categories: 'deploy', 'error', 'pattern', etc.
  keywords: string[];  // Extracted keywords for recall
  sessionId?: string;
  loopStatus?: string; // 'complete' | 'error' | 'max_iterations' | undefined
}

// Omit auto-generated fields when creating entries
export type NewMemoryEntry = Omit<EvolveMemoryEntry, 'id' | 'timestamp'>;

// ---------------------------------------------------------------------------
// SQLite optional backend
// ---------------------------------------------------------------------------

// node:sqlite is available in Node 22.5+ (experimental) and stable in Node 24.
// We try to import it; if it fails (older Node), we silently fall back to JSON.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SQLiteDB = any;

async function tryOpenSQLite(dbPath: string): Promise<SQLiteDB | null> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    // Create table if not exists
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        lesson TEXT NOT NULL,
        source TEXT NOT NULL,
        tags TEXT NOT NULL,
        keywords TEXT NOT NULL,
        sessionId TEXT,
        loopStatus TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_timestamp ON memory(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_source ON memory(source);
    `);
    return db;
  } catch {
    return null; // Node <22.5 or sqlite not available — fallback to JSON
  }
}

// ---------------------------------------------------------------------------
// Keyword extraction
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'is', 'was', 'are', 'were', 'be', 'been',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'can', 'that', 'this', 'it', 'its', 'not',
  'no', 'so', 'if', 'then', 'than', 'as', 'up', 'out', 'when', 'how',
]);

export function extractKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s\-_]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .filter((w, i, arr) => arr.indexOf(w) === i) // unique
    .slice(0, 20); // cap at 20 keywords per entry
}

// ---------------------------------------------------------------------------
// MemoryStore class
// ---------------------------------------------------------------------------

export class MemoryStore {
  private readonly gzalHome: string;
  private readonly jsonPath: string;
  private readonly sqlitePath: string;
  private entries: EvolveMemoryEntry[] = [];
  private db: SQLiteDB | null = null;
  private loaded = false;
  private readonly SQLITE_THRESHOLD = 500; // switch to SQLite above this count

  constructor(homePath?: string) {
    this.gzalHome = homePath ?? join(homedir(), '.gzal');
    this.jsonPath = join(this.gzalHome, 'memory.json');
    this.sqlitePath = join(this.gzalHome, 'memory.db');
  }

  // ---------------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------------

  async load(): Promise<void> {
    if (this.loaded) return;

    // Ensure ~/.gzal/ directory exists
    if (!existsSync(this.gzalHome)) {
      await mkdir(this.gzalHome, { recursive: true });
    }

    // Load existing JSON entries
    if (existsSync(this.jsonPath)) {
      try {
        const raw = await readFile(this.jsonPath, 'utf-8');
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          this.entries = parsed as EvolveMemoryEntry[];
        }
      } catch {
        // Corrupt JSON — start fresh but preserve the bad file
        const backup = `${this.jsonPath}.bak.${Date.now()}`;
        try {
          const raw = await readFile(this.jsonPath, 'utf-8');
          await writeFile(backup, raw, 'utf-8');
        } catch {
          // ignore backup failure
        }
        this.entries = [];
      }
    }

    // Open SQLite if entry count warrants it or db already exists
    if (this.entries.length >= this.SQLITE_THRESHOLD || existsSync(this.sqlitePath)) {
      this.db = await tryOpenSQLite(this.sqlitePath);
      if (this.db && this.entries.length > 0) {
        // Migrate JSON entries to SQLite
        await this._migrateToSQLite();
      }
    }

    this.loaded = true;
  }

  private async _migrateToSQLite(): Promise<void> {
    if (!this.db) return;
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO memory (id, timestamp, lesson, source, tags, keywords, sessionId, loopStatus)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const e of this.entries) {
      insert.run(
        e.id,
        e.timestamp,
        e.lesson,
        e.source,
        JSON.stringify(e.tags),
        JSON.stringify(e.keywords),
        e.sessionId ?? null,
        e.loopStatus ?? null,
      );
    }
    // Once migrated, JSON is redundant but we keep it as backup
  }

  // ---------------------------------------------------------------------------
  // Write
  // ---------------------------------------------------------------------------

  async add(entry: NewMemoryEntry): Promise<EvolveMemoryEntry> {
    await this.load();

    const full: EvolveMemoryEntry = {
      ...entry,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      // Auto-extract keywords from lesson if none provided
      keywords:
        entry.keywords.length > 0
          ? entry.keywords
          : extractKeywords(entry.lesson),
    };

    if (this.db) {
      // Write to SQLite
      const insert = this.db.prepare(`
        INSERT INTO memory (id, timestamp, lesson, source, tags, keywords, sessionId, loopStatus)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run(
        full.id,
        full.timestamp,
        full.lesson,
        full.source,
        JSON.stringify(full.tags),
        JSON.stringify(full.keywords),
        full.sessionId ?? null,
        full.loopStatus ?? null,
      );
    } else {
      this.entries.push(full);
      // Check if we should upgrade to SQLite
      if (this.entries.length >= this.SQLITE_THRESHOLD && !this.db) {
        this.db = await tryOpenSQLite(this.sqlitePath);
        if (this.db) {
          await this._migrateToSQLite();
        }
      }
    }

    // Always persist JSON (SQLite is secondary index, JSON is source of truth)
    await this.persist();
    return full;
  }

  // ---------------------------------------------------------------------------
  // Persist
  // ---------------------------------------------------------------------------

  async persist(): Promise<void> {
    await this.load();
    const toWrite = this.db ? await this._loadAllFromSQLite() : this.entries;
    await writeFile(this.jsonPath, JSON.stringify(toWrite, null, 2), 'utf-8');
  }

  private async _loadAllFromSQLite(): Promise<EvolveMemoryEntry[]> {
    if (!this.db) return this.entries;
    const rows = this.db
      .prepare('SELECT * FROM memory ORDER BY timestamp DESC')
      .all() as Array<Record<string, string | null>>;
    return rows.map(this._rowToEntry);
  }

  private _rowToEntry(row: Record<string, string | null>): EvolveMemoryEntry {
    return {
      id: row['id'] as string,
      timestamp: row['timestamp'] as string,
      lesson: row['lesson'] as string,
      source: row['source'] as MemorySource,
      tags: JSON.parse((row['tags'] as string) || '[]') as string[],
      keywords: JSON.parse((row['keywords'] as string) || '[]') as string[],
      sessionId: row['sessionId'] ?? undefined,
      loopStatus: row['loopStatus'] ?? undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // Read — recent
  // ---------------------------------------------------------------------------

  async recent(n = 10): Promise<EvolveMemoryEntry[]> {
    await this.load();

    if (this.db) {
      const rows = this.db
        .prepare('SELECT * FROM memory ORDER BY timestamp DESC LIMIT ?')
        .all(n) as Array<Record<string, string | null>>;
      return rows.map(this._rowToEntry.bind(this));
    }

    return [...this.entries]
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, n);
  }

  // ---------------------------------------------------------------------------
  // Read — keyword search (v1: term matching with density scoring)
  // ---------------------------------------------------------------------------

  async search(keyword: string, limit = 10): Promise<EvolveMemoryEntry[]> {
    await this.load();

    const term = keyword.toLowerCase().trim();
    if (!term) return this.recent(limit);

    const terms = term.split(/\s+/).filter((t) => t.length > 1);

    if (this.db) {
      // SQLite LIKE search across lesson + keywords
      const likeConditions = terms
        .map(() => '(lower(lesson) LIKE ? OR lower(keywords) LIKE ? OR lower(tags) LIKE ?)')
        .join(' AND ');
      const params: string[] = terms.flatMap((t) => [`%${t}%`, `%${t}%`, `%${t}%`]);

      const rows = this.db
        .prepare(
          `SELECT * FROM memory WHERE ${likeConditions} ORDER BY timestamp DESC LIMIT ?`,
        )
        .all(...params, limit) as Array<Record<string, string | null>>;
      return rows.map(this._rowToEntry.bind(this));
    }

    // JSON path: score each entry
    const scored = this.entries.map((entry) => {
      let score = 0;
      const entryText = [
        entry.lesson,
        ...entry.tags,
        ...entry.keywords,
      ]
        .join(' ')
        .toLowerCase();

      for (const t of terms) {
        const occurrences = (entryText.match(new RegExp(t, 'g')) ?? []).length;
        score += occurrences;
        // Bonus for keyword field exact match
        if (entry.keywords.some((k) => k.includes(t))) score += 2;
        if (entry.tags.some((tag) => tag.includes(t))) score += 3;
      }

      return { entry, score };
    });

    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.entry.timestamp.localeCompare(a.entry.timestamp);
      })
      .slice(0, limit)
      .map((s) => s.entry);
  }

  // ---------------------------------------------------------------------------
  // Stats
  // ---------------------------------------------------------------------------

  async count(): Promise<number> {
    await this.load();
    if (this.db) {
      const row = this.db.prepare('SELECT COUNT(*) as n FROM memory').get() as { n: number };
      return row.n;
    }
    return this.entries.length;
  }

  async countBySource(): Promise<Record<MemorySource, number>> {
    await this.load();
    const counts: Record<MemorySource, number> = {
      loop_output: 0,
      user_feedback: 0,
      correction: 0,
      manual: 0,
    };

    if (this.db) {
      const rows = this.db
        .prepare('SELECT source, COUNT(*) as n FROM memory GROUP BY source')
        .all() as Array<{ source: string; n: number }>;
      for (const row of rows) {
        const src = row.source as MemorySource;
        if (src in counts) counts[src] = row.n;
      }
    } else {
      for (const entry of this.entries) {
        if (entry.source in counts) counts[entry.source]++;
      }
    }

    return counts;
  }
}

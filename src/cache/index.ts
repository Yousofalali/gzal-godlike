/**
 * gzal Cache module — disk-backed response/prompt cache + CWD file/symbol index.
 *
 * Three components:
 *
 * 1. ResponseCache  — keyed by SHA-256(prompt + model + systemPrompt).
 *    Entries are stored in ~/.gzal/cache/<key>.json.  TTL configurable (default 24h).
 *    Used by Orchestrator to short-circuit repeated identical calls.
 *
 * 2. RepoIndex  — file + symbol index of the CWD repo for fast retrieval.
 *    Walks the CWD on first call, builds an in-memory map of:
 *      - All file paths (with size, mtime, language guess)
 *      - Top-level exports/symbols extracted via lightweight regex scan
 *        (TS/JS: export function/class/const/type/interface/enum, Python: def/class)
 *    Stored as ~/.gzal/cache/repo-index-<cwdHash>.json for persistence.
 *    Incremental re-index: fs.watch detects changes, queues debounced re-scan of
 *    changed files only.
 *
 * 3. CacheContext  — assembles context from both sources for the Orchestrator's
 *    system prompt.  Returns relevant file paths + symbol stubs given a query.
 *
 * Wire into Orchestrator (wiring line):
 *   const cache = new CacheContext({ cwd, config });
 *   await cache.init();
 *   // in buildSystemPrompt():
 *   const ctx = await cache.contextFor(task);
 *   systemPrompt += ctx.toPromptSection();
 *   // before provider.complete():
 *   const hit = await cache.responseCache.get({ prompt: fullPrompt, model, systemPrompt });
 *   if (hit) return hit;
 *   const response = await provider.complete(...);
 *   await cache.responseCache.set({ prompt: fullPrompt, model, systemPrompt }, response);
 *
 * Env vars:
 *   GZAL_CACHE_TTL_HOURS  — override TTL (default: 24)
 *   GZAL_CACHE_DISABLED   — set to '1' to bypass cache reads/writes (still indexes)
 *   GZAL_INDEX_MAX_FILES  — override max files indexed per repo (default: 10000)
 */

import {
  createHash,
} from 'node:crypto';
import {
  Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, extname, basename } from 'node:path';
import { homedir } from 'node:os';
import type { CompletionResponse } from '../types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TTL_HOURS = 24;
const DEFAULT_MAX_FILES = 10_000;
const DEBOUNCE_MS = 300;

// Languages we extract symbols from (regex-based, zero deps)
const SYMBOL_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py']);

// Paths to always skip during indexing
const INDEX_SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', '.nuxt', 'dist', 'build', '.turbo',
  'out', 'coverage', '.cache', 'tmp', '__pycache__', '.venv', 'venv',
]);

// ---------------------------------------------------------------------------
// ResponseCache
// ---------------------------------------------------------------------------

export interface ResponseCacheKey {
  /** The full prompt text sent to the model (user message). */
  prompt: string;
  /** Model identifier string. */
  model: string;
  /** System prompt injected at the start (may be omitted for consistency). */
  systemPrompt?: string;
  /** Optional scope key — use to namespace cache by project/task. */
  scope?: string;
}

export interface ResponseCacheEntry {
  key: string;            // SHA-256 hex of the key fields
  storedAt: string;       // ISO 8601
  expiresAt: string;      // ISO 8601
  model: string;
  response: CompletionResponse;
}

export interface ResponseCacheOptions {
  /** Path to cache directory. Defaults to ~/.gzal/cache/responses. */
  cacheDir?: string;
  /** TTL in hours. Defaults to 24 (or GZAL_CACHE_TTL_HOURS env). */
  ttlHours?: number;
  /** Whether cache is completely disabled. Defaults to false. */
  disabled?: boolean;
}

export class ResponseCache {
  private readonly cacheDir: string;
  private readonly ttlMs: number;
  private readonly disabled: boolean;

  constructor(opts: ResponseCacheOptions = {}) {
    const ttlHours =
      opts.ttlHours ??
      (process.env['GZAL_CACHE_TTL_HOURS']
        ? parseInt(process.env['GZAL_CACHE_TTL_HOURS']!, 10)
        : DEFAULT_TTL_HOURS);

    this.cacheDir =
      opts.cacheDir ??
      join(homedir(), '.gzal', 'cache', 'responses');

    this.ttlMs = ttlHours * 60 * 60 * 1000;

    this.disabled =
      opts.disabled ??
      process.env['GZAL_CACHE_DISABLED'] === '1';

    if (!this.disabled) {
      mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  // -------------------------------------------------------------------------
  // Key computation
  // -------------------------------------------------------------------------

  static computeKey(key: ResponseCacheKey): string {
    const payload = JSON.stringify({
      prompt: key.prompt,
      model: key.model,
      systemPrompt: key.systemPrompt ?? '',
      scope: key.scope ?? '',
    });
    return createHash('sha256').update(payload, 'utf-8').digest('hex');
  }

  private entryPath(keyHex: string): string {
    // Use first 2 hex chars as subdirectory to avoid flat-dir performance issues
    const dir = join(this.cacheDir, keyHex.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    return join(dir, `${keyHex}.json`);
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async get(key: ResponseCacheKey): Promise<CompletionResponse | null> {
    if (this.disabled) return null;

    const keyHex = ResponseCache.computeKey(key);
    const path = this.entryPath(keyHex);

    if (!existsSync(path)) return null;

    let entry: ResponseCacheEntry;
    try {
      const raw = await readFile(path, 'utf-8');
      entry = JSON.parse(raw) as ResponseCacheEntry;
    } catch {
      return null;
    }

    // Check expiry
    if (Date.now() > new Date(entry.expiresAt).getTime()) {
      try { unlinkSync(path); } catch { /* non-fatal */ }
      return null;
    }

    return entry.response;
  }

  // -------------------------------------------------------------------------
  // Write
  // -------------------------------------------------------------------------

  async set(key: ResponseCacheKey, response: CompletionResponse): Promise<void> {
    if (this.disabled) return;

    const keyHex = ResponseCache.computeKey(key);
    const path = this.entryPath(keyHex);

    const now = new Date();
    const entry: ResponseCacheEntry = {
      key: keyHex,
      storedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.ttlMs).toISOString(),
      model: key.model,
      response,
    };

    await writeFile(path, JSON.stringify(entry, null, 2), 'utf-8');
  }

  // -------------------------------------------------------------------------
  // Invalidation
  // -------------------------------------------------------------------------

  /** Invalidate a single entry by key. */
  async invalidate(key: ResponseCacheKey): Promise<boolean> {
    const keyHex = ResponseCache.computeKey(key);
    const path = this.entryPath(keyHex);
    if (!existsSync(path)) return false;
    try { unlinkSync(path); return true; } catch { return false; }
  }

  /** Remove all expired entries from disk. Returns count removed. */
  purgeExpired(): number {
    if (this.disabled) return 0;
    let removed = 0;
    try {
      const subdirs = readdirSync(this.cacheDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(this.cacheDir, d.name));

      for (const subdir of subdirs) {
        for (const file of readdirSync(subdir)) {
          if (!file.endsWith('.json')) continue;
          const fp = join(subdir, file);
          try {
            const raw = readFileSync(fp, 'utf-8');
            const entry = JSON.parse(raw) as ResponseCacheEntry;
            if (Date.now() > new Date(entry.expiresAt).getTime()) {
              unlinkSync(fp);
              removed++;
            }
          } catch {
            // Corrupt entry — remove it
            try { unlinkSync(fp); removed++; } catch { /* ignore */ }
          }
        }
      }
    } catch {
      // Non-fatal — cache dir may not exist yet
    }
    return removed;
  }

  /** Stats: count of valid (non-expired) entries on disk. */
  stats(): { total: number; expired: number; validBytes: number } {
    if (this.disabled) return { total: 0, expired: 0, validBytes: 0 };
    let total = 0;
    let expired = 0;
    let validBytes = 0;

    try {
      const subdirs = readdirSync(this.cacheDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(this.cacheDir, d.name));

      for (const subdir of subdirs) {
        for (const file of readdirSync(subdir)) {
          if (!file.endsWith('.json')) continue;
          const fp = join(subdir, file);
          total++;
          try {
            const stat = statSync(fp);
            const raw = readFileSync(fp, 'utf-8');
            const entry = JSON.parse(raw) as ResponseCacheEntry;
            if (Date.now() > new Date(entry.expiresAt).getTime()) {
              expired++;
            } else {
              validBytes += stat.size;
            }
          } catch {
            expired++;
          }
        }
      }
    } catch {
      // ignore
    }

    return { total, expired, validBytes };
  }
}

// ---------------------------------------------------------------------------
// RepoIndex — file + symbol index
// ---------------------------------------------------------------------------

export type SymbolKind =
  | 'function'
  | 'class'
  | 'const'
  | 'type'
  | 'interface'
  | 'enum'
  | 'export'
  | 'default';

export interface SymbolEntry {
  name: string;
  kind: SymbolKind;
  line: number;
  /** Exported = true for `export ...`. */
  exported: boolean;
}

export type FileLanguage =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'json'
  | 'markdown'
  | 'css'
  | 'html'
  | 'yaml'
  | 'shell'
  | 'other';

export interface FileEntry {
  /** Path relative to CWD root. */
  path: string;
  language: FileLanguage;
  /** File size in bytes. */
  bytes: number;
  /** mtime as ISO string. */
  mtime: string;
  /** Extracted top-level symbols (only for SYMBOL_EXTS). */
  symbols: SymbolEntry[];
}

export interface RepoIndexData {
  /** CWD that was indexed. */
  cwd: string;
  /** SHA-256 of cwd string (for cache filename). */
  cwdHash: string;
  /** ISO timestamp of last full index. */
  indexedAt: string;
  /** Total files indexed. */
  fileCount: number;
  files: Record<string, FileEntry>;  // key = relative path
}

export interface RepoIndexOptions {
  cwd: string;
  /** Max files to index. Default: 10000 (or GZAL_INDEX_MAX_FILES). */
  maxFiles?: number;
  /** Directory for persisted index. Defaults to ~/.gzal/cache/index. */
  indexDir?: string;
  /** Watch for changes and incrementally re-index. Default: true. */
  watch?: boolean;
  /** Extra directories to skip (in addition to defaults). */
  skipDirs?: string[];
}

function guessLanguage(filePath: string): FileLanguage {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case '.ts': case '.tsx': return 'typescript';
    case '.js': case '.jsx': case '.mjs': case '.cjs': return 'javascript';
    case '.py': return 'python';
    case '.json': return 'json';
    case '.md': case '.mdx': return 'markdown';
    case '.css': case '.scss': case '.sass': case '.less': return 'css';
    case '.html': case '.htm': return 'html';
    case '.yaml': case '.yml': return 'yaml';
    case '.sh': case '.bash': case '.zsh': return 'shell';
    default: return 'other';
  }
}

function extractSymbols(content: string, lang: FileLanguage): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const lines = content.split('\n');

  if (lang === 'typescript' || lang === 'javascript') {
    const patterns: Array<{ re: RegExp; kind: SymbolKind }> = [
      { re: /^export\s+(?:async\s+)?function\s+(\w+)/, kind: 'function' },
      { re: /^export\s+class\s+(\w+)/, kind: 'class' },
      { re: /^export\s+(?:const|let|var)\s+(\w+)/, kind: 'const' },
      { re: /^export\s+type\s+(\w+)/, kind: 'type' },
      { re: /^export\s+interface\s+(\w+)/, kind: 'interface' },
      { re: /^export\s+enum\s+(\w+)/, kind: 'enum' },
      { re: /^export\s+default\s+(?:function\s+)?(\w*)/, kind: 'default' },
      // Non-exported top-level functions/classes
      { re: /^(?:async\s+)?function\s+(\w+)/, kind: 'function' },
      { re: /^class\s+(\w+)/, kind: 'class' },
      { re: /^const\s+(\w+)/, kind: 'const' },
    ];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      for (const { re, kind } of patterns) {
        const m = line.match(re);
        if (m) {
          const name = m[1] ?? '(anonymous)';
          if (name.length === 0) continue;
          const exported = line.trimStart().startsWith('export');
          // Avoid duplicates (e.g. export function matches both patterns)
          if (!symbols.some((s) => s.name === name && s.line === i + 1)) {
            symbols.push({ name, kind, line: i + 1, exported });
          }
          break;
        }
      }
    }
  } else if (lang === 'python') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const fnMatch = line.match(/^(?:async\s+)?def\s+(\w+)/);
      const clsMatch = line.match(/^class\s+(\w+)/);
      if (fnMatch) {
        symbols.push({
          name: fnMatch[1]!,
          kind: 'function',
          line: i + 1,
          exported: !fnMatch[1]!.startsWith('_'),
        });
      } else if (clsMatch) {
        symbols.push({
          name: clsMatch[1]!,
          kind: 'class',
          line: i + 1,
          exported: !clsMatch[1]!.startsWith('_'),
        });
      }
    }
  }

  return symbols.slice(0, 100); // cap per-file to avoid huge index entries
}

function indexFile(cwd: string, absPath: string): FileEntry {
  const relPath = relative(cwd, absPath).replace(/\\/g, '/');
  const lang = guessLanguage(absPath);
  let bytes = 0;
  let mtime = new Date().toISOString();
  let symbols: SymbolEntry[] = [];

  try {
    const stat = statSync(absPath);
    bytes = stat.size;
    mtime = stat.mtime.toISOString();

    if (SYMBOL_EXTS.has(extname(absPath).toLowerCase()) && stat.size < 256_000) {
      const content = readFileSync(absPath, 'utf-8');
      symbols = extractSymbols(content, lang);
    }
  } catch {
    // non-fatal — file may have been deleted between discovery and read
  }

  return { path: relPath, language: lang, bytes, mtime, symbols };
}

function walkDir(
  dir: string,
  skipDirs: Set<string>,
  maxFiles: number,
  collected: string[],
): void {
  if (collected.length >= maxFiles) return;

  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as unknown as Dirent[];
  } catch {
    return; // permission denied or dir removed
  }

  for (const entry of entries) {
    if (collected.length >= maxFiles) break;
    const name = String(entry.name);

    // Hidden dirs (except .github/.claude) and skip list
    if (entry.isDirectory()) {
      if (
        skipDirs.has(name) ||
        (name.startsWith('.') && name !== '.github' && name !== '.claude')
      ) continue;
      walkDir(join(dir, name), skipDirs, maxFiles, collected);
    } else if (entry.isFile()) {
      // Skip obviously binary/large files by extension
      const ext = extname(name).toLowerCase();
      const skipExts = new Set([
        '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico',
        '.pdf', '.zip', '.tar', '.gz', '.bz2', '.7z', '.exe', '.dll',
        '.wasm', '.map', '.lock', '.lockb',
      ]);
      if (!skipExts.has(ext)) {
        collected.push(join(dir, name));
      }
    }
  }
}

export class RepoIndex {
  private readonly cwd: string;
  private readonly maxFiles: number;
  private readonly indexDir: string;
  private readonly skipDirs: Set<string>;
  private readonly enableWatch: boolean;
  private data: RepoIndexData | null = null;
  private watcher: ReturnType<typeof watch> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingChanges = new Set<string>();

  constructor(opts: RepoIndexOptions) {
    this.cwd = opts.cwd;
    this.maxFiles =
      opts.maxFiles ??
      (process.env['GZAL_INDEX_MAX_FILES']
        ? parseInt(process.env['GZAL_INDEX_MAX_FILES']!, 10)
        : DEFAULT_MAX_FILES);
    this.indexDir =
      opts.indexDir ?? join(homedir(), '.gzal', 'cache', 'index');
    this.skipDirs = new Set([
      ...INDEX_SKIP_DIRS,
      ...(opts.skipDirs ?? []),
    ]);
    this.enableWatch = opts.watch ?? true;

    mkdirSync(this.indexDir, { recursive: true });
  }

  // -------------------------------------------------------------------------
  // CWD hash (filename-safe)
  // -------------------------------------------------------------------------

  private static cwdHash(cwd: string): string {
    return createHash('sha256').update(cwd, 'utf-8').digest('hex').slice(0, 16);
  }

  private get persistPath(): string {
    return join(this.indexDir, `repo-index-${RepoIndex.cwdHash(this.cwd)}.json`);
  }

  // -------------------------------------------------------------------------
  // Init — load from disk or build fresh
  // -------------------------------------------------------------------------

  async init(): Promise<void> {
    // Try to load existing index
    if (existsSync(this.persistPath)) {
      try {
        const raw = await readFile(this.persistPath, 'utf-8');
        const loaded = JSON.parse(raw) as RepoIndexData;
        if (loaded.cwd === this.cwd) {
          this.data = loaded;
        }
      } catch {
        // Corrupt index — rebuild
      }
    }

    if (!this.data) {
      await this.buildFullIndex();
    }

    if (this.enableWatch) {
      this.startWatcher();
    }
  }

  // -------------------------------------------------------------------------
  // Full index build
  // -------------------------------------------------------------------------

  async buildFullIndex(): Promise<void> {
    const files: string[] = [];
    walkDir(this.cwd, this.skipDirs, this.maxFiles, files);

    const fileMap: Record<string, FileEntry> = {};
    for (const absPath of files) {
      const entry = indexFile(this.cwd, absPath);
      fileMap[entry.path] = entry;
    }

    this.data = {
      cwd: this.cwd,
      cwdHash: RepoIndex.cwdHash(this.cwd),
      indexedAt: new Date().toISOString(),
      fileCount: Object.keys(fileMap).length,
      files: fileMap,
    };

    await this.persist();
  }

  // -------------------------------------------------------------------------
  // Incremental re-index (called on file change events)
  // -------------------------------------------------------------------------

  private async reindexFiles(changedAbsPaths: string[]): Promise<void> {
    if (!this.data) {
      await this.buildFullIndex();
      return;
    }

    for (const absPath of changedAbsPaths) {
      const relPath = relative(this.cwd, absPath).replace(/\\/g, '/');
      if (!existsSync(absPath)) {
        // File deleted
        delete this.data.files[relPath];
      } else {
        const entry = indexFile(this.cwd, absPath);
        this.data.files[relPath] = entry;
      }
    }

    this.data.fileCount = Object.keys(this.data.files).length;
    this.data.indexedAt = new Date().toISOString();
    await this.persist();
  }

  // -------------------------------------------------------------------------
  // Watcher
  // -------------------------------------------------------------------------

  private startWatcher(): void {
    try {
      this.watcher = watch(
        this.cwd,
        { recursive: true, persistent: false },
        (_event, filename) => {
          if (!filename) return;
          // Convert windows backslashes
          const rel = filename.replace(/\\/g, '/');
          // Skip index/cache dirs and node_modules
          if (
            rel.includes('node_modules/') ||
            rel.includes('.git/') ||
            rel.includes('dist/') ||
            rel.startsWith('.gzal/')
          ) return;

          const absPath = join(this.cwd, rel);
          this.pendingChanges.add(absPath);

          // Debounce: flush after 300ms of no more changes
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            const toProcess = Array.from(this.pendingChanges);
            this.pendingChanges.clear();
            this.reindexFiles(toProcess).catch(() => {
              // Non-fatal — index will be stale until next full build
            });
          }, DEBOUNCE_MS);
        },
      );

      this.watcher.on('error', () => {
        // Watcher failed — degraded mode (no incremental updates)
        this.stopWatcher();
      });
    } catch {
      // fs.watch may fail on some platforms/paths — degraded gracefully
    }
  }

  stopWatcher(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.watcher?.close();
    this.watcher = null;
  }

  // -------------------------------------------------------------------------
  // Persist
  // -------------------------------------------------------------------------

  private async persist(): Promise<void> {
    if (!this.data) return;
    await writeFile(this.persistPath, JSON.stringify(this.data, null, 2), 'utf-8');
  }

  // -------------------------------------------------------------------------
  // Query API
  // -------------------------------------------------------------------------

  /**
   * Search files by path fragment (case-insensitive substring match).
   * Returns up to `limit` matching FileEntry records.
   */
  searchFiles(query: string, limit = 20): FileEntry[] {
    if (!this.data) return [];
    const q = query.toLowerCase();
    return Object.values(this.data.files)
      .filter((f) => f.path.toLowerCase().includes(q))
      .slice(0, limit);
  }

  /**
   * Search symbols by name (case-insensitive prefix or substring match).
   * Returns up to `limit` results with their containing file path.
   */
  searchSymbols(
    query: string,
    limit = 20,
  ): Array<{ file: string; symbol: SymbolEntry }> {
    if (!this.data) return [];
    const q = query.toLowerCase();
    const results: Array<{ file: string; symbol: SymbolEntry }> = [];

    for (const [filePath, entry] of Object.entries(this.data.files)) {
      for (const sym of entry.symbols) {
        if (sym.name.toLowerCase().includes(q)) {
          results.push({ file: filePath, symbol: sym });
          if (results.length >= limit) return results;
        }
      }
    }
    return results;
  }

  /**
   * Return the most recently modified files across the repo.
   * Useful for "what changed lately?" context injection.
   */
  recentFiles(n = 10): FileEntry[] {
    if (!this.data) return [];
    return Object.values(this.data.files)
      .sort((a, b) => b.mtime.localeCompare(a.mtime))
      .slice(0, n);
  }

  /**
   * Files matching a given language.
   */
  filesByLanguage(lang: FileLanguage, limit = 50): FileEntry[] {
    if (!this.data) return [];
    return Object.values(this.data.files)
      .filter((f) => f.language === lang)
      .slice(0, limit);
  }

  /** Total file count in the index. */
  get fileCount(): number {
    return this.data?.fileCount ?? 0;
  }

  /** Raw data (for serialization/export). */
  get raw(): RepoIndexData | null {
    return this.data;
  }

  /**
   * Export all symbols from a given file path (relative).
   */
  symbolsFor(relPath: string): SymbolEntry[] {
    return this.data?.files[relPath]?.symbols ?? [];
  }
}

// ---------------------------------------------------------------------------
// CacheContext — orchestrator integration layer
// ---------------------------------------------------------------------------

export interface CacheContextOptions {
  cwd: string;
  /** ResponseCache options. */
  responseCache?: ResponseCacheOptions;
  /** RepoIndex options. */
  repoIndex?: Omit<RepoIndexOptions, 'cwd'>;
  /** Max tokens for context injection (approximate — 1 token ≈ 4 chars). */
  maxContextTokens?: number;
}

export interface ContextResult {
  /** Relevant file paths identified for the query. */
  relevantFiles: FileEntry[];
  /** Symbols matching names mentioned in the query. */
  relevantSymbols: Array<{ file: string; symbol: SymbolEntry }>;
  /** Recently modified files. */
  recentFiles: FileEntry[];
  /** Render as a prompt section (compact Markdown). */
  toPromptSection(): string;
}

export class CacheContext {
  readonly responseCache: ResponseCache;
  readonly repoIndex: RepoIndex;
  private readonly maxContextTokens: number;

  constructor(opts: CacheContextOptions) {
    this.responseCache = new ResponseCache(opts.responseCache ?? {});
    this.repoIndex = new RepoIndex({
      cwd: opts.cwd,
      ...(opts.repoIndex ?? {}),
    });
    this.maxContextTokens = opts.maxContextTokens ?? 2000;
  }

  /** Initialize the repo index (loads from disk or builds fresh). */
  async init(): Promise<void> {
    await this.repoIndex.init();
  }

  /** Stop file watcher (call on session end). */
  dispose(): void {
    this.repoIndex.stopWatcher();
  }

  /**
   * Given a task/query string, return relevant context for the orchestrator.
   *
   * Strategy:
   *   1. Extract likely identifiers/filenames from the query (≥4 chars, camelCase, snake_case)
   *   2. Search files + symbols for those terms
   *   3. Include the 5 most recently modified files as ambient context
   *   4. Truncate to maxContextTokens
   */
  async contextFor(query: string): Promise<ContextResult> {
    const terms = extractQueryTerms(query);

    const fileResults: FileEntry[] = [];
    const symbolResults: Array<{ file: string; symbol: SymbolEntry }> = [];
    const seen = new Set<string>();

    for (const term of terms.slice(0, 8)) {
      for (const f of this.repoIndex.searchFiles(term, 5)) {
        if (!seen.has(f.path)) {
          seen.add(f.path);
          fileResults.push(f);
        }
      }
      for (const s of this.repoIndex.searchSymbols(term, 5)) {
        symbolResults.push(s);
      }
    }

    const recent = this.repoIndex.recentFiles(5).filter((f) => !seen.has(f.path));

    const result: ContextResult = {
      relevantFiles: fileResults.slice(0, 10),
      relevantSymbols: symbolResults.slice(0, 15),
      recentFiles: recent,
      toPromptSection: () => buildPromptSection(result, this.maxContextTokens),
    };

    return result;
  }

  /**
   * Compact summary for the orchestrator system prompt.
   * Returns a Markdown section describing indexed files + symbols.
   */
  async indexSummary(): Promise<string> {
    const count = this.repoIndex.fileCount;
    const recent = this.repoIndex.recentFiles(5);

    const lines: string[] = [
      `## Repository Index (${count} files indexed)`,
      '',
      '### Recently modified:',
      ...recent.map((f) => `- \`${f.path}\` (${f.language}, ${f.bytes} bytes)`),
    ];

    return lines.join('\n');
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract likely identifier/filename terms from a free-text query.
 * Keeps camelCase, PascalCase, snake_case, kebab-case tokens ≥ 3 chars.
 * Strips common English words.
 */
function extractQueryTerms(query: string): string[] {
  const QUERY_STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'also',
    'when', 'then', 'what', 'where', 'which', 'how', 'why', 'can', 'should',
    'add', 'fix', 'get', 'set', 'use', 'run', 'make', 'put', 'let', 'you',
    'need', 'want', 'have', 'does', 'not', 'but', 'are', 'was', 'all',
  ]);

  return query
    .replace(/['"`;]/g, ' ')
    .split(/[\s,.()\[\]{}]+/)
    .filter((t) => t.length >= 3 && !QUERY_STOPWORDS.has(t.toLowerCase()))
    .map((t) => t.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter((t) => t.length >= 3)
    .filter((t, i, arr) => arr.indexOf(t) === i)
    .slice(0, 15);
}

function buildPromptSection(result: ContextResult, maxTokens: number): string {
  const approxCharBudget = maxTokens * 4;
  const parts: string[] = [];

  if (result.relevantFiles.length > 0) {
    parts.push('## Relevant files (from repo index)');
    for (const f of result.relevantFiles) {
      const syms = f.symbols.slice(0, 5).map((s) => s.name).join(', ');
      const symStr = syms ? ` [${syms}]` : '';
      parts.push(`- \`${f.path}\` (${f.language})${symStr}`);
    }
  }

  if (result.relevantSymbols.length > 0) {
    parts.push('');
    parts.push('## Relevant symbols');
    for (const { file, symbol } of result.relevantSymbols) {
      parts.push(`- \`${symbol.name}\` (${symbol.kind}) in \`${file}\`:${symbol.line}`);
    }
  }

  if (result.recentFiles.length > 0) {
    parts.push('');
    parts.push('## Recently modified files');
    for (const f of result.recentFiles) {
      parts.push(`- \`${f.path}\``);
    }
  }

  const full = parts.join('\n');
  // Truncate to budget
  return full.length <= approxCharBudget
    ? full
    : full.slice(0, approxCharBudget) + '\n… (truncated)';
}

// ---------------------------------------------------------------------------
// Barrel exports
// ---------------------------------------------------------------------------

export { extractQueryTerms, buildPromptSection };

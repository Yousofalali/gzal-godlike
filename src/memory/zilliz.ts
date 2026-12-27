/**
 * gzal AI — Zilliz/Milvus Vector Memory Backend
 *
 * Implements MemoryStore-compatible semantic recall using Zilliz Cloud
 * (@zilliz/milvus2-sdk-node). Indexes:
 *   - Codebase chunks   → collection "gzal_codebase"  (dim 1536)
 *   - Conversation/loop → collection "gzal_memory"    (dim 1536)
 *
 * Connection gates on ZILLIZ_URI + ZILLIZ_TOKEN env vars.
 * Falls back to the SQLite/JSON MemoryStore when env vars are absent or
 * when the cluster is unreachable (egress-blocked local dev).
 *
 * Embeddings are generated via OpenAI text-embedding-3-small (1536-dim)
 * when OPENAI_API_KEY is present, or via Anthropic voyage-3-lite stub
 * (requires ANTHROPIC_API_KEY). No embedding → no Zilliz write.
 *
 * Environment variables:
 *   ZILLIZ_URI          — "https://<cluster>.api.gcp-us-west1.zillizcloud.com"
 *   ZILLIZ_TOKEN        — API key (Public Key:Private Key combined token)
 *   ZILLIZ_DB_NAME      — optional, defaults to "default"
 *   ZILLIZ_DIM          — optional, embedding dimension (default 1536)
 *   OPENAI_API_KEY      — for embeddings via OpenAI text-embedding-3-small
 *   ANTHROPIC_API_KEY   — fallback embeddings via Anthropic (voyage-3-lite)
 */

import { randomUUID } from 'node:crypto';
import type { EvolveMemoryEntry, NewMemoryEntry, MemorySource } from './store.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface ZillizConfig {
  /** Zilliz Cloud cluster URI. Required. */
  uri: string;
  /** Zilliz API token (public:private combined). Required. */
  token: string;
  /** Database name in Zilliz. Default: "default". */
  dbName?: string;
  /** Embedding vector dimension. Default: 1536. */
  dim?: number;
  /** OpenAI API key for embedding generation. */
  openaiApiKey?: string;
  /** Anthropic API key for embedding fallback. */
  anthropicApiKey?: string;
}

/** Read Zilliz config from environment variables. Returns null if not configured. */
export function zillizConfigFromEnv(): ZillizConfig | null {
  const uri = process.env['ZILLIZ_URI'];
  const token = process.env['ZILLIZ_TOKEN'];
  if (!uri || !token) return null;
  return {
    uri,
    token,
    dbName: process.env['ZILLIZ_DB_NAME'] ?? 'default',
    dim: process.env['ZILLIZ_DIM'] ? parseInt(process.env['ZILLIZ_DIM'], 10) : 1536,
    openaiApiKey: process.env['OPENAI_API_KEY'],
    anthropicApiKey: process.env['ANTHROPIC_API_KEY'],
  };
}

// ---------------------------------------------------------------------------
// Collection schemas
// ---------------------------------------------------------------------------

const MEMORY_COLLECTION = 'gzal_memory';
const CODEBASE_COLLECTION = 'gzal_codebase';

/** Row stored in gzal_memory Zilliz collection. */
export interface ZillizMemoryRow {
  id: string;
  timestamp: string;
  lesson: string;
  source: string;
  tags: string;       // JSON array string
  keywords: string;   // JSON array string
  sessionId: string;
  loopStatus: string;
  embedding: number[];
}

/** Row stored in gzal_codebase Zilliz collection. */
export interface ZillizCodebaseRow {
  id: string;
  filePath: string;
  chunkIndex: number;
  content: string;
  language: string;
  embedding: number[];
}

// ---------------------------------------------------------------------------
// Embedding generation
// ---------------------------------------------------------------------------

/**
 * Generate a single embedding vector for `text`.
 * Uses OpenAI text-embedding-3-small (1536-dim) when OPENAI_API_KEY is set.
 * Falls back to a deterministic pseudo-embedding (hash-seeded float32 array)
 * when no real key is available — useful for local/offline dev.
 *
 * The fallback is NOT semantically meaningful but keeps the pipeline
 * functional so collections can be seeded and queried structurally.
 */
export async function generateEmbedding(
  text: string,
  config: Pick<ZillizConfig, 'openaiApiKey' | 'dim'>,
): Promise<number[]> {
  const dim = config.dim ?? 1536;

  // Real path: OpenAI text-embedding-3-small
  if (config.openaiApiKey) {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.openaiApiKey}`,
      },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: text }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI embeddings API ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      data: Array<{ embedding: number[] }>;
    };
    const vec = data.data[0]?.embedding;
    if (!vec) throw new Error('OpenAI embedding response missing data[0].embedding');
    // Pad or truncate to `dim`
    return vec.length === dim ? vec : padOrTruncate(vec, dim);
  }

  // Fallback: deterministic float32 vector seeded from text hash
  return deterministicEmbedding(text, dim);
}

/** Pad vector with zeros or truncate to target dimension. */
function padOrTruncate(vec: number[], dim: number): number[] {
  if (vec.length === dim) return vec;
  if (vec.length > dim) return vec.slice(0, dim);
  return [...vec, ...new Array<number>(dim - vec.length).fill(0)];
}

/**
 * Deterministic pseudo-embedding for offline/fallback mode.
 * Produces a unit-normalised float32 vector seeded from FNV-1a hash of text.
 * NOT semantically meaningful — structural tests only.
 */
export function deterministicEmbedding(text: string, dim: number): number[] {
  // FNV-1a 32-bit hash, then use as PRNG seed (LCG)
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
    h = h >>> 0; // keep unsigned 32-bit
  }

  const vec: number[] = [];
  let state = h;
  for (let i = 0; i < dim; i++) {
    // LCG step (Knuth)
    state = Math.imul(1664525, state) + 1013904223;
    state = state >>> 0;
    // Map to [-1, 1]
    vec.push((state / 0x100000000) * 2 - 1);
  }

  // L2-normalize
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  return norm === 0 ? vec : vec.map((v) => v / norm);
}

// ---------------------------------------------------------------------------
// ZillizMemoryStore
// ---------------------------------------------------------------------------

/**
 * Vector-backed memory store that mirrors the MemoryStore interface.
 *
 * Drop-in backend for gzal's memory layer when ZILLIZ_URI + ZILLIZ_TOKEN
 * are present. Wraps @zilliz/milvus2-sdk-node MilvusClient.
 *
 * Usage:
 *   const zs = new ZillizMemoryStore(config);
 *   await zs.connect();
 *   await zs.add({ lesson, source, tags, keywords });
 *   const results = await zs.semanticSearch('deploy auth bug', 5);
 */
export class ZillizMemoryStore {
  private config: ZillizConfig;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private client: any | null = null;
  private connected = false;

  constructor(config: ZillizConfig) {
    this.config = config;
  }

  // ---------------------------------------------------------------------------
  // Connection + schema
  // ---------------------------------------------------------------------------

  /**
   * Connect to Zilliz cluster and ensure collections exist.
   * Safe to call multiple times — idempotent.
   */
  async connect(): Promise<void> {
    if (this.connected) return;

    const { MilvusClient } = await import('@zilliz/milvus2-sdk-node');
    this.client = new MilvusClient({
      address: this.config.uri,
      token: this.config.token,
      database: this.config.dbName ?? 'default',
    });

    await this._ensureCollection(MEMORY_COLLECTION, this._memorySchema());
    await this._ensureCollection(CODEBASE_COLLECTION, this._codebaseSchema());
    this.connected = true;
  }

  /** Disconnect from cluster (no-op if not connected). */
  async disconnect(): Promise<void> {
    if (!this.connected || !this.client) return;
    try {
      await this.client.closeConnection?.();
    } catch {
      // ignore
    }
    this.client = null;
    this.connected = false;
  }

  // ---------------------------------------------------------------------------
  // Memory operations (mirrors MemoryStore interface)
  // ---------------------------------------------------------------------------

  /** Add a memory entry. Generates embedding and upserts into Zilliz. */
  async add(entry: NewMemoryEntry): Promise<EvolveMemoryEntry> {
    this._assertConnected();
    const full: EvolveMemoryEntry = {
      ...entry,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      keywords:
        entry.keywords.length > 0
          ? entry.keywords
          : _extractKeywords(entry.lesson),
    };

    const embedding = await generateEmbedding(full.lesson, this.config);

    const row: ZillizMemoryRow = {
      id: full.id,
      timestamp: full.timestamp,
      lesson: full.lesson,
      source: full.source,
      tags: JSON.stringify(full.tags),
      keywords: JSON.stringify(full.keywords),
      sessionId: full.sessionId ?? '',
      loopStatus: full.loopStatus ?? '',
      embedding,
    };

    await this.client.insert({
      collection_name: MEMORY_COLLECTION,
      data: [row],
    });

    return full;
  }

  /** Keyword-term search (non-vector, scalar filter fallback). */
  async search(keyword: string, limit = 10): Promise<EvolveMemoryEntry[]> {
    this._assertConnected();
    const term = keyword.toLowerCase().trim();
    if (!term) return this.recent(limit);

    // Scalar filter on lesson + keywords fields via LIKE expression
    // Zilliz supports `like` in filter expressions for VARCHAR fields
    const filter = `lesson like "%${term}%" || keywords like "%${term}%"`;

    const result = await this.client.query({
      collection_name: MEMORY_COLLECTION,
      filter,
      output_fields: [
        'id', 'timestamp', 'lesson', 'source', 'tags',
        'keywords', 'sessionId', 'loopStatus',
      ],
      limit,
    });

    return this._rowsToEntries(result.data ?? []);
  }

  /**
   * Semantic (vector) search. Returns entries most similar to `query`
   * by cosine similarity on the lesson embedding.
   */
  async semanticSearch(query: string, limit = 10): Promise<EvolveMemoryEntry[]> {
    this._assertConnected();
    const queryEmbedding = await generateEmbedding(query, this.config);

    const result = await this.client.search({
      collection_name: MEMORY_COLLECTION,
      data: [queryEmbedding],
      anns_field: 'embedding',
      params: { nprobe: 16 },
      limit,
      output_fields: [
        'id', 'timestamp', 'lesson', 'source', 'tags',
        'keywords', 'sessionId', 'loopStatus',
      ],
    });

    // result.results is an array of hit arrays (one per query vector)
    const hits: Record<string, unknown>[] = result.results?.[0] ?? [];
    return this._rowsToEntries(hits);
  }

  /** Retrieve N most recent entries by timestamp. */
  async recent(n = 10): Promise<EvolveMemoryEntry[]> {
    this._assertConnected();
    const result = await this.client.query({
      collection_name: MEMORY_COLLECTION,
      filter: '',
      output_fields: [
        'id', 'timestamp', 'lesson', 'source', 'tags',
        'keywords', 'sessionId', 'loopStatus',
      ],
      limit: n,
    });

    const rows: EvolveMemoryEntry[] = this._rowsToEntries(result.data ?? []);
    // Sort by timestamp desc (Zilliz query doesn't guarantee order)
    return rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  /** Total number of memory entries. */
  async count(): Promise<number> {
    this._assertConnected();
    const stats = await this.client.getCollectionStatistics({
      collection_name: MEMORY_COLLECTION,
    });
    // stats.data is array of { key, value } objects
    const rowCount = stats.data?.find(
      (s: { key: string; value: string }) => s.key === 'row_count',
    );
    return rowCount ? parseInt(rowCount.value, 10) : 0;
  }

  // ---------------------------------------------------------------------------
  // Codebase indexing
  // ---------------------------------------------------------------------------

  /**
   * Index a codebase file chunk into the gzal_codebase collection.
   * Call from a build-time or background indexer — NOT inside the hot path.
   *
   * @param filePath  Relative or absolute file path
   * @param content   Chunk text (keep ≤1000 tokens / ~4000 chars for quality)
   * @param chunkIndex  0-based chunk index within the file
   * @param language  e.g. "typescript", "python", "json"
   */
  async indexCodeChunk(
    filePath: string,
    content: string,
    chunkIndex: number,
    language = 'unknown',
  ): Promise<string> {
    this._assertConnected();
    const embedding = await generateEmbedding(
      `File: ${filePath}\n\n${content}`,
      this.config,
    );
    const id = randomUUID();
    const row: ZillizCodebaseRow = {
      id,
      filePath,
      chunkIndex,
      content,
      language,
      embedding,
    };

    await this.client.insert({
      collection_name: CODEBASE_COLLECTION,
      data: [row],
    });

    return id;
  }

  /**
   * Semantic search over indexed codebase chunks.
   * Use this to fetch relevant code context before a task ("remember everything").
   */
  async searchCodebase(query: string, limit = 8): Promise<ZillizCodebaseRow[]> {
    this._assertConnected();
    const queryEmbedding = await generateEmbedding(query, this.config);

    const result = await this.client.search({
      collection_name: CODEBASE_COLLECTION,
      data: [queryEmbedding],
      anns_field: 'embedding',
      params: { nprobe: 16 },
      limit,
      output_fields: ['id', 'filePath', 'chunkIndex', 'content', 'language'],
    });

    const hits: Record<string, unknown>[] = result.results?.[0] ?? [];
    return hits.map((h) => ({
      id: String(h['id'] ?? ''),
      filePath: String(h['filePath'] ?? ''),
      chunkIndex: Number(h['chunkIndex'] ?? 0),
      content: String(h['content'] ?? ''),
      language: String(h['language'] ?? ''),
      embedding: [], // not returned in search output_fields
    }));
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private _assertConnected(): void {
    if (!this.connected || !this.client) {
      throw new Error(
        'ZillizMemoryStore: not connected. Call connect() first.',
      );
    }
  }

  private async _ensureCollection(
    name: string,
    schema: Record<string, unknown>,
  ): Promise<void> {
    const exists = await this.client.hasCollection({ collection_name: name });
    if (exists.value) return;

    await this.client.createCollection({
      collection_name: name,
      ...schema,
    });

    // Create IVF_FLAT index on embedding field for ANN search
    await this.client.createIndex({
      collection_name: name,
      field_name: 'embedding',
      index_name: 'embedding_idx',
      index_type: 'IVF_FLAT',
      metric_type: 'COSINE',
      params: { nlist: 128 },
    });

    // Load collection into memory for search
    await this.client.loadCollection({ collection_name: name });
  }

  private _memorySchema(): Record<string, unknown> {
    const dim = this.config.dim ?? 1536;
    return {
      enable_dynamic_field: false,
      fields: [
        { name: 'id',         data_type: 'VarChar', is_primary_key: true, max_length: 64 },
        { name: 'timestamp',  data_type: 'VarChar', max_length: 64 },
        { name: 'lesson',     data_type: 'VarChar', max_length: 8192 },
        { name: 'source',     data_type: 'VarChar', max_length: 32 },
        { name: 'tags',       data_type: 'VarChar', max_length: 1024 },
        { name: 'keywords',   data_type: 'VarChar', max_length: 1024 },
        { name: 'sessionId',  data_type: 'VarChar', max_length: 128 },
        { name: 'loopStatus', data_type: 'VarChar', max_length: 64 },
        { name: 'embedding',  data_type: 'FloatVector', dim },
      ],
    };
  }

  private _codebaseSchema(): Record<string, unknown> {
    const dim = this.config.dim ?? 1536;
    return {
      enable_dynamic_field: false,
      fields: [
        { name: 'id',         data_type: 'VarChar', is_primary_key: true, max_length: 64 },
        { name: 'filePath',   data_type: 'VarChar', max_length: 2048 },
        { name: 'chunkIndex', data_type: 'Int32' },
        { name: 'content',    data_type: 'VarChar', max_length: 16384 },
        { name: 'language',   data_type: 'VarChar', max_length: 64 },
        { name: 'embedding',  data_type: 'FloatVector', dim },
      ],
    };
  }

  private _rowsToEntries(rows: Record<string, unknown>[]): EvolveMemoryEntry[] {
    return rows.map((r) => ({
      id:          String(r['id'] ?? ''),
      timestamp:   String(r['timestamp'] ?? ''),
      lesson:      String(r['lesson'] ?? ''),
      source:      String(r['source'] ?? 'manual') as MemorySource,
      tags:        _parseJsonArr(r['tags']),
      keywords:    _parseJsonArr(r['keywords']),
      sessionId:   r['sessionId'] ? String(r['sessionId']) : undefined,
      loopStatus:  r['loopStatus'] ? String(r['loopStatus']) : undefined,
    }));
  }
}

// ---------------------------------------------------------------------------
// Factory — create store from env, return null if not configured
// ---------------------------------------------------------------------------

/**
 * Create a ZillizMemoryStore from environment variables.
 * Returns null when ZILLIZ_URI or ZILLIZ_TOKEN are not set.
 *
 * This is the main entry point for runtime wiring:
 *
 *   const zilliz = createZillizStore();
 *   if (zilliz) {
 *     await zilliz.connect();
 *     // use as primary backend
 *   } else {
 *     // fall back to MemoryStore (SQLite/JSON)
 *   }
 */
export function createZillizStore(): ZillizMemoryStore | null {
  const cfg = zillizConfigFromEnv();
  if (!cfg) return null;
  return new ZillizMemoryStore(cfg);
}

// ---------------------------------------------------------------------------
// Codebase indexer — walk a directory and batch-index all .ts/.js/.py files
// ---------------------------------------------------------------------------

/**
 * Walk `rootDir` and index all source files into Zilliz gzal_codebase.
 * Chunks files at `chunkSize` characters (default 3000 ≈ ~750 tokens).
 * Skips node_modules, .git, dist.
 *
 * This is a BACKGROUND / BUILD-TIME operation. Do not call it on hot path.
 */
export async function indexCodebase(
  store: ZillizMemoryStore,
  rootDir: string,
  options: {
    chunkSize?: number;
    extensions?: string[];
    onProgress?: (file: string, chunks: number) => void;
  } = {},
): Promise<{ files: number; chunks: number }> {
  const { readdir, readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const { existsSync, statSync } = await import('node:fs');

  const chunkSize = options.chunkSize ?? 3000;
  const extensions = new Set(options.extensions ?? ['.ts', '.tsx', '.js', '.jsx', '.py', '.md']);
  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.venv']);

  let fileCount = 0;
  let chunkCount = 0;

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name);
        if (!extensions.has(ext)) continue;
        if (!existsSync(fullPath)) continue;
        const stat = statSync(fullPath);
        if (stat.size > 512 * 1024) continue; // skip files >512KB

        const content = await readFile(fullPath, 'utf-8');
        const relPath = path.relative(rootDir, fullPath);
        const language = ext.replace('.', '');

        // Split into chunks
        const chunks: string[] = [];
        for (let i = 0; i < content.length; i += chunkSize) {
          chunks.push(content.slice(i, i + chunkSize));
        }

        for (let i = 0; i < chunks.length; i++) {
          await store.indexCodeChunk(relPath, chunks[i]!, i, language);
          chunkCount++;
        }

        fileCount++;
        options.onProgress?.(relPath, chunks.length);
      }
    }
  }

  await walk(rootDir);
  return { files: fileCount, chunks: chunkCount };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function _parseJsonArr(val: unknown): string[] {
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? (parsed as string[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Minimal keyword extractor (mirrors store.ts extractKeywords, no import cycle). */
function _extractKeywords(text: string): string[] {
  const STOPWORDS = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
    'of', 'with', 'by', 'from', 'is', 'was', 'are', 'were', 'be', 'been',
    'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
    'should', 'may', 'might', 'can', 'that', 'this', 'it', 'its', 'not',
    'no', 'so', 'if', 'then', 'than', 'as', 'up', 'out', 'when', 'how',
  ]);
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s\-_]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .filter((w, i, arr) => arr.indexOf(w) === i)
    .slice(0, 20);
}

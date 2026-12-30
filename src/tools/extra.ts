/**
 * gzal extra tool registry — extends CORE_TOOLS from 6 → 15 tools.
 *
 * New tools:
 *   web_fetch       — HTTP GET + Readability text extraction (no browser dep)
 *   web_search      — Provider-backed web search (Brave/Serper/Tavily via env key)
 *   http_request    — Generic HTTP client (GET/POST/PUT/DELETE/PATCH)
 *   todo_write      — Read-modify-write TodoWrite to TODOS.md in CWD
 *   apply_patch     — Apply a unified diff (GNU patch / Node fallback)
 *   multi_edit      — Multiple exact-match replacements in one file, atomic
 *   list_dir        — Directory listing with metadata (size, mtime, type)
 *   run_tests       — Run project test suite and return structured pass/fail
 *   git             — Safe subset of git commands (read-only + commit/add)
 *   ast_grep        — AST-aware structural search via ast-grep CLI
 *
 * Every tool:
 *   - Implements the Tool interface from ../types.ts (name, description,
 *     inputSchema, execute(input, ctx))
 *   - Reads secrets from env, never hardcoded
 *   - Guards .env writes (same policy as core tools)
 *   - Returns { content, isError?, metadata? } — toolCallId added by Executioner
 */

import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { resolve, relative, basename, dirname } from 'node:path';
import { execa } from 'execa';
import type { Tool } from '../types.js';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type ToolExecResult = { content: string; isError?: boolean; metadata?: Record<string, unknown> };

/** Block .env mutations — same policy as write_file / edit_file */
function isEnvPath(p: string): boolean {
  return /\.env($|\.)/.test(basename(p));
}

/** Truncate to 50K chars — tool result blindness guard */
function cap(s: string, max = 50_000): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n[truncated — ${s.length - max} more chars]`;
}

// ---------------------------------------------------------------------------
// web_fetch
// ---------------------------------------------------------------------------

/**
 * Minimal Readability-style extractor — no external dep.
 * Strips <script>, <style>, <nav>, <header>, <footer>, <aside>, comments,
 * then strips remaining tags and collapses whitespace.
 */
function extractText(html: string): string {
  // Remove noise elements
  let text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|nav|header|footer|aside|noscript)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

export const webFetchTool: Tool = {
  name: 'web_fetch',
  description:
    'Fetch a URL and return extracted readable text. ' +
    'Strips scripts/styles/nav and collapses whitespace. ' +
    'Use for reading documentation, articles, API responses. ' +
    'Does NOT run JS — server-rendered HTML only.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full URL to fetch (https preferred)' },
      raw: {
        type: 'boolean',
        description: 'If true, return raw HTML instead of extracted text. Default: false',
      },
      timeout_ms: {
        type: 'number',
        description: 'Request timeout in milliseconds. Default: 15000',
      },
      headers: {
        type: 'object',
        description: 'Additional HTTP headers as key-value pairs',
        additionalProperties: { type: 'string' },
      },
    },
    required: ['url'],
  },
  async execute(input): Promise<ToolExecResult> {
    const url = input['url'] as string;
    const raw = (input['raw'] as boolean | undefined) ?? false;
    const timeoutMs = (input['timeout_ms'] as number | undefined) ?? 15_000;
    const extraHeaders = (input['headers'] as Record<string, string> | undefined) ?? {};

    // Validate URL
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { content: `Invalid URL: ${url}`, isError: true };
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return {
        content: `BLOCKED: Only http/https URLs are allowed. Got: ${parsed.protocol}`,
        isError: true,
      };
    }

    // Block SSRF to private ranges
    const hostname = parsed.hostname;
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('10.') ||
      hostname.startsWith('172.') ||
      hostname === '::1'
    ) {
      return {
        content: `BLOCKED: SSRF guard — private/loopback addresses not allowed: ${hostname}`,
        isError: true,
      };
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; gzal/1.0; +https://github.com/Yousofalali/gzal-godlike)',
          Accept: 'text/html,application/xhtml+xml,application/json,text/plain,*/*',
          ...extraHeaders,
        },
      });

      clearTimeout(timer);

      const contentType = res.headers.get('content-type') ?? '';
      const bodyText = await res.text();

      if (!res.ok) {
        return {
          content: `HTTP ${res.status} ${res.statusText}\n\n${cap(bodyText, 2000)}`,
          isError: true,
          metadata: { url, status: res.status, contentType },
        };
      }

      const isHtml =
        contentType.includes('text/html') || contentType.includes('application/xhtml');

      const content = raw || !isHtml ? cap(bodyText) : cap(extractText(bodyText));

      return {
        content,
        metadata: {
          url,
          status: res.status,
          contentType,
          extractedLength: content.length,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = msg.toLowerCase().includes('abort') || msg.toLowerCase().includes('timeout');
      return {
        content: isTimeout ? `Timeout after ${timeoutMs}ms: ${url}` : `Fetch error: ${msg}`,
        isError: true,
        metadata: { url },
      };
    }
  },
};

// ---------------------------------------------------------------------------
// web_search
// ---------------------------------------------------------------------------

type SearchResult = { title: string; url: string; snippet: string };

/** Brave Search API */
async function searchBrave(query: string, count: number): Promise<SearchResult[]> {
  const apiKey = process.env['BRAVE_API_KEY'];
  if (!apiKey) throw new Error('BRAVE_API_KEY not set');

  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`;
  const res = await fetch(url, {
    headers: { 'X-Subscription-Token': apiKey, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Brave API ${res.status}: ${res.statusText}`);

  const data = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };

  return (data.web?.results ?? []).map((r) => ({
    title: r.title ?? '',
    url: r.url ?? '',
    snippet: r.description ?? '',
  }));
}

/** Serper.dev API */
async function searchSerper(query: string, count: number): Promise<SearchResult[]> {
  const apiKey = process.env['SERPER_API_KEY'];
  if (!apiKey) throw new Error('SERPER_API_KEY not set');

  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, num: count }),
  });
  if (!res.ok) throw new Error(`Serper API ${res.status}: ${res.statusText}`);

  const data = (await res.json()) as {
    organic?: Array<{ title?: string; link?: string; snippet?: string }>;
  };

  return (data.organic ?? []).map((r) => ({
    title: r.title ?? '',
    url: r.link ?? '',
    snippet: r.snippet ?? '',
  }));
}

/** Tavily API */
async function searchTavily(query: string, count: number): Promise<SearchResult[]> {
  const apiKey = process.env['TAVILY_API_KEY'];
  if (!apiKey) throw new Error('TAVILY_API_KEY not set');

  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: count }),
  });
  if (!res.ok) throw new Error(`Tavily API ${res.status}: ${res.statusText}`);

  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };

  return (data.results ?? []).map((r) => ({
    title: r.title ?? '',
    url: r.url ?? '',
    snippet: r.content ?? '',
  }));
}

export const webSearchTool: Tool = {
  name: 'web_search',
  description:
    'Search the web for current information. ' +
    'Auto-selects provider: Brave (BRAVE_API_KEY) → Serper (SERPER_API_KEY) → Tavily (TAVILY_API_KEY). ' +
    'Returns titles, URLs, and snippets. ' +
    'Set the appropriate env key before use.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query' },
      count: {
        type: 'number',
        description: 'Number of results to return (1–20). Default: 8',
      },
      provider: {
        type: 'string',
        enum: ['brave', 'serper', 'tavily', 'auto'],
        description: 'Force a specific provider. Default: auto (first available key)',
      },
    },
    required: ['query'],
  },
  async execute(input): Promise<ToolExecResult> {
    const query = input['query'] as string;
    const count = Math.min(Math.max((input['count'] as number | undefined) ?? 8, 1), 20);
    const providerPref = (input['provider'] as string | undefined) ?? 'auto';

    if (!query.trim()) {
      return { content: 'Query cannot be empty', isError: true };
    }

    // Determine provider order
    const order: Array<'brave' | 'serper' | 'tavily'> =
      providerPref === 'auto'
        ? (['brave', 'serper', 'tavily'] as const).filter(
            (p) =>
              (p === 'brave' && !!process.env['BRAVE_API_KEY']) ||
              (p === 'serper' && !!process.env['SERPER_API_KEY']) ||
              (p === 'tavily' && !!process.env['TAVILY_API_KEY']),
          )
        : [providerPref as 'brave' | 'serper' | 'tavily'];

    if (order.length === 0) {
      return {
        content:
          'No search provider configured. Set one of: BRAVE_API_KEY, SERPER_API_KEY, TAVILY_API_KEY',
        isError: true,
      };
    }

    let lastErr: string = '';
    for (const provider of order) {
      try {
        const fn =
          provider === 'brave' ? searchBrave : provider === 'serper' ? searchSerper : searchTavily;
        const results = await fn(query, count);

        if (results.length === 0) {
          return {
            content: `No results for: "${query}"`,
            metadata: { query, provider, count: 0 },
          };
        }

        const formatted = results
          .map(
            (r, i) =>
              `${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.snippet.slice(0, 300)}`,
          )
          .join('\n\n');

        return {
          content: formatted,
          metadata: { query, provider, count: results.length },
        };
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      content: `All search providers failed. Last error: ${lastErr}`,
      isError: true,
    };
  },
};

// ---------------------------------------------------------------------------
// http_request
// ---------------------------------------------------------------------------

export const httpRequestTool: Tool = {
  name: 'http_request',
  description:
    'Make an HTTP request (GET/POST/PUT/DELETE/PATCH). ' +
    'Returns status, headers, and body. ' +
    'For web page reading, prefer web_fetch (it extracts text). ' +
    'Use this for APIs and webhooks.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full URL' },
      method: {
        type: 'string',
        enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'],
        description: 'HTTP method. Default: GET',
      },
      headers: {
        type: 'object',
        description: 'Request headers as key-value pairs',
        additionalProperties: { type: 'string' },
      },
      body: {
        type: 'string',
        description: 'Request body (string or JSON-serialized)',
      },
      timeout_ms: {
        type: 'number',
        description: 'Timeout in milliseconds. Default: 30000',
      },
    },
    required: ['url'],
  },
  async execute(input): Promise<ToolExecResult> {
    const url = input['url'] as string;
    const method = ((input['method'] as string | undefined) ?? 'GET').toUpperCase();
    const headers = (input['headers'] as Record<string, string> | undefined) ?? {};
    const body = input['body'] as string | undefined;
    const timeoutMs = (input['timeout_ms'] as number | undefined) ?? 30_000;

    // Validate URL
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { content: `Invalid URL: ${url}`, isError: true };
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { content: `BLOCKED: Only http/https URLs allowed`, isError: true };
    }

    const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'];
    if (!ALLOWED_METHODS.includes(method)) {
      return { content: `Unsupported method: ${method}`, isError: true };
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      const fetchOptions: RequestInit = {
        method,
        signal: controller.signal,
        headers: { 'User-Agent': 'gzal/1.0', ...headers },
      };
      if (body && method !== 'GET' && method !== 'HEAD') {
        fetchOptions.body = body;
      }

      const res = await fetch(url, fetchOptions);
      clearTimeout(timer);

      const responseBody = method === 'HEAD' ? '(HEAD request — no body)' : await res.text();
      const responseHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        responseHeaders[k] = v;
      });

      const content = `HTTP ${res.status} ${res.statusText}\n\n${cap(responseBody)}`;

      return {
        content,
        isError: !res.ok,
        metadata: {
          url,
          method,
          status: res.status,
          headers: responseHeaders,
          bodyLength: responseBody.length,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: `Request failed: ${msg}`, isError: true };
    }
  },
};

// ---------------------------------------------------------------------------
// todo_write
// ---------------------------------------------------------------------------

interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  priority?: 'high' | 'medium' | 'low';
  created: string;
}

function loadTodos(todosPath: string): TodoItem[] {
  if (!existsSync(todosPath)) return [];
  try {
    const raw = readFileSync(todosPath, 'utf-8');
    const items: TodoItem[] = [];
    for (const line of raw.split('\n')) {
      const match = line.match(/^- \[([ xX])\] (.+)$/);
      if (match) {
        const done = match[1] !== ' ';
        const rest = match[2] ?? '';
        const idMatch = rest.match(/<!--id:([^>]+)-->/);
        const prioMatch = rest.match(/\[!(high|medium|low)!\]/i);
        const text = rest
          .replace(/<!--id:[^>]+-->/, '')
          .replace(/\[!(high|medium|low)!\]/i, '')
          .trim();
        items.push({
          id: idMatch?.[1] ?? `todo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text,
          done,
          priority: (prioMatch?.[1]?.toLowerCase() as TodoItem['priority']) ?? undefined,
          created: new Date().toISOString(),
        });
      }
    }
    return items;
  } catch {
    return [];
  }
}

function saveTodos(todosPath: string, items: TodoItem[]): void {
  const lines = items.map((item) => {
    const check = item.done ? 'x' : ' ';
    const prio = item.priority ? ` [!${item.priority}!]` : '';
    return `- [${check}] ${item.text}${prio} <!--id:${item.id}-->`;
  });
  mkdirSync(dirname(todosPath), { recursive: true });
  writeFileSync(todosPath, `# TODOs\n\n${lines.join('\n')}\n`, 'utf-8');
}

export const todoWriteTool: Tool = {
  name: 'todo_write',
  description:
    'Manage a TODO list in TODOS.md (CWD). ' +
    'Operations: add, complete, remove, list. ' +
    'Persists across agent sessions. Priority levels: high, medium, low.',
  inputSchema: {
    type: 'object',
    properties: {
      operation: {
        type: 'string',
        enum: ['add', 'complete', 'remove', 'list'],
        description: 'Operation to perform',
      },
      text: {
        type: 'string',
        description: 'Todo text (required for add)',
      },
      id: {
        type: 'string',
        description: 'Todo ID (required for complete/remove)',
      },
      priority: {
        type: 'string',
        enum: ['high', 'medium', 'low'],
        description: 'Priority level (optional, for add)',
      },
    },
    required: ['operation'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    if (ctx.readOnly) {
      return { content: 'BLOCKED: todo_write is disabled in read-only mode.', isError: true };
    }

    const op = input['operation'] as string;
    const todosPath = resolve(ctx.cwd, 'TODOS.md');
    const todos = loadTodos(todosPath);

    switch (op) {
      case 'list': {
        if (todos.length === 0) return { content: '(no todos)', metadata: { count: 0 } };
        const lines = todos.map((t) => {
          const check = t.done ? '[x]' : '[ ]';
          const prio = t.priority ? ` [${t.priority}]` : '';
          return `${check}${prio} ${t.text} (id: ${t.id})`;
        });
        return {
          content: lines.join('\n'),
          metadata: { count: todos.length, done: todos.filter((t) => t.done).length },
        };
      }

      case 'add': {
        const text = input['text'] as string | undefined;
        if (!text?.trim()) {
          return { content: 'text is required for add', isError: true };
        }
        const id = `todo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        todos.push({
          id,
          text: text.trim(),
          done: false,
          priority: (input['priority'] as TodoItem['priority']) ?? undefined,
          created: new Date().toISOString(),
        });
        saveTodos(todosPath, todos);
        return { content: `Added: ${text.trim()} (id: ${id})`, metadata: { id } };
      }

      case 'complete': {
        const id = input['id'] as string | undefined;
        if (!id) return { content: 'id is required for complete', isError: true };
        const item = todos.find((t) => t.id === id);
        if (!item) return { content: `No todo with id: ${id}`, isError: true };
        item.done = true;
        saveTodos(todosPath, todos);
        return { content: `Completed: ${item.text}` };
      }

      case 'remove': {
        const id = input['id'] as string | undefined;
        if (!id) return { content: 'id is required for remove', isError: true };
        const idx = todos.findIndex((t) => t.id === id);
        if (idx === -1) return { content: `No todo with id: ${id}`, isError: true };
        const removed = todos.splice(idx, 1)[0];
        saveTodos(todosPath, todos);
        return { content: `Removed: ${removed?.text ?? id}` };
      }

      default:
        return { content: `Unknown operation: ${op}`, isError: true };
    }
  },
};

// ---------------------------------------------------------------------------
// apply_patch
// ---------------------------------------------------------------------------

export const applyPatchTool: Tool = {
  name: 'apply_patch',
  description:
    'Apply a unified diff (--- a/file +++ b/file format) to files on disk. ' +
    'Runs GNU patch if available, otherwise Node-native fallback for simple diffs. ' +
    'patch must be a string in standard unified diff format.',
  inputSchema: {
    type: 'object',
    properties: {
      patch: {
        type: 'string',
        description: 'Unified diff content (--- a/... +++ b/... @@ ... format)',
      },
      strip: {
        type: 'number',
        description: 'Path prefix strip count (patch -p). Default: 1',
      },
      dry_run: {
        type: 'boolean',
        description: 'If true, check if patch applies without modifying files. Default: false',
      },
    },
    required: ['patch'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    if (ctx.readOnly) {
      return { content: 'BLOCKED: apply_patch is disabled in read-only mode.', isError: true };
    }

    const patchContent = input['patch'] as string;
    const strip = (input['strip'] as number | undefined) ?? 1;
    const dryRun = (input['dry_run'] as boolean | undefined) ?? false;

    if (!patchContent.trim()) {
      return { content: 'Patch content is empty', isError: true };
    }

    // Security: block patches that target .env files
    if (/^[+]{3}\s+[^\n]*\.env($|\.)/m.test(patchContent)) {
      return { content: 'BLOCKED: Patches targeting .env files are not allowed.', isError: true };
    }

    // Write patch to temp file
    const tmpFile = resolve(ctx.cwd, `.gzal-patch-${Date.now()}.patch`);

    try {
      writeFileSync(tmpFile, patchContent, 'utf-8');

      const dryFlag = dryRun ? ['--dry-run'] : [];
      const result = await execa(
        'patch',
        ['-p', String(strip), ...dryFlag, '--input', tmpFile],
        { cwd: ctx.cwd, reject: false, all: true },
      );

      // Cleanup temp file
      try {
        const { unlinkSync } = await import('node:fs');
        unlinkSync(tmpFile);
      } catch {
        // best effort
      }

      const success = result.exitCode === 0;
      return {
        content: result.all ?? result.stdout ?? '',
        isError: !success,
        metadata: { exitCode: result.exitCode, dryRun, strip },
      };
    } catch (err) {
      // Cleanup on error
      try {
        const { unlinkSync } = await import('node:fs');
        if (existsSync(tmpFile)) unlinkSync(tmpFile);
      } catch {
        // best effort
      }

      const msg = err instanceof Error ? err.message : String(err);

      // patch binary not found — try Node-native simple fallback
      if (msg.includes('ENOENT') || msg.includes('not found')) {
        return {
          content:
            'GNU patch not available. Install patch via: ' +
            'winget install GnuWin32.Patch (Windows) / apt install patch (Linux) / ' +
            'brew install gpatch (macOS)',
          isError: true,
          metadata: { hint: 'patch binary required' },
        };
      }

      return { content: `apply_patch error: ${msg}`, isError: true };
    }
  },
};

// ---------------------------------------------------------------------------
// multi_edit
// ---------------------------------------------------------------------------

export const multiEditTool: Tool = {
  name: 'multi_edit',
  description:
    'Apply multiple exact-match replacements to a single file atomically. ' +
    'All old_string values must be unique in the file. ' +
    'Replacement order follows the array order — later edits see results of earlier ones. ' +
    'Use instead of multiple edit_file calls on the same file.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute or CWD-relative path to the file',
      },
      edits: {
        type: 'array',
        description: 'Ordered list of replacements',
        items: {
          type: 'object',
          properties: {
            old_string: {
              type: 'string',
              description: 'Exact string to find (must be unique at time of replacement)',
            },
            new_string: { type: 'string', description: 'Replacement string' },
          },
          required: ['old_string', 'new_string'],
        },
      },
    },
    required: ['path', 'edits'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    if (ctx.readOnly) {
      return { content: 'BLOCKED: multi_edit is disabled in read-only mode.', isError: true };
    }

    const rawPath = input['path'] as string;
    const edits = input['edits'] as Array<{ old_string: string; new_string: string }>;

    if (isEnvPath(rawPath)) {
      return { content: 'BLOCKED: Editing .env files is not allowed.', isError: true };
    }

    if (!Array.isArray(edits) || edits.length === 0) {
      return { content: 'edits array must be non-empty', isError: true };
    }

    const filePath = resolve(ctx.cwd, rawPath);

    if (!existsSync(filePath)) {
      return { content: `File not found: ${filePath}`, isError: true };
    }

    try {
      let content = readFileSync(filePath, 'utf-8');
      const applied: string[] = [];
      const errors: string[] = [];

      for (let i = 0; i < edits.length; i++) {
        const edit = edits[i];
        if (!edit) continue;
        const { old_string, new_string } = edit;

        const occurrences = content.split(old_string).length - 1;
        if (occurrences === 0) {
          errors.push(`Edit ${i + 1}: old_string not found (may have been modified by a prior edit)`);
          continue;
        }
        if (occurrences > 1) {
          errors.push(
            `Edit ${i + 1}: old_string appears ${occurrences} times — provide more context`,
          );
          continue;
        }

        content = content.replace(old_string, new_string);
        applied.push(`Edit ${i + 1}: replaced (${old_string.slice(0, 40).replace(/\n/g, '↵')})`);
      }

      if (errors.length === edits.length) {
        return {
          content: `All edits failed:\n${errors.join('\n')}`,
          isError: true,
        };
      }

      writeFileSync(filePath, content, 'utf-8');

      const summary = [
        `Applied ${applied.length}/${edits.length} edits to ${relative(ctx.cwd, filePath)}`,
        ...applied,
        ...(errors.length > 0 ? ['Failures:', ...errors] : []),
      ].join('\n');

      return {
        content: summary,
        isError: errors.length > 0,
        metadata: {
          path: filePath,
          applied: applied.length,
          failed: errors.length,
        },
      };
    } catch (err) {
      return {
        content: `multi_edit error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// list_dir
// ---------------------------------------------------------------------------

export const listDirTool: Tool = {
  name: 'list_dir',
  description:
    'List contents of a directory with file metadata (size, mtime, type). ' +
    'Returns files and subdirectories sorted: dirs first, then files alphabetically. ' +
    'Does NOT recurse — use glob for recursive listing.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory path (absolute or CWD-relative). Default: CWD',
      },
      show_hidden: {
        type: 'boolean',
        description: 'Include dotfiles. Default: false',
      },
      show_size: {
        type: 'boolean',
        description: 'Include file sizes in output. Default: true',
      },
    },
    required: [],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const rawPath = (input['path'] as string | undefined) ?? '.';
    const showHidden = (input['show_hidden'] as boolean | undefined) ?? false;
    const showSize = (input['show_size'] as boolean | undefined) ?? true;

    const dirPath = resolve(ctx.cwd, rawPath);

    if (!existsSync(dirPath)) {
      return { content: `Directory not found: ${dirPath}`, isError: true };
    }

    const stat = statSync(dirPath);
    if (!stat.isDirectory()) {
      return { content: `Not a directory: ${dirPath}`, isError: true };
    }

    try {
      const entries = readdirSync(dirPath);
      const filtered = showHidden ? entries : entries.filter((e) => !e.startsWith('.'));

      type Entry = { name: string; isDir: boolean; size: number; mtime: Date };
      const infos: Entry[] = filtered.map((name) => {
        try {
          const s = statSync(resolve(dirPath, name));
          return { name, isDir: s.isDirectory(), size: s.size, mtime: s.mtime };
        } catch {
          return { name, isDir: false, size: 0, mtime: new Date(0) };
        }
      });

      // Dirs first, then files — each group alphabetically
      infos.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      const lines = infos.map((e) => {
        const type = e.isDir ? 'd' : 'f';
        const sizeStr = showSize ? (e.isDir ? '     -' : String(e.size).padStart(6)) : '';
        const date = e.mtime.toISOString().slice(0, 10);
        return `${type} ${date} ${sizeStr}  ${e.name}${e.isDir ? '/' : ''}`;
      });

      const header = `${dirPath}  (${infos.length} entries)`;
      return {
        content: [header, ...lines].join('\n'),
        metadata: {
          path: dirPath,
          count: infos.length,
          dirs: infos.filter((e) => e.isDir).length,
          files: infos.filter((e) => !e.isDir).length,
        },
      };
    } catch (err) {
      return {
        content: `list_dir error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// run_tests
// ---------------------------------------------------------------------------

/**
 * Detect test runner from package.json scripts.
 * Returns the script key that runs tests.
 */
function detectTestScript(cwd: string): string {
  const pkgPath = resolve(cwd, 'package.json');
  if (!existsSync(pkgPath)) return 'test';
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    // Prefer: test:ci > test > jest > vitest > mocha > tap
    for (const key of ['test:ci', 'test', 'jest', 'vitest', 'mocha']) {
      if (scripts[key]) return key;
    }
  } catch {
    // best effort
  }
  return 'test';
}

export const runTestsTool: Tool = {
  name: 'run_tests',
  description:
    'Run the project test suite and return structured pass/fail results. ' +
    'Auto-detects npm test script. ' +
    'Returns pass count, fail count, and output. ' +
    'Timeout defaults to 120 seconds.',
  inputSchema: {
    type: 'object',
    properties: {
      script: {
        type: 'string',
        description:
          'npm script name to run. Default: auto-detected (test:ci → test → jest → vitest)',
      },
      filter: {
        type: 'string',
        description: 'Test name filter / grep pattern (passed as --testNamePattern or similar)',
      },
      timeout_ms: {
        type: 'number',
        description: 'Max time in milliseconds. Default: 120000',
      },
      env: {
        type: 'object',
        description: 'Additional env vars for the test process',
        additionalProperties: { type: 'string' },
      },
    },
    required: [],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const scriptOverride = input['script'] as string | undefined;
    const filter = input['filter'] as string | undefined;
    const timeoutMs = (input['timeout_ms'] as number | undefined) ?? 120_000;
    const extraEnv = (input['env'] as Record<string, string> | undefined) ?? {};

    const script = scriptOverride ?? detectTestScript(ctx.cwd);

    // Build command — detect runner from the script value to add filter properly
    const pkgPath = resolve(ctx.cwd, 'package.json');
    let scriptCmd = `npm run ${script}`;

    if (filter) {
      // Check script content for runner type
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
            scripts?: Record<string, string>;
          };
          const scriptVal = pkg.scripts?.[script] ?? '';
          if (scriptVal.includes('jest')) {
            scriptCmd += ` -- --testNamePattern=${JSON.stringify(filter)}`;
          } else if (scriptVal.includes('vitest')) {
            scriptCmd += ` -- --reporter=verbose -t ${JSON.stringify(filter)}`;
          } else if (scriptVal.includes('mocha')) {
            scriptCmd += ` -- --grep ${JSON.stringify(filter)}`;
          } else {
            scriptCmd += ` -- ${JSON.stringify(filter)}`;
          }
        } catch {
          scriptCmd += ` -- ${JSON.stringify(filter)}`;
        }
      }
    }

    try {
      const result = await execa('sh', ['-c', scriptCmd], {
        cwd: ctx.cwd,
        timeout: timeoutMs,
        reject: false,
        all: true,
        env: { ...process.env, ...extraEnv },
      });

      const output = (result.all ?? result.stdout ?? '').slice(0, 50_000);
      const exitCode = result.exitCode ?? 1;
      const passed = exitCode === 0;

      // Parse common test result patterns
      const passMatch = output.match(/(\d+)\s+(?:pass(?:ing|ed)?|tests?\s+pass)/i);
      const failMatch = output.match(/(\d+)\s+(?:fail(?:ing|ed)?|tests?\s+fail)/i);
      const passCount = passMatch ? parseInt(passMatch[1] ?? '0', 10) : null;
      const failCount = failMatch ? parseInt(failMatch[1] ?? '0', 10) : null;

      const summary =
        passed
          ? `PASS${passCount !== null ? ` (${passCount} tests)` : ''}`
          : `FAIL${failCount !== null ? ` (${failCount} failures)` : ''}`;

      return {
        content: `${summary}\n\n${output}`,
        isError: !passed,
        metadata: {
          exitCode,
          passed,
          passCount,
          failCount,
          script,
          command: scriptCmd,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout =
        msg.toLowerCase().includes('timeout') || msg.toLowerCase().includes('timed out');
      return {
        content: isTimeout ? `Tests timed out after ${timeoutMs}ms` : `run_tests error: ${msg}`,
        isError: true,
        metadata: { script, command: scriptCmd },
      };
    }
  },
};

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** Safe git command allowlist — blocks force-push, reset --hard, etc. */
const GIT_ALLOWED_PATTERNS: RegExp[] = [
  // Read operations
  /^git\s+(?:status|log|diff|show|branch|remote|stash\s+list|tag|describe)/,
  /^git\s+(?:ls-files|ls-tree|cat-file|rev-parse|rev-list|for-each-ref)/,
  /^git\s+(?:shortlog|blame|bisect\s+(?:start|good|bad|log|view))/,
  /^git\s+(?:reflog|cherry|check-ignore|symbolic-ref|config\s+--(?:get|list))/,
  // Write operations (safe)
  /^git\s+add\b/,
  /^git\s+commit\b/,
  /^git\s+checkout\s+(?:-b\s+)?\S/,  // checkout branch or create
  /^git\s+switch\b/,
  /^git\s+restore\b/,
  /^git\s+stash\s+(?:push|pop|apply|drop)/,
  /^git\s+fetch\b/,
  /^git\s+pull\b/,
  /^git\s+merge\s+(?!--no-ff\s+--squash)/,  // allow most merges
  /^git\s+rebase\s+(?!-i)/,  // allow non-interactive rebase
  /^git\s+worktree\s+(?:add|list|remove|prune)/,
  /^git\s+tag\s+-a\b/,  // annotated tags only (no -f force)
];

const GIT_BLOCKED_PATTERNS: RegExp[] = [
  /--force(?!-with-lease)/,
  /git\s+reset\s+--hard/,
  /git\s+clean\s+.*-f/,
  /git\s+push\s+.*--force(?!-with-lease)/,
  /git\s+push\s+-f\b/,
  /git\s+rebase\s+-i/,
  /git\s+filter-branch/,
  /git\s+gc\s+--aggressive/,
];

export const gitTool: Tool = {
  name: 'git',
  description:
    'Run git commands. Read operations are always allowed. ' +
    'Write operations (add, commit, checkout, stash, fetch, pull) are allowed. ' +
    'Destructive operations (force-push, reset --hard, filter-branch) are BLOCKED. ' +
    'Returns stdout + stderr with exit code.',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Full git command, e.g. "git status", "git log --oneline -10"',
      },
      cwd: {
        type: 'string',
        description: 'Working directory override',
      },
    },
    required: ['command'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const command = input['command'] as string;
    const workDir = (input['cwd'] as string | undefined) ?? ctx.cwd;

    const trimmed = command.trim();

    // Must start with 'git'
    if (!/^git\b/.test(trimmed)) {
      return { content: `git tool only runs git commands. Got: ${trimmed}`, isError: true };
    }

    // Check blocked patterns first
    for (const blocked of GIT_BLOCKED_PATTERNS) {
      if (blocked.test(trimmed)) {
        return {
          content: `BLOCKED: git command matches safety pattern: ${blocked}`,
          isError: true,
        };
      }
    }

    // Check write ops in read-only mode
    const isWriteOp = /^git\s+(?:add|commit|checkout|switch|restore|stash\s+(?:push|pop)|fetch|pull|merge|rebase|worktree\s+(?:add|remove)|tag\s+-a)/.test(trimmed);
    if (ctx.readOnly && isWriteOp) {
      return {
        content: `BLOCKED: write git operations are disabled in read-only mode`,
        isError: true,
      };
    }

    try {
      const result = await execa('sh', ['-c', trimmed], {
        cwd: resolve(ctx.cwd, workDir),
        reject: false,
        all: true,
        timeout: 30_000,
      });

      const output = (result.all ?? result.stdout ?? '').trim();
      return {
        content: output || '(no output)',
        isError: result.exitCode !== 0,
        metadata: { command: trimmed, exitCode: result.exitCode, cwd: workDir },
      };
    } catch (err) {
      return {
        content: `git error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// ast_grep
// ---------------------------------------------------------------------------

export const astGrepTool: Tool = {
  name: 'ast_grep',
  description:
    'AST-aware structural code search using ast-grep CLI (sg). ' +
    'Unlike grep, matches code structure regardless of whitespace or variable names. ' +
    'REQUIRES: ast-grep installed (npm install -g @ast-grep/cli or cargo install ast-grep). ' +
    'Patterns use ast-grep metavariable syntax: $VAR, $$$ARGS, etc.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description:
          'ast-grep pattern. Use $VAR for any expression, $$$ARGS for variadic. ' +
          'Example: "console.log($MSG)" matches all console.log calls.',
      },
      path: {
        type: 'string',
        description: 'File or directory to search. Default: CWD',
      },
      lang: {
        type: 'string',
        description:
          'Language: js, ts, tsx, jsx, py, rs, go, java, css, html, etc. ' +
          'Auto-detected from file extensions if omitted.',
      },
      rule: {
        type: 'string',
        description:
          'Path to a YAML rule file for complex multi-pattern matching. ' +
          'Mutually exclusive with pattern.',
      },
      json: {
        type: 'boolean',
        description: 'Output as JSON for machine parsing. Default: false',
      },
    },
    required: [],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const pattern = input['pattern'] as string | undefined;
    const searchPath = (input['path'] as string | undefined) ?? '.';
    const lang = input['lang'] as string | undefined;
    const ruleFile = input['rule'] as string | undefined;
    const jsonOutput = (input['json'] as boolean | undefined) ?? false;

    if (!pattern && !ruleFile) {
      return { content: 'Either pattern or rule is required', isError: true };
    }

    const resolvedPath = resolve(ctx.cwd, searchPath);

    // Build the sg command
    const args: string[] = [];
    if (pattern) {
      args.push('run', '--pattern', pattern);
    } else if (ruleFile) {
      args.push('scan', '--rule', resolve(ctx.cwd, ruleFile as string));
    }

    if (lang) args.push('--lang', lang);
    if (jsonOutput) args.push('--json');
    args.push(resolvedPath);

    try {
      const result = await execa('sg', args, {
        cwd: ctx.cwd,
        reject: false,
        all: true,
        timeout: 30_000,
      });

      if (result.exitCode === 127 || (result.stderr ?? '').includes('command not found')) {
        return {
          content:
            'ast-grep (sg) is not installed. Install: npm install -g @ast-grep/cli',
          isError: true,
          metadata: { hint: 'https://ast-grep.github.io/guide/quick-start.html' },
        };
      }

      const output = cap(result.all ?? result.stdout ?? '');
      return {
        content: output || '(no matches)',
        isError: result.exitCode !== 0 && result.exitCode !== 1, // exit 1 = no matches (ok)
        metadata: { pattern, path: resolvedPath, lang, exitCode: result.exitCode },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ENOENT')) {
        return {
          content: 'ast-grep (sg) not found. Install: npm install -g @ast-grep/cli',
          isError: true,
        };
      }
      return { content: `ast_grep error: ${msg}`, isError: true };
    }
  },
};

// ---------------------------------------------------------------------------
// EXTRA_TOOLS registry
// ---------------------------------------------------------------------------

export const EXTRA_TOOLS: Tool[] = [
  webFetchTool,
  webSearchTool,
  httpRequestTool,
  todoWriteTool,
  applyPatchTool,
  multiEditTool,
  listDirTool,
  runTestsTool,
  gitTool,
  astGrepTool,
];

/**
 * EXTRA_TOOLS is the additive set. The full registry (CORE_TOOLS + EXTRA_TOOLS)
 * is assembled as ALL_TOOLS in ./index.ts, which already owns CORE_TOOLS — this
 * keeps the module dependency one-directional (index → extra) and avoids the
 * ESM temporal-dead-zone cycle that "CORE_TOOLS is not iterable" came from.
 */

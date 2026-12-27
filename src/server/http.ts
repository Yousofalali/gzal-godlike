/**
 * gzal HTTP server — `gzal serve`
 *
 * REST API over the gzal orchestrator. Zero external framework dep:
 * uses Node's built-in http module with manual routing.
 *
 * Endpoints:
 *   POST /run           → one-shot task (returns LoopOutput JSON)
 *   POST /loop          → same as run but reads body.promptFile from disk
 *   GET  /status/:jobId → poll a background job
 *   DELETE /status/:jobId → cancel a running job
 *   GET  /health        → { ok: true, version, uptime }
 *   GET  /openapi.json  → embedded OpenAPI 3.1 spec
 *
 * Streaming (SSE):
 *   POST /stream        → text/event-stream of StreamChunk objects
 *
 * Auth (optional):
 *   Set GZAL_SERVER_TOKEN env. If set, every request must carry:
 *     Authorization: Bearer <token>
 *
 * Usage from cli.ts:
 *   const { startServer } = await import('./server/http.js');
 *   await startServer({ port: 7341, cwd: process.cwd() });
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../config.js';
import type { GzalConfig } from '../config.js';
import type { LoopOutput } from '../types.js';

// ---------------------------------------------------------------------------
// Server option types (exported for cli.ts wiring)
// ---------------------------------------------------------------------------

export interface ServerOptions {
  /** TCP port to listen on. Default: 7341. */
  port?: number;
  /** Host to bind. Default: '127.0.0.1'. */
  host?: string;
  /** Working directory for config + task resolution. Default: process.cwd(). */
  cwd?: string;
  /** Bearer token for auth. Falls back to env GZAL_SERVER_TOKEN. */
  token?: string;
  /** If true, log every request to stderr. Default: false. */
  verbose?: boolean;
  /** Config overrides applied to every task request. */
  config?: Partial<GzalConfig>;
}

// ---------------------------------------------------------------------------
// Job registry (in-memory — process-scoped)
// ---------------------------------------------------------------------------

type JobStatus = 'pending' | 'running' | 'complete' | 'error' | 'cancelled';

interface Job {
  id: string;
  status: JobStatus;
  task: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  output?: LoopOutput;
  error?: string;
  abort?: AbortController;
}

const jobs = new Map<string, Job>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk: Buffer) => { data += chunk.toString('utf-8'); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'X-Powered-By': 'gzal',
  });
  res.end(payload);
}

function parseBody<T>(raw: string): T | null {
  try { return JSON.parse(raw) as T; }
  catch { return null; }
}

function checkAuth(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const auth = req.headers['authorization'];
  if (!auth) return false;
  const parts = auth.split(' ');
  return parts.length === 2 && parts[0] === 'Bearer' && parts[1] === token;
}

// ---------------------------------------------------------------------------
// Request body schemas
// ---------------------------------------------------------------------------

interface RunBody {
  task: string;
  model?: string;
  tier?: string;
  maxIterations?: number;
  maxBudgetUsd?: number;
  dryRun?: boolean;
  verbose?: boolean;
  cwd?: string;
  /** If true, start background job and return { jobId } immediately. */
  background?: boolean;
}

interface LoopBody {
  /** Path to PROMPT.md (absolute or relative to server cwd). */
  promptFile?: string;
  model?: string;
  tier?: string;
  maxIterations?: number;
  maxBudgetUsd?: number;
  background?: boolean;
}

interface StreamBody {
  prompt: string;
  model?: string;
  tier?: string;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleRun(
  req: IncomingMessage,
  res: ServerResponse,
  serverCwd: string,
  serverConfig: Partial<GzalConfig>,
): Promise<void> {
  const raw = await readBody(req);
  const body = parseBody<RunBody>(raw);
  if (!body || !body.task) {
    json(res, 400, { error: 'Missing required field: task' });
    return;
  }

  const { gzal } = await import('../sdk/index.js');

  const opts = {
    cwd: body.cwd ? resolve(body.cwd) : serverCwd,
    model: body.model,
    tier: body.tier as GzalConfig['taskTier'] | undefined,
    maxIterations: body.maxIterations,
    maxBudgetUsd: body.maxBudgetUsd,
    dryRun: body.dryRun,
    verbose: body.verbose,
    config: serverConfig,
  };

  if (body.background) {
    const jobId = randomUUID();
    const controller = new AbortController();
    const job: Job = {
      id: jobId,
      status: 'pending',
      task: body.task,
      createdAt: Date.now(),
      abort: controller,
    };
    jobs.set(jobId, job);

    // Fire-and-forget (non-blocking)
    Promise.resolve().then(async () => {
      job.status = 'running';
      job.startedAt = Date.now();
      try {
        const output = await gzal(body.task, { ...opts, signal: controller.signal });
        job.output = output;
        job.status = output.status === 'complete' ? 'complete' : 'error';
        if (job.status === 'error') job.error = output.summary;
      } catch (err) {
        job.status = 'error';
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        job.finishedAt = Date.now();
        job.abort = undefined;
      }
    }).catch(() => {
      // Already handled above
    });

    json(res, 202, { jobId, status: 'pending' });
    return;
  }

  try {
    const output = await gzal(body.task, opts);
    json(res, output.status === 'complete' ? 200 : 500, output);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    json(res, 500, { error: message });
  }
}

async function handleLoop(
  req: IncomingMessage,
  res: ServerResponse,
  serverCwd: string,
  serverConfig: Partial<GzalConfig>,
): Promise<void> {
  const raw = await readBody(req);
  const body = parseBody<LoopBody>(raw) ?? {};

  const promptFile = body.promptFile
    ? resolve(body.promptFile)
    : join(serverCwd, 'PROMPT.md');

  if (!existsSync(promptFile)) {
    json(res, 404, { error: `PROMPT.md not found: ${promptFile}` });
    return;
  }

  const task = readFileSync(promptFile, 'utf-8');
  const { gzal } = await import('../sdk/index.js');

  const opts = {
    cwd: serverCwd,
    model: body.model,
    tier: body.tier as GzalConfig['taskTier'] | undefined,
    maxIterations: body.maxIterations,
    maxBudgetUsd: body.maxBudgetUsd,
    config: serverConfig,
  };

  if (body.background) {
    const jobId = randomUUID();
    const controller = new AbortController();
    const job: Job = {
      id: jobId,
      status: 'pending',
      task: `[loop] ${promptFile}`,
      createdAt: Date.now(),
      abort: controller,
    };
    jobs.set(jobId, job);

    Promise.resolve().then(async () => {
      job.status = 'running';
      job.startedAt = Date.now();
      try {
        const output = await gzal(task, { ...opts, signal: controller.signal });
        job.output = output;
        job.status = output.status === 'complete' ? 'complete' : 'error';
        if (job.status === 'error') job.error = output.summary;
      } catch (err) {
        job.status = 'error';
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        job.finishedAt = Date.now();
        job.abort = undefined;
      }
    }).catch(() => {});

    json(res, 202, { jobId, status: 'pending' });
    return;
  }

  try {
    const output = await gzal(task, opts);
    json(res, output.status === 'complete' ? 200 : 500, output);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    json(res, 500, { error: message });
  }
}

async function handleStream(
  req: IncomingMessage,
  res: ServerResponse,
  serverCwd: string,
  serverConfig: Partial<GzalConfig>,
): Promise<void> {
  const raw = await readBody(req);
  const body = parseBody<StreamBody>(raw);
  if (!body || !body.prompt) {
    json(res, 400, { error: 'Missing required field: prompt' });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Powered-By': 'gzal',
  });

  const sendEvent = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const { gzalStream } = await import('../sdk/index.js');
    for await (const chunk of gzalStream(body.prompt, {
      cwd: serverCwd,
      model: body.model,
      tier: body.tier as GzalConfig['taskTier'] | undefined,
      config: serverConfig,
    })) {
      sendEvent('chunk', chunk);
    }
    sendEvent('done', { ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendEvent('error', { error: message });
  } finally {
    res.end();
  }
}

function handleJobStatus(
  res: ServerResponse,
  jobId: string,
): void {
  const job = jobs.get(jobId);
  if (!job) {
    json(res, 404, { error: `Job not found: ${jobId}` });
    return;
  }
  json(res, 200, {
    id: job.id,
    status: job.status,
    task: job.task,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    output: job.output,
    error: job.error,
  });
}

function handleJobCancel(
  res: ServerResponse,
  jobId: string,
): void {
  const job = jobs.get(jobId);
  if (!job) {
    json(res, 404, { error: `Job not found: ${jobId}` });
    return;
  }
  if (job.status !== 'running' && job.status !== 'pending') {
    json(res, 409, { error: `Job already in terminal state: ${job.status}` });
    return;
  }
  job.abort?.abort();
  job.status = 'cancelled';
  job.finishedAt = Date.now();
  job.abort = undefined;
  json(res, 200, { id: jobId, status: 'cancelled' });
}

function handleHealth(
  res: ServerResponse,
  startTime: number,
  version: string,
): void {
  json(res, 200, {
    ok: true,
    version,
    uptime: Math.floor((Date.now() - startTime) / 1000),
    jobs: {
      total: jobs.size,
      running: [...jobs.values()].filter((j) => j.status === 'running').length,
    },
  });
}

// ---------------------------------------------------------------------------
// OpenAPI spec (static — embedded)
// ---------------------------------------------------------------------------

function buildOpenApiSpec(host: string, port: number): unknown {
  return {
    openapi: '3.1.0',
    info: {
      title: 'gzal API',
      description: 'Sovereign AI orchestrator — REST interface for gzal run/loop/stream/status',
      version: '1.0.0',
    },
    servers: [{ url: `http://${host}:${port}`, description: 'gzal local server' }],
    security: [{ BearerAuth: [] }],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Set GZAL_SERVER_TOKEN env or pass token to startServer()',
        },
      },
      schemas: {
        TokenUsage: {
          type: 'object',
          properties: {
            inputTokens: { type: 'integer' },
            outputTokens: { type: 'integer' },
            cacheReadTokens: { type: 'integer' },
            cacheWriteTokens: { type: 'integer' },
          },
          required: ['inputTokens', 'outputTokens'],
        },
        LoopOutput: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['complete', 'running', 'error', 'max_iterations'],
            },
            summary: { type: 'string' },
            filesModified: { type: 'array', items: { type: 'string' } },
            completionToken: { type: 'string' },
            iterations: { type: 'integer' },
            model: { type: 'string' },
            usage: { $ref: '#/components/schemas/TokenUsage' },
          },
          required: ['status', 'summary', 'iterations', 'model'],
        },
        JobStatus: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            status: {
              type: 'string',
              enum: ['pending', 'running', 'complete', 'error', 'cancelled'],
            },
            task: { type: 'string' },
            createdAt: { type: 'integer', description: 'Unix ms timestamp' },
            startedAt: { type: 'integer' },
            finishedAt: { type: 'integer' },
            output: { $ref: '#/components/schemas/LoopOutput' },
            error: { type: 'string' },
          },
          required: ['id', 'status', 'task', 'createdAt'],
        },
        StreamChunk: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: [
                'text_delta',
                'tool_call_delta',
                'tool_call_complete',
                'message_start',
                'message_stop',
                'error',
              ],
            },
            text: { type: 'string' },
            error: { type: 'string' },
            model: { type: 'string' },
          },
          required: ['type'],
        },
        RunRequest: {
          type: 'object',
          required: ['task'],
          properties: {
            task: { type: 'string', description: 'Natural-language task description' },
            model: { type: 'string', example: 'claude-sonnet-4-6' },
            tier: {
              type: 'string',
              enum: ['architecture', 'implement', 'guard', 'research', 'auto'],
            },
            maxIterations: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            maxBudgetUsd: { type: 'number', minimum: 0, default: 5.0 },
            dryRun: { type: 'boolean', default: false },
            verbose: { type: 'boolean', default: false },
            cwd: { type: 'string', description: 'Absolute path override for task CWD' },
            background: { type: 'boolean', description: 'Return jobId immediately; poll /status/:id', default: false },
          },
        },
        LoopRequest: {
          type: 'object',
          properties: {
            promptFile: { type: 'string', description: 'Path to PROMPT.md (default: {cwd}/PROMPT.md)' },
            model: { type: 'string' },
            tier: { type: 'string', enum: ['architecture', 'implement', 'guard', 'research', 'auto'] },
            maxIterations: { type: 'integer' },
            maxBudgetUsd: { type: 'number' },
            background: { type: 'boolean', default: false },
          },
        },
        StreamRequest: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string' },
            model: { type: 'string' },
            tier: { type: 'string', enum: ['architecture', 'implement', 'guard', 'research', 'auto'] },
          },
        },
        BackgroundAccepted: {
          type: 'object',
          properties: {
            jobId: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['pending'] },
          },
          required: ['jobId', 'status'],
        },
        Error: {
          type: 'object',
          properties: { error: { type: 'string' } },
          required: ['error'],
        },
      },
    },
    paths: {
      '/run': {
        post: {
          summary: 'Run a task through the orchestrator',
          description: 'Executes a task via the gzal loop (plan → act → observe). Set background=true for non-blocking execution.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/RunRequest' } } },
          },
          responses: {
            '200': {
              description: 'Task completed successfully',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/LoopOutput' } } },
            },
            '202': {
              description: 'Background job accepted',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/BackgroundAccepted' } } },
            },
            '400': { description: 'Missing task', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '401': { description: 'Unauthorized' },
            '500': {
              description: 'Task errored',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/LoopOutput' } } },
            },
          },
        },
      },
      '/loop': {
        post: {
          summary: 'Run the loop from a PROMPT.md file',
          description: 'Reads task from promptFile (default: {cwd}/PROMPT.md) and runs through the orchestrator.',
          requestBody: {
            required: false,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/LoopRequest' } } },
          },
          responses: {
            '200': { description: 'Loop completed', content: { 'application/json': { schema: { $ref: '#/components/schemas/LoopOutput' } } } },
            '202': { description: 'Background job accepted', content: { 'application/json': { schema: { $ref: '#/components/schemas/BackgroundAccepted' } } } },
            '401': { description: 'Unauthorized' },
            '404': { description: 'PROMPT.md not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '500': { description: 'Task errored', content: { 'application/json': { schema: { $ref: '#/components/schemas/LoopOutput' } } } },
          },
        },
      },
      '/stream': {
        post: {
          summary: 'Stream a single model call (SSE)',
          description: 'Returns text/event-stream. Each event is `event: chunk` or `event: done` or `event: error`. Each data payload is a JSON StreamChunk.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/StreamRequest' } } },
          },
          responses: {
            '200': {
              description: 'SSE stream',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
            '400': { description: 'Missing prompt', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '401': { description: 'Unauthorized' },
          },
        },
      },
      '/status/{jobId}': {
        get: {
          summary: 'Poll a background job',
          parameters: [
            { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': { description: 'Job status', content: { 'application/json': { schema: { $ref: '#/components/schemas/JobStatus' } } } },
            '401': { description: 'Unauthorized' },
            '404': { description: 'Job not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
        delete: {
          summary: 'Cancel a running job',
          parameters: [
            { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': { description: 'Job cancelled', content: { 'application/json': { schema: { $ref: '#/components/schemas/JobStatus' } } } },
            '401': { description: 'Unauthorized' },
            '404': { description: 'Job not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '409': { description: 'Job already in terminal state', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/health': {
        get: {
          summary: 'Health check',
          security: [],
          responses: {
            '200': {
              description: 'Server healthy',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      version: { type: 'string' },
                      uptime: { type: 'integer', description: 'Uptime in seconds' },
                      jobs: {
                        type: 'object',
                        properties: {
                          total: { type: 'integer' },
                          running: { type: 'integer' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/openapi.json': {
        get: {
          summary: 'OpenAPI spec',
          security: [],
          responses: {
            '200': {
              description: 'OpenAPI 3.1 JSON',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Request router
// ---------------------------------------------------------------------------

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  opts: Required<ServerOptions>,
  startTime: number,
  version: string,
): Promise<void> {
  const url = req.url ?? '/';
  const method = (req.method ?? 'GET').toUpperCase();

  // Auth gate (skip /health and /openapi.json)
  const publicPaths = ['/health', '/openapi.json'];
  if (!publicPaths.includes(url) && !checkAuth(req, opts.token || undefined)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (opts.verbose) {
    process.stderr.write(`[gzal serve] ${method} ${url}\n`);
  }

  // Static routes
  if (url === '/health' && method === 'GET') {
    handleHealth(res, startTime, version);
    return;
  }

  if (url === '/openapi.json' && method === 'GET') {
    json(res, 200, buildOpenApiSpec(opts.host, opts.port));
    return;
  }

  if (url === '/run' && method === 'POST') {
    await handleRun(req, res, opts.cwd, opts.config);
    return;
  }

  if (url === '/loop' && method === 'POST') {
    await handleLoop(req, res, opts.cwd, opts.config);
    return;
  }

  if (url === '/stream' && method === 'POST') {
    await handleStream(req, res, opts.cwd, opts.config);
    return;
  }

  // Dynamic /status/:jobId
  const statusMatch = url.match(/^\/status\/([0-9a-f-]{36})$/i);
  if (statusMatch) {
    const jobId = statusMatch[1]!;
    if (method === 'GET') {
      handleJobStatus(res, jobId);
      return;
    }
    if (method === 'DELETE') {
      handleJobCancel(res, jobId);
      return;
    }
  }

  json(res, 404, { error: `Not found: ${method} ${url}` });
}

// ---------------------------------------------------------------------------
// startServer — public entry point
// ---------------------------------------------------------------------------

export interface GzalServer {
  /** TCP port the server is bound to. */
  port: number;
  /** Resolves when the server has fully stopped. */
  close(): Promise<void>;
}

/**
 * Start the gzal HTTP server.
 *
 * @example
 * const server = await startServer({ port: 7341, cwd: process.cwd() });
 * console.log(`gzal serve → http://127.0.0.1:${server.port}`);
 * // ...
 * await server.close();
 */
export async function startServer(opts: ServerOptions = {}): Promise<GzalServer> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const port = opts.port ?? 7341;
  const host = opts.host ?? '127.0.0.1';
  const verbose = opts.verbose ?? false;
  const token = opts.token ?? process.env['GZAL_SERVER_TOKEN'] ?? '';
  const config = opts.config ?? {};

  // Read version from package.json
  const { createRequire } = await import('node:module');
  const _require = createRequire(import.meta.url);
  const pkg = _require('../../package.json') as { version: string };
  const version = pkg.version;

  // Load base config to validate CWD is sane
  loadConfig(cwd);

  const startTime = Date.now();

  const resolved: Required<ServerOptions> = {
    port, host, cwd, token, verbose, config,
  };

  const server = createServer((req, res) => {
    dispatch(req, res, resolved, startTime, version).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        json(res, 500, { error: message });
      }
    });
  });

  return new Promise((resolve_, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      if (verbose) {
        process.stderr.write(`[gzal serve] http://${host}:${port}\n`);
        if (token) {
          process.stderr.write(`[gzal serve] auth: Bearer token required\n`);
        }
      }
      resolve_({
        port,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

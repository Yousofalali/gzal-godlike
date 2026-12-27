/**
 * gzal MCP client — real JSON-RPC 2.0 over stdio + HTTP.
 *
 * Implements the Model Context Protocol (2024-11-05 spec):
 *   - initialize / initialized handshake
 *   - tools/list  — discovers server capabilities
 *   - tools/call  — executes a tool and returns content
 *
 * Transport layer:
 *   stdio  — spawns the server as a child process, writes to stdin, reads from stdout
 *   http   — sends JSON-RPC POST to a URL (supports both SSE-stream and direct JSON replies)
 *
 * Adapter layer:
 *   mcpToolsToGzalTools() converts MCP ToolInfo → gzal Tool interface so
 *   discovered MCP tools slot directly into Executioner / CORE_TOOLS without
 *   any callers knowing about the transport underneath.
 *
 * Config shape (mcpServers entry in gzal.config.json):
 *   { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] }
 *   { transport: 'http',  url: 'http://localhost:3000/mcp' }
 */

import { ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Tool, ToolContext } from '../types.js';

// ---------------------------------------------------------------------------
// JSON-RPC primitives
// ---------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcSuccess<T = unknown> {
  jsonrpc: '2.0';
  id: number;
  result: T;
}

interface JsonRpcError {
  jsonrpc: '2.0';
  id: number;
  error: { code: number; message: string; data?: unknown };
}

type JsonRpcResponse<T = unknown> = JsonRpcSuccess<T> | JsonRpcError;

function isJsonRpcError(r: JsonRpcResponse): r is JsonRpcError {
  return 'error' in r;
}

// ---------------------------------------------------------------------------
// MCP protocol shapes (2024-11-05)
// ---------------------------------------------------------------------------

interface McpClientInfo {
  name: string;
  version: string;
}

interface McpInitializeParams {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  clientInfo: McpClientInfo;
}

interface McpInitializeResult {
  protocolVersion: string;
  capabilities: { tools?: { listChanged?: boolean }; [key: string]: unknown };
  serverInfo: { name: string; version: string };
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
}

interface McpToolsListResult {
  tools: McpToolInfo[];
  nextCursor?: string;
}

interface McpContentBlock {
  type: 'text' | 'image' | 'resource';
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
}

interface McpToolsCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

// ---------------------------------------------------------------------------
// Transport config
// ---------------------------------------------------------------------------

export interface StdioTransportConfig {
  transport: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory for the spawned process. Defaults to process.cwd(). */
  cwd?: string;
}

export interface HttpTransportConfig {
  transport: 'http';
  url: string;
  /** Extra headers sent with every request (e.g. Authorization). */
  headers?: Record<string, string>;
  /** Request timeout in ms. Default: 30 000. */
  timeoutMs?: number;
}

export type McpTransportConfig = StdioTransportConfig | HttpTransportConfig;

/**
 * McpServerConfig is a discriminated union — each branch carries the
 * transport-specific fields plus an optional human-readable name.
 * Discriminant: `transport` field ('stdio' | 'http').
 */
export type McpServerConfig =
  | (StdioTransportConfig & { name?: string })
  | (HttpTransportConfig  & { name?: string });

// ---------------------------------------------------------------------------
// Transport interface
// ---------------------------------------------------------------------------

interface McpTransport {
  /** Send a request and await its response. */
  request<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Send a notification (fire-and-forget, no id, no response expected). */
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  /** Tear down the transport. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Stdio transport — spawns child process, line-delimited JSON on stdin/stdout
// ---------------------------------------------------------------------------

class StdioTransport implements McpTransport {
  private readonly proc: ChildProcess;
  private idCounter = 0;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private closed = false;
  private readonly readyPromise: Promise<void>;

  constructor(config: StdioTransportConfig) {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...(config.env ?? {}),
    };

    this.proc = spawn(config.command, config.args ?? [], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env,
      cwd: config.cwd ?? process.cwd(),
      shell: false,
    });

    if (!this.proc.stdout || !this.proc.stdin) {
      throw new Error('StdioTransport: failed to open stdio pipes on child process');
    }

    // Readline handles partial lines (MCP spec: newline-delimited JSON)
    const rl = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line: string) => this.handleLine(line.trim()));

    this.proc.on('error', (err) => {
      this.rejectAll(new Error(`MCP stdio process error: ${err.message}`));
    });

    this.proc.on('exit', (code) => {
      if (!this.closed) {
        this.rejectAll(new Error(`MCP stdio process exited unexpectedly with code ${code ?? 'null'}`));
      }
    });

    // readyPromise resolves immediately — handshake is driven by MClient.connect()
    this.readyPromise = Promise.resolve();
  }

  private handleLine(line: string): void {
    if (!line) return;
    let msg: JsonRpcResponse | JsonRpcNotification;
    try {
      msg = JSON.parse(line) as JsonRpcResponse | JsonRpcNotification;
    } catch {
      // Malformed line — ignore (MCP servers sometimes emit progress comments)
      return;
    }

    // Notification (no id) — ignore for now (could emit events later)
    if (!('id' in msg)) return;

    const response = msg as JsonRpcResponse;
    const pending = this.pending.get(response.id);
    if (!pending) return;

    this.pending.delete(response.id);

    if (isJsonRpcError(response)) {
      pending.reject(
        new Error(
          `MCP JSON-RPC error ${response.error.code}: ${response.error.message}`,
        ),
      );
    } else {
      pending.resolve(response.result);
    }
  }

  private rejectAll(err: Error): void {
    for (const { reject } of this.pending.values()) {
      reject(err);
    }
    this.pending.clear();
  }

  async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    await this.readyPromise;

    return new Promise<T>((resolve, reject) => {
      const id = ++this.idCounter;
      const req: JsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };

      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });

      const line = JSON.stringify(req) + '\n';
      this.proc.stdin!.write(line, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(new Error(`StdioTransport write error: ${err.message}`));
        }
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await this.readyPromise;

    const notif: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<void>((resolve, reject) => {
      this.proc.stdin!.write(JSON.stringify(notif) + '\n', (err) => {
        if (err) reject(new Error(`StdioTransport notify write error: ${err.message}`));
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAll(new Error('StdioTransport closed'));
    this.proc.stdin?.end();
    await new Promise<void>((resolve) => {
      this.proc.once('exit', () => resolve());
      setTimeout(() => {
        this.proc.kill('SIGKILL');
        resolve();
      }, 3_000);
    });
  }
}

// ---------------------------------------------------------------------------
// HTTP transport — POST JSON-RPC to a URL
// Supports:
//   - Direct JSON response  { jsonrpc, id, result }
//   - SSE stream: text/event-stream where one event carries the JSON-RPC result
// ---------------------------------------------------------------------------

class HttpTransport implements McpTransport {
  private idCounter = 0;
  private readonly config: HttpTransportConfig;

  constructor(config: HttpTransportConfig) {
    this.config = config;
  }

  async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = ++this.idCounter;
    const body: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const controller = new AbortController();
    const timeoutMs = this.config.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetch(this.config.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(this.config.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`MCP HTTP transport error (${method}): ${msg}`);
    }

    clearTimeout(timer);

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(
        `MCP HTTP ${method} → HTTP ${response.status}: ${errText.slice(0, 200)}`,
      );
    }

    const contentType = response.headers.get('content-type') ?? '';

    // SSE stream — parse event lines until we find our response id
    if (contentType.includes('text/event-stream')) {
      return this.consumeSse<T>(response, id);
    }

    // Plain JSON response
    const json = await response.json() as JsonRpcResponse<T>;
    if (isJsonRpcError(json)) {
      throw new Error(
        `MCP JSON-RPC error ${json.error.code} (${method}): ${json.error.message}`,
      );
    }
    return json.result;
  }

  private async consumeSse<T>(response: Response, expectedId: number): Promise<T> {
    if (!response.body) {
      throw new Error('MCP HTTP SSE: response has no body');
    }

    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;

          let msg: JsonRpcResponse<T>;
          try {
            msg = JSON.parse(dataStr) as JsonRpcResponse<T>;
          } catch {
            continue;
          }

          if (!('id' in msg) || msg.id !== expectedId) continue;

          if (isJsonRpcError(msg as JsonRpcResponse)) {
            const errMsg = msg as JsonRpcError;
            throw new Error(
              `MCP JSON-RPC error ${errMsg.error.code}: ${errMsg.error.message}`,
            );
          }

          return (msg as JsonRpcSuccess<T>).result;
        }
      }
    } finally {
      reader.releaseLock();
    }

    throw new Error('MCP HTTP SSE: stream ended without matching response');
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const notif: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };

    await fetch(this.config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.config.headers ?? {}),
      },
      body: JSON.stringify(notif),
    }).catch(() => {
      // Notifications are fire-and-forget — swallow errors
    });
  }

  async close(): Promise<void> {
    // HTTP is stateless — nothing to tear down
  }
}

// ---------------------------------------------------------------------------
// MClient — the public MCP client
// ---------------------------------------------------------------------------

export interface MClientOptions {
  /** Display name for logs / errors. Derived from config if absent. */
  name?: string;
  /** Milliseconds before connect() times out. Default: 15 000. */
  connectTimeoutMs?: number;
}

/**
 * Full-spec MCP client.
 *
 * Usage:
 *   const client = new MClient({ transport: 'stdio', command: 'npx', args: ['-y', '@mcp/server-fs', '/tmp'] });
 *   await client.connect();
 *   const tools = await client.listTools();
 *   const result = await client.callTool('read_file', { path: '/tmp/foo.txt' });
 *   await client.close();
 */
export class MClient {
  private transport: McpTransport | null = null;
  private connected = false;
  private serverInfo: McpInitializeResult['serverInfo'] | null = null;
  private cachedTools: McpToolInfo[] | null = null;

  private readonly config: McpServerConfig;
  private readonly opts: Required<MClientOptions>;

  constructor(config: McpServerConfig, opts: MClientOptions = {}) {
    this.config = config;
    this.opts = {
      name: opts.name ?? this.deriveServerName(config),
      connectTimeoutMs: opts.connectTimeoutMs ?? 15_000,
    };
  }

  private deriveServerName(config: McpServerConfig): string {
    if (config.name) return config.name;
    if (config.transport === 'stdio') return `mcp:stdio:${config.command}`;
    return `mcp:http:${config.url}`;
  }

  /**
   * Open the transport and perform the MCP initialize handshake.
   * MUST be called before listTools() or callTool().
   */
  async connect(): Promise<McpInitializeResult> {
    const transport = this.buildTransport();
    this.transport = transport;

    const initParams: McpInitializeParams = {
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: {},
        roots: { listChanged: false },
        sampling: {},
      },
      clientInfo: {
        name: 'gzal',
        version: '1.0.0',
      },
    };

    let result: McpInitializeResult;
    try {
      result = await withTimeout(
        transport.request<McpInitializeResult>('initialize', initParams as unknown as Record<string, unknown>),
        this.opts.connectTimeoutMs,
        `MCP connect timeout (${this.opts.name}) after ${this.opts.connectTimeoutMs}ms`,
      );
    } catch (err) {
      await transport.close().catch(() => undefined);
      this.transport = null;
      throw err;
    }

    // Send initialized notification (required by spec)
    await transport.notify('notifications/initialized');

    this.connected = true;
    this.serverInfo = result.serverInfo;

    return result;
  }

  /**
   * List all tools advertised by the server.
   * Results are cached until close() is called (or bust via forceRefresh).
   */
  async listTools(forceRefresh = false): Promise<McpToolInfo[]> {
    this.assertConnected();

    if (this.cachedTools && !forceRefresh) {
      return this.cachedTools;
    }

    const result = await this.transport!.request<McpToolsListResult>('tools/list');
    this.cachedTools = result.tools ?? [];
    return this.cachedTools;
  }

  /**
   * Call a tool by name with the given arguments.
   * Returns the full McpToolsCallResult (content blocks + isError flag).
   */
  async callTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolsCallResult> {
    this.assertConnected();

    const result = await this.transport!.request<McpToolsCallResult>('tools/call', {
      name: toolName,
      arguments: args,
    });

    return result;
  }

  /**
   * Convenience: call a tool and collapse content blocks into a single string.
   * Returns { content: string, isError: boolean }.
   */
  async callToolFlat(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; isError: boolean }> {
    const result = await this.callTool(toolName, args);

    const content = (result.content ?? [])
      .map((block) => {
        if (block.type === 'text') return block.text ?? '';
        if (block.type === 'image') return `[image: ${block.mimeType ?? 'unknown'}]`;
        if (block.type === 'resource') return `[resource: ${block.uri ?? 'unknown'}]`;
        return '';
      })
      .join('\n')
      .trim();

    return { content, isError: result.isError ?? false };
  }

  /** Server info from the initialize handshake. Null before connect(). */
  get info(): McpInitializeResult['serverInfo'] | null {
    return this.serverInfo;
  }

  /** Whether the client is connected. */
  get isConnected(): boolean {
    return this.connected;
  }

  /** Gracefully close the transport and child process. */
  async close(): Promise<void> {
    this.connected = false;
    this.cachedTools = null;
    if (this.transport) {
      await this.transport.close().catch(() => undefined);
      this.transport = null;
    }
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private buildTransport(): McpTransport {
    const cfg = this.config;
    if (cfg.transport === 'stdio') {
      return new StdioTransport(cfg);
    }
    return new HttpTransport(cfg);
  }

  private assertConnected(): void {
    if (!this.connected || !this.transport) {
      throw new Error(
        `MClient (${this.opts.name}): not connected. Call connect() first.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Adapter: McpToolInfo → gzal Tool
// ---------------------------------------------------------------------------

/**
 * Convert a single McpToolInfo (from tools/list) into a gzal Tool.
 *
 * The returned Tool's execute() method forwards calls through the provided
 * MClient instance — no extra connection or state needed.
 *
 * @param toolInfo  The MCP tool descriptor.
 * @param client    A connected MClient instance for the owning server.
 * @param prefix    Optional prefix for the tool name to avoid collisions
 *                  when multiple MCP servers are loaded. E.g. "fs_".
 */
export function mcpToolToGzal(
  toolInfo: McpToolInfo,
  client: MClient,
  prefix = '',
): Tool {
  const gzalName = prefix ? `${prefix}${toolInfo.name}` : toolInfo.name;

  return {
    name: gzalName,
    description: toolInfo.description ?? `MCP tool: ${toolInfo.name}`,
    inputSchema: toolInfo.inputSchema as Record<string, unknown>,

    async execute(
      input: Record<string, unknown>,
      _ctx: ToolContext,
    ): Promise<{ content: string; isError?: boolean; metadata?: Record<string, unknown> }> {
      if (!client.isConnected) {
        return {
          content: `MCP tool ${gzalName}: client not connected. Reconnect first.`,
          isError: true,
        };
      }

      let result: { content: string; isError: boolean };
      try {
        result = await client.callToolFlat(toolInfo.name, input);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: `MCP tool ${gzalName} failed: ${msg}`,
          isError: true,
          metadata: { mcpTool: toolInfo.name },
        };
      }

      return {
        content: result.content,
        isError: result.isError,
        metadata: { mcpTool: toolInfo.name },
      };
    },
  };
}

/**
 * Convert all tools from a connected MClient into gzal Tool instances.
 *
 * @param client   A connected MClient (connect() already called).
 * @param prefix   Optional name prefix to avoid collision between servers.
 */
export async function mcpToolsToGzalTools(
  client: MClient,
  prefix = '',
): Promise<Tool[]> {
  const toolInfos = await client.listTools();
  return toolInfos.map((info) => mcpToolToGzal(info, client, prefix));
}

// ---------------------------------------------------------------------------
// McpManager — manages a fleet of named MClient instances
// ---------------------------------------------------------------------------

/**
 * Manager that owns a set of MCP server configs, connects them on demand,
 * and provides a merged list of gzal Tools from all servers.
 *
 * Typical usage in gzal config:
 *   mcpServers: [
 *     { name: 'fs',    transport: 'stdio', command: 'npx', args: ['-y', '@mcp/server-filesystem', '/tmp'] },
 *     { name: 'brave', transport: 'http',  url: 'http://localhost:3001/mcp' },
 *   ]
 *
 * Then:
 *   const mgr = new McpManager(config.mcpServers);
 *   await mgr.connectAll();
 *   const tools = await mgr.allTools();   // injects into Executioner
 */
export class McpManager {
  private readonly clients = new Map<string, MClient>();
  private readonly configs: McpServerConfig[];

  constructor(configs: McpServerConfig[]) {
    this.configs = configs;
  }

  /**
   * Connect all configured servers in parallel.
   * Individual failures are caught and logged — partial connectivity is allowed.
   */
  async connectAll(verbose = false): Promise<Map<string, McpInitializeResult | Error>> {
    const results = new Map<string, McpInitializeResult | Error>();

    await Promise.all(
      this.configs.map(async (cfg) => {
        const name = cfg.name ?? (
          cfg.transport === 'stdio' ? `stdio:${cfg.command}` : `http:${cfg.url}`
        );

        const client = new MClient(cfg, { name });
        try {
          const initResult = await client.connect();
          this.clients.set(name, client);
          results.set(name, initResult);

          if (verbose) {
            const serverName = initResult.serverInfo.name;
            const serverVersion = initResult.serverInfo.version;
            process.stderr.write(
              `[mcp] connected ${name} → ${serverName}@${serverVersion}\n`,
            );
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          results.set(name, error);

          if (verbose) {
            process.stderr.write(`[mcp] failed ${name}: ${error.message}\n`);
          }
        }
      }),
    );

    return results;
  }

  /**
   * Get a specific connected client by name.
   * Returns undefined if the server failed to connect or is unknown.
   */
  getClient(name: string): MClient | undefined {
    return this.clients.get(name);
  }

  /**
   * Collect gzal Tool instances from ALL connected servers.
   * Each server's tools are prefixed with "<serverName>__" to prevent collision.
   */
  async allTools(): Promise<Tool[]> {
    const all: Tool[] = [];

    for (const [name, client] of this.clients.entries()) {
      if (!client.isConnected) continue;
      // Sanitize name into a valid identifier prefix
      const prefix = name.replace(/[^a-zA-Z0-9]/g, '_') + '__';
      try {
        const tools = await mcpToolsToGzalTools(client, prefix);
        all.push(...tools);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[mcp] allTools: failed to list tools for ${name}: ${msg}\n`);
      }
    }

    return all;
  }

  /**
   * Tool list from a specific server (no prefix).
   */
  async toolsFor(serverName: string): Promise<Tool[]> {
    const client = this.clients.get(serverName);
    if (!client) return [];
    return mcpToolsToGzalTools(client);
  }

  /** Close all clients gracefully. */
  async closeAll(): Promise<void> {
    await Promise.all(
      Array.from(this.clients.values()).map((c) => c.close().catch(() => undefined)),
    );
    this.clients.clear();
  }

  /** Connected server names. */
  get connectedServers(): string[] {
    return Array.from(this.clients.keys());
  }
}

// ---------------------------------------------------------------------------
// createMcpManager — convenience factory from raw config array
// ---------------------------------------------------------------------------

/**
 * Build and connect an McpManager from a raw mcpServers config array.
 *
 * @param configs   Array from gzal.config.json mcpServers field.
 * @param verbose   Log connection status to stderr.
 */
export async function createMcpManager(
  configs: McpServerConfig[],
  verbose = false,
): Promise<McpManager> {
  const mgr = new McpManager(configs);
  await mgr.connectAll(verbose);
  return mgr;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e as Error); },
    );
  });
}

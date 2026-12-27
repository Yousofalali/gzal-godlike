/**
 * gzal Executioner — safe ToolCall dispatcher.
 * Receives a ToolCall from the orchestrator, routes to the matching Tool,
 * validates input, executes, and returns a normalized ToolResult.
 */

import type { ToolCall, ToolResult, ToolContext, Tool } from './types.js';
import { guardTool, guardOutput } from './opsec/index.js';

// Light result type from Tool.execute (no toolCallId — Executioner adds it)
type RawToolResult = { content: string; isError?: boolean; metadata?: Record<string, unknown> };
import { CORE_TOOLS } from './tools/index.js';

// ---------------------------------------------------------------------------
// ExecutionerOptions
// ---------------------------------------------------------------------------

export interface ExecutionerOptions {
  /** Override the tool registry (defaults to CORE_TOOLS). */
  tools?: Tool[];
  /** CWD used when none is specified on the tool call. */
  cwd: string;
  /** Disallow write/edit/bash tools when true. */
  readOnly?: boolean;
  /** Log every call + result when true. */
  verbose?: boolean;
  /** Max parallel tool calls in a single turn. Default: 4. */
  maxParallel?: number;
}

// ---------------------------------------------------------------------------
// Executioner class
// ---------------------------------------------------------------------------

export class Executioner {
  private readonly tools: Map<string, Tool>;
  private readonly opts: ExecutionerOptions;

  constructor(opts: ExecutionerOptions) {
    this.opts = opts;
    this.tools = new Map();

    const registry = opts.tools ?? CORE_TOOLS;
    for (const tool of registry) {
      this.tools.set(tool.name, tool);
    }
  }

  // -------------------------------------------------------------------------
  // Execute a single ToolCall
  // -------------------------------------------------------------------------

  async execute(call: ToolCall): Promise<ToolResult> {
    const tool = this.tools.get(call.name);

    if (!tool) {
      const available = Array.from(this.tools.keys()).join(', ');
      return {
        toolCallId: call.id,
        content: `Unknown tool: "${call.name}". Available: ${available}`,
        isError: true,
      };
    }

    // BUG-3/G19: pre-execution opsec guard (dangerous command / secret in args)
    const preGuard = guardTool(call);
    if (!preGuard.allowed) {
      const reasons = preGuard.violations
        .filter((v) => v.severity === 'block')
        .map((v) => `${v.pattern}: ${v.match}`)
        .join('; ');
      if (this.opts.verbose) {
        process.stderr.write(`[exec] BLOCKED ${call.name}: ${reasons}\n`);
      }
      return {
        toolCallId: call.id,
        content: `Tool call blocked by opsec guard: ${reasons}`,
        isError: true,
      };
    }

    if (this.opts.verbose && preGuard.violations.length > 0) {
      const warns = preGuard.violations.map((v) => v.pattern).join(', ');
      process.stderr.write(`[exec] WARN ${call.name}: ${warns}\n`);
    }

    const ctx: ToolContext = {
      cwd: this.opts.cwd,
      readOnly: this.opts.readOnly ?? false,
      verbose: this.opts.verbose ?? false,
    };

    if (this.opts.verbose) {
      const preview = JSON.stringify(call.arguments).slice(0, 120);
      process.stderr.write(`[exec] ${call.name}(${preview})\n`);
    }

    let rawResult: RawToolResult;
    try {
      rawResult = await tool.execute(call.arguments, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      rawResult = {
        content: `Tool ${call.name} threw: ${message}`,
        isError: true,
      };
    }

    // BUG-3/G19: post-execution opsec guard (redact secrets from tool output)
    if (!rawResult.isError) {
      const postGuard = guardOutput(rawResult.content);
      if (postGuard.redacted !== undefined) {
        rawResult = { ...rawResult, content: postGuard.redacted };
      }
      if (this.opts.verbose && postGuard.violations.length > 0) {
        const redacted = postGuard.violations.filter((v) => v.type === 'secret').length;
        if (redacted > 0) {
          process.stderr.write(`[exec] redacted ${redacted} secret(s) from ${call.name} output\n`);
        }
      }
    }

    if (this.opts.verbose) {
      const status = rawResult.isError ? 'ERROR' : 'OK';
      const preview = rawResult.content.slice(0, 80);
      process.stderr.write(`[exec] ${status} → ${preview}\n`);
    }

    return {
      toolCallId: call.id,
      content: rawResult.content,
      isError: rawResult.isError,
    };
  }

  // -------------------------------------------------------------------------
  // Execute multiple ToolCalls in parallel (bounded concurrency)
  // -------------------------------------------------------------------------

  async executeAll(calls: ToolCall[]): Promise<ToolResult[]> {
    if (calls.length === 0) return [];

    const maxParallel = this.opts.maxParallel ?? 4;
    const results: ToolResult[] = new Array(calls.length);
    let index = 0;

    const runNext = async (): Promise<void> => {
      while (index < calls.length) {
        const current = index++;
        const call = calls[current];
        if (call) {
          results[current] = await this.execute(call);
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(maxParallel, calls.length) },
      () => runNext(),
    );
    await Promise.all(workers);

    return results;
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  getToolNames(): string[] {
    return Array.from(this.tools.keys());
  }

  /** Return the actual Tool objects in this executioner's registry (for schema building). */
  getTools(): Tool[] {
    return Array.from(this.tools.values());
  }

  /** Register additional tools at runtime (e.g. MCP-discovered tools). Idempotent by name. */
  addTools(tools: Tool[]): void {
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }
}

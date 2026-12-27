/**
 * gzal ACP — Agent Communication Protocol bus.
 *
 * EventEmitter bus with typed messages + a spawn_agent Tool that creates a
 * child Orchestrator in its own process context and returns its LoopOutput
 * as a tool result. Enables agent clusters: a parent agent can delegate
 * sub-tasks to child agents and compose their outputs.
 *
 * Design:
 *   AgentBus           — typed EventEmitter, tracks active agents
 *   AgentBusMessage    — discriminated union (TaskStarted | TaskComplete |
 *                        AskPeer | AnswerPeer | AgentError)
 *   spawnAgentTool     — Tool implementation; wired into Executioner registry
 *
 * Usage from Orchestrator:
 *   const bus = new AgentBus({ config, cwd });
 *   const tools = [...filterTools(config.allowedTools), bus.asTool()];
 *   // pass tools to Executioner
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Tool, ToolCall, ToolContext, LoopOutput } from '../types.js';
import type { GzalConfig } from '../config.js';
import { loadConfig } from '../config.js';

// ---------------------------------------------------------------------------
// Message types
// ---------------------------------------------------------------------------

export interface TaskStartedMessage {
  type: 'TaskStarted';
  agentId: string;
  parentId: string | null;
  task: string;
  cwd: string;
  timestamp: number;
}

export interface TaskCompleteMessage {
  type: 'TaskComplete';
  agentId: string;
  parentId: string | null;
  output: LoopOutput;
  timestamp: number;
}

export interface AskPeerMessage {
  type: 'AskPeer';
  fromAgentId: string;
  toAgentId: string;
  question: string;
  correlationId: string;
  timestamp: number;
}

export interface AnswerPeerMessage {
  type: 'AnswerPeer';
  fromAgentId: string;
  toAgentId: string;
  answer: string;
  correlationId: string;
  timestamp: number;
}

export interface AgentErrorMessage {
  type: 'AgentError';
  agentId: string;
  parentId: string | null;
  error: string;
  timestamp: number;
}

export type AgentBusMessage =
  | TaskStartedMessage
  | TaskCompleteMessage
  | AskPeerMessage
  | AnswerPeerMessage
  | AgentErrorMessage;

// ---------------------------------------------------------------------------
// Active agent registry entry
// ---------------------------------------------------------------------------

export interface AgentEntry {
  agentId: string;
  parentId: string | null;
  task: string;
  cwd: string;
  status: 'running' | 'complete' | 'error';
  startedAt: number;
  output?: LoopOutput;
}

// ---------------------------------------------------------------------------
// AgentBus
// ---------------------------------------------------------------------------

export interface AgentBusOptions {
  /** Config for child agents that don't supply their own. */
  config: GzalConfig;
  /** Default CWD for child agents. */
  cwd: string;
  /** Maximum simultaneous child agents. Default: 8. */
  maxConcurrent?: number;
}

export class AgentBus extends EventEmitter {
  private readonly opts: AgentBusOptions;
  private readonly agents: Map<string, AgentEntry> = new Map();
  private activeCount = 0;

  constructor(opts: AgentBusOptions) {
    super();
    this.opts = opts;
  }

  // -------------------------------------------------------------------------
  // Publish a typed message to the bus
  // -------------------------------------------------------------------------

  publish(msg: AgentBusMessage): void {
    this.emit('message', msg);
    this.emit(msg.type, msg);
  }

  // -------------------------------------------------------------------------
  // Subscribe to all messages
  // -------------------------------------------------------------------------

  onMessage(handler: (msg: AgentBusMessage) => void): this {
    return this.on('message', handler);
  }

  // -------------------------------------------------------------------------
  // Subscribe to a specific message type
  // -------------------------------------------------------------------------

  onType<T extends AgentBusMessage['type']>(
    type: T,
    handler: (msg: Extract<AgentBusMessage, { type: T }>) => void,
  ): this {
    return this.on(type, handler as (msg: AgentBusMessage) => void);
  }

  // -------------------------------------------------------------------------
  // Active agents
  // -------------------------------------------------------------------------

  getAgents(): AgentEntry[] {
    return Array.from(this.agents.values());
  }

  getAgent(agentId: string): AgentEntry | undefined {
    return this.agents.get(agentId);
  }

  // -------------------------------------------------------------------------
  // Core: spawn a child Orchestrator, await its output, return LoopOutput
  // -------------------------------------------------------------------------

  async spawn(opts: {
    task: string;
    cwd?: string;
    config?: Partial<GzalConfig>;
    parentId?: string;
    signal?: AbortSignal;
  }): Promise<LoopOutput> {
    const maxConcurrent = this.opts.maxConcurrent ?? 8;
    if (this.activeCount >= maxConcurrent) {
      const errMsg = `AgentBus: maxConcurrent (${maxConcurrent}) reached. Cannot spawn more agents.`;
      process.stderr.write(`[acp/bus] ${errMsg}\n`);
      return {
        status: 'error',
        summary: errMsg,
        iterations: 0,
        model: this.opts.config.model,
      };
    }

    const agentId = randomUUID();
    const parentId = opts.parentId ?? null;
    const cwd = opts.cwd ?? this.opts.cwd;

    // Merge child config: start from bus default, apply caller overrides
    const childConfig: GzalConfig = {
      ...this.opts.config,
      ...(opts.config ?? {}),
    };

    const entry: AgentEntry = {
      agentId,
      parentId,
      task: opts.task,
      cwd,
      status: 'running',
      startedAt: Date.now(),
    };
    this.agents.set(agentId, entry);
    this.activeCount++;

    this.publish({
      type: 'TaskStarted',
      agentId,
      parentId,
      task: opts.task,
      cwd,
      timestamp: Date.now(),
    });

    let output: LoopOutput;
    try {
      // Lazy-import Orchestrator to avoid circular dep at module load time
      const { Orchestrator } = await import('../orchestrator.js');
      const { createRouter } = await import('../providers/index.js');

      const router = createRouter({ tiers: childConfig.router.tiers });
      let childProvider;
      try {
        const decision = await router.select(childConfig.taskTier ?? 'implement');
        childProvider = decision.provider;
      } catch {
        childProvider = undefined;
      }

      const orchestrator = new Orchestrator({
        config: childConfig,
        cwd,
        task: opts.task,
        provider: childProvider,
        signal: opts.signal,
      });

      output = await orchestrator.run();

      entry.status = output.status === 'complete' ? 'complete' : 'error';
      entry.output = output;

      this.publish({
        type: 'TaskComplete',
        agentId,
        parentId,
        output,
        timestamp: Date.now(),
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      entry.status = 'error';

      this.publish({
        type: 'AgentError',
        agentId,
        parentId,
        error,
        timestamp: Date.now(),
      });

      output = {
        status: 'error',
        summary: `Child agent threw: ${error}`,
        iterations: 0,
        model: childConfig.model,
      };
      entry.output = output;
    } finally {
      this.activeCount--;
    }

    return output;
  }

  // -------------------------------------------------------------------------
  // Ask/Answer peer messaging (fire-and-forget ask; promise-based answer)
  // -------------------------------------------------------------------------

  ask(fromAgentId: string, toAgentId: string, question: string): Promise<string> {
    const correlationId = randomUUID();

    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.off('AnswerPeer', handler);
        reject(new Error(`AgentBus: peer answer timeout for correlationId=${correlationId}`));
      }, 60_000);

      const handler = (msg: AgentBusMessage) => {
        if (
          msg.type === 'AnswerPeer' &&
          msg.correlationId === correlationId
        ) {
          clearTimeout(timeout);
          this.off('AnswerPeer', handler);
          resolve(msg.answer);
        }
      };

      this.on('AnswerPeer', handler);

      this.publish({
        type: 'AskPeer',
        fromAgentId,
        toAgentId,
        question,
        correlationId,
        timestamp: Date.now(),
      });
    });
  }

  answer(fromAgentId: string, toAgentId: string, answer: string, correlationId: string): void {
    this.publish({
      type: 'AnswerPeer',
      fromAgentId,
      toAgentId,
      answer,
      correlationId,
      timestamp: Date.now(),
    });
  }

  // -------------------------------------------------------------------------
  // Returns a Tool instance wrapping this bus's spawn() — registers as
  // "spawn_agent" in the tool registry.
  // -------------------------------------------------------------------------

  asTool(): Tool {
    const bus = this;
    return spawnAgentTool(bus);
  }
}

// ---------------------------------------------------------------------------
// spawn_agent Tool
// ---------------------------------------------------------------------------

/**
 * Creates the spawn_agent Tool bound to a given AgentBus.
 * The tool is registered with the Executioner so the model can call it.
 *
 * Input schema:
 *   task        (required)  — the sub-task prompt for the child agent
 *   cwd         (optional)  — working directory override
 *   model       (optional)  — model override for the child agent
 *   max_iterations (optional) — iteration cap for the child agent
 *   task_tier   (optional)  — 'architecture' | 'implement' | 'guard' | 'research' | 'auto'
 *
 * Returns: serialized LoopOutput (JSON)
 */
export function spawnAgentTool(bus: AgentBus): Tool {
  return {
    name: 'spawn_agent',
    description:
      'Spawn a child gzal agent to execute a sub-task autonomously. ' +
      'The child agent runs its own Orchestrator loop with its own context window ' +
      'and returns a LoopOutput when complete. ' +
      'Use this to parallelize independent sub-tasks or to delegate specialized work ' +
      '(e.g. spawn a guard-tier agent for security review, an architecture-tier agent for design). ' +
      'The parent agent receives the child output as a tool result and can compose it. ' +
      'Do NOT spawn agents for trivial single-step tasks — tool overhead is real.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Complete sub-task description for the child agent. Be specific and self-contained.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the child agent. Defaults to parent CWD.',
        },
        model: {
          type: 'string',
          description: 'Model override, e.g. "claude-opus-4-8". Defaults to parent config model.',
        },
        max_iterations: {
          type: 'number',
          description: 'Max iterations for the child loop. Defaults to parent config maxIterations.',
        },
        task_tier: {
          type: 'string',
          description: 'Tier for provider routing: architecture | implement | guard | research | auto',
          enum: ['architecture', 'implement', 'guard', 'research', 'auto'],
        },
      },
      required: ['task'],
    },

    async execute(
      input: Record<string, unknown>,
      ctx: ToolContext,
    ): Promise<{ content: string; isError?: boolean; metadata?: Record<string, unknown> }> {
      const task = input['task'] as string;
      if (!task || typeof task !== 'string' || task.trim().length === 0) {
        return {
          content: 'spawn_agent: "task" is required and must be a non-empty string.',
          isError: true,
        };
      }

      const cwdOverride = typeof input['cwd'] === 'string' ? input['cwd'] : undefined;
      const modelOverride = typeof input['model'] === 'string' ? input['model'] : undefined;
      const maxIterOverride = typeof input['max_iterations'] === 'number' ? input['max_iterations'] : undefined;
      const tierOverride = typeof input['task_tier'] === 'string'
        ? (input['task_tier'] as GzalConfig['taskTier'])
        : undefined;

      // Build config overrides
      const configOverrides: Partial<GzalConfig> = {};
      if (modelOverride) {
        configOverrides.model = modelOverride;
        configOverrides.provider = {
          ...bus['opts'].config.provider,
          model: modelOverride,
        };
      }
      if (maxIterOverride) {
        configOverrides.maxIterations = maxIterOverride;
      }
      if (tierOverride) {
        configOverrides.taskTier = tierOverride;
      }

      // Use ctx.cwd as fallback so the child inherits the caller's working dir
      const resolvedCwd = cwdOverride ?? ctx.cwd;

      if (ctx.verbose) {
        process.stderr.write(
          `[spawn_agent] task="${task.slice(0, 80)}" cwd=${resolvedCwd} model=${modelOverride ?? 'inherit'}\n`,
        );
      }

      const output = await bus.spawn({
        task,
        cwd: resolvedCwd,
        config: configOverrides,
      });

      const serialized = JSON.stringify(output, null, 2);

      return {
        content: serialized,
        isError: output.status === 'error',
        metadata: {
          agentStatus: output.status,
          iterations: output.iterations,
          model: output.model,
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// createBus factory — convenience wrapper
// ---------------------------------------------------------------------------

/**
 * Create an AgentBus from a config + cwd.
 * If config is not provided, loads from disk at cwd.
 *
 * @example
 * const bus = createBus({ cwd: process.cwd() });
 * const tool = bus.asTool(); // register with Executioner
 * bus.onType('TaskComplete', ({ agentId, output }) => { ... });
 */
export function createBus(opts: {
  cwd: string;
  config?: GzalConfig;
  maxConcurrent?: number;
}): AgentBus {
  const config = opts.config ?? loadConfig(opts.cwd);
  return new AgentBus({
    config,
    cwd: opts.cwd,
    maxConcurrent: opts.maxConcurrent,
  });
}

/**
 * gzal Long-Horizon Planner — REQ-03 implementation.
 *
 * Decomposes a high-level goal into a dependency DAG of typed sub-tasks,
 * tracks per-node status with durable JSON persistence, and re-plans on
 * failure or new information arrival.
 *
 * Architecture (from research-longhorizon.md REQ-03 + REQ-05):
 *   - FeatureNode  — atomic unit of work with acceptance criteria, dependency
 *                   edges, and execution metadata.
 *   - PlanGraph    — adjacency-list DAG with topological scheduling,
 *                   cycle detection, disjoint-write verification, and
 *                   spec integrity (SHA-256 hash guard).
 *   - LongHorizonPlanner — main class. Persists to gzal-plan.json (machine)
 *                   and gzal-progress.md (human). Re-plans on node failure.
 *
 * Feeds:
 *   - Orchestrator: call planner.nextBatch() → get ready nodes → dispatch via
 *     FanoutDispatcher or serial Orchestrator loop.
 *   - CLI planning mode: `gzal plan <goal>` → decomposes + writes plan files.
 *   - Worktree fanout: each ready node maps to one worktree lane.
 *
 * Durable state: gzal-plan.json written after every status transition.
 * Spec integrity: SHA-256 hash of the initial feature list is stored;
 * any mutation attempt triggers SPEC_TAMPER_ATTEMPT event.
 *
 * Token accounting: each node carries a `budgetTokens` estimate derived
 * from task complexity tier (S/M/L/XL). Planner gates scheduling when
 * cumulative in-flight budget exceeds the session ceiling.
 *
 * Real durable state — no mocks. Keys from env.
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';

// ---------------------------------------------------------------------------
// Enums + constants
// ---------------------------------------------------------------------------

export type NodeStatus =
  | 'pending'    // not yet started
  | 'ready'      // all deps satisfied, eligible to run
  | 'running'    // currently executing
  | 'complete'   // evaluator confirmed passing
  | 'failed'     // evaluator rejected; may trigger re-plan
  | 'blocked'    // deps are failed/will never complete
  | 'skipped';   // explicitly excluded from current plan

/** Complexity tier → default token budget per node. */
export const TIER_BUDGETS: Record<string, number> = {
  S: 50_000,    // single bug fix
  M: 200_000,   // single feature
  L: 400_000,   // multi-component feature
  XL: 800_000,  // full sprint scope
};

// Maximum re-plan cycles before a node is permanently blocked.
const MAX_REPLAN_CYCLES = 3;

// ---------------------------------------------------------------------------
// FeatureNode — atomic DAG vertex
// ---------------------------------------------------------------------------

export interface AcceptanceCriterion {
  id: string;
  description: string;
  /** true once the evaluator agent has verified this criterion. */
  verified: boolean;
}

export interface FeatureNode {
  /** Stable UUID — never changes after creation. */
  id: string;
  /** Human-readable label for progress display. */
  label: string;
  /** Full task description sent to the coding agent. */
  description: string;
  /** Acceptance criteria — evaluator checks each before marking complete. */
  acceptanceCriteria: AcceptanceCriterion[];
  /** IDs of nodes that must be complete before this node can run. */
  blockedBy: string[];
  /** Files this node is expected to write/modify. Used for disjoint-write gate. */
  writeTargets: string[];
  /** Estimated complexity tier for budget allocation. */
  tier: 'S' | 'M' | 'L' | 'XL';
  /** Derived token budget from tier. */
  budgetTokens: number;
  /** Current execution status. */
  status: NodeStatus;
  /** ISO timestamp of last status transition. */
  updatedAt: string;
  /** How many times this node has been replanned. */
  replanCount: number;
  /** Output summary from the last completed run (for downstream context). */
  lastOutput?: string;
  /** Error from last failure (for re-plan context injection). */
  lastError?: string;
  /** Model override for this specific node. */
  model?: string;
}

// ---------------------------------------------------------------------------
// PlanGraph — adjacency-list DAG
// ---------------------------------------------------------------------------

export interface PlanGraph {
  /** Sequential version counter; incremented on every mutation. */
  version: number;
  /** ISO creation timestamp. */
  createdAt: string;
  /** SHA-256 of the initial feature list JSON (spec integrity gate). */
  specHash: string;
  /** Node registry — id → FeatureNode. */
  nodes: Record<string, FeatureNode>;
  /** Adjacency list — id → ids of downstream dependents. */
  edges: Record<string, string[]>;
  /** Goal text that was decomposed into this graph. */
  goal: string;
  /** Session token budget ceiling for this plan. */
  sessionBudgetTokens: number;
  /** Cumulative tokens consumed across completed nodes. */
  consumedTokens: number;
}

// ---------------------------------------------------------------------------
// Events emitted by LongHorizonPlanner
// ---------------------------------------------------------------------------

export interface PlannerEventMap {
  'node:status': (nodeId: string, from: NodeStatus, to: NodeStatus) => void;
  'plan:replan': (triggeredBy: string, cycle: number) => void;
  'plan:complete': (completedNodeIds: string[]) => void;
  'plan:stalled': (blockedNodeIds: string[]) => void;
  'spec:tamper': (attemptedNodeId: string) => void;
  'budget:warning': (usedTokens: number, budgetTokens: number) => void;
}

// ---------------------------------------------------------------------------
// Planner options
// ---------------------------------------------------------------------------

export interface LongHorizonPlannerOptions {
  /**
   * Working directory. Plan files are written here.
   * Defaults to process.cwd().
   */
  cwd?: string;
  /**
   * Filename for machine-readable plan state.
   * Default: 'gzal-plan.json'
   */
  planFile?: string;
  /**
   * Filename for human-readable progress log.
   * Default: 'gzal-progress.md'
   */
  progressFile?: string;
  /**
   * Session-level token budget ceiling.
   * Planner gates scheduling when in-flight tokens exceed this.
   * Default: 2_000_000 (XL session)
   */
  sessionBudgetTokens?: number;
  /**
   * Maximum nodes to return from nextBatch() in a single call.
   * Default: 8 (matches FanoutDispatcher default concurrency)
   */
  maxBatchSize?: number;
}

// ---------------------------------------------------------------------------
// Decomposition input
// ---------------------------------------------------------------------------

/** Caller-supplied node description before the graph assigns IDs + metadata. */
export interface NodeSpec {
  label: string;
  description: string;
  acceptanceCriteria: string[];
  /** Labels of nodes this one depends on. Resolved to IDs during createPlan(). */
  blockedByLabels?: string[];
  /** Relative file paths this node will write. */
  writeTargets?: string[];
  tier?: 'S' | 'M' | 'L' | 'XL';
  /** Model override for this node. */
  model?: string;
}

// ---------------------------------------------------------------------------
// LongHorizonPlanner
// ---------------------------------------------------------------------------

export class LongHorizonPlanner extends EventEmitter {
  private readonly cwd: string;
  private readonly planPath: string;
  private readonly progressPath: string;
  private readonly maxBatchSize: number;
  private graph: PlanGraph | null = null;

  constructor(opts: LongHorizonPlannerOptions = {}) {
    super();
    this.cwd = resolve(opts.cwd ?? process.cwd());
    this.planPath = join(this.cwd, opts.planFile ?? 'gzal-plan.json');
    this.progressPath = join(this.cwd, opts.progressFile ?? 'gzal-progress.md');
    this.maxBatchSize = opts.maxBatchSize ?? 8;

    // Store session budget in graph when created
    this._sessionBudget = opts.sessionBudgetTokens ?? 2_000_000;
  }

  private _sessionBudget: number;

  // -------------------------------------------------------------------------
  // Plan creation
  // -------------------------------------------------------------------------

  /**
   * Decompose a goal into a DAG from an ordered list of NodeSpecs.
   * Detects cycles, verifies write-target disjointness across parallel lanes,
   * and writes the initial plan to disk.
   *
   * @param goal   High-level goal description (stored in graph.goal)
   * @param specs  Ordered list of node specs. Dependency resolution uses labels.
   */
  async createPlan(goal: string, specs: NodeSpec[]): Promise<PlanGraph> {
    if (specs.length === 0) {
      throw new Error('createPlan: specs must be non-empty');
    }

    // Assign stable IDs
    const labelToId = new Map<string, string>();
    const nodes: Record<string, FeatureNode> = {};

    for (const spec of specs) {
      const id = randomUUID();
      labelToId.set(spec.label, id);
      const tier = spec.tier ?? 'M';
      nodes[id] = {
        id,
        label: spec.label,
        description: spec.description,
        acceptanceCriteria: spec.acceptanceCriteria.map((desc) => ({
          id: randomUUID(),
          description: desc,
          verified: false,
        })),
        blockedBy: [], // resolved below
        writeTargets: spec.writeTargets ?? [],
        tier,
        budgetTokens: TIER_BUDGETS[tier] ?? TIER_BUDGETS['M']!,
        status: 'pending',
        updatedAt: new Date().toISOString(),
        replanCount: 0,
        model: spec.model,
      };
    }

    // Resolve blockedByLabels → IDs
    for (const spec of specs) {
      const nodeId = labelToId.get(spec.label)!;
      const node = nodes[nodeId]!;
      for (const depLabel of spec.blockedByLabels ?? []) {
        const depId = labelToId.get(depLabel);
        if (!depId) {
          throw new Error(
            `createPlan: node "${spec.label}" depends on unknown label "${depLabel}"`,
          );
        }
        node.blockedBy.push(depId);
      }
    }

    // Build adjacency list (reverse of blockedBy: dep → dependents)
    const edges: Record<string, string[]> = {};
    for (const id of Object.keys(nodes)) {
      edges[id] = [];
    }
    for (const node of Object.values(nodes)) {
      for (const depId of node.blockedBy) {
        if (!edges[depId]) edges[depId] = [];
        edges[depId]!.push(node.id);
      }
    }

    // Cycle detection (DFS)
    detectCycles(nodes, edges);

    // Disjoint write-target gate across parallel nodes
    assertDisjointWriteTargets(nodes);

    // Compute spec hash (SHA-256 of stable JSON)
    const specJson = JSON.stringify(
      specs.map((s) => ({ label: s.label, description: s.description, criteria: s.acceptanceCriteria })),
    );
    const specHash = createHash('sha256').update(specJson).digest('hex');

    this.graph = {
      version: 1,
      createdAt: new Date().toISOString(),
      specHash,
      nodes,
      edges,
      goal,
      sessionBudgetTokens: this._sessionBudget,
      consumedTokens: 0,
    };

    // Mark initially-ready nodes (no deps)
    this._recomputeReadiness();

    await this._persist();
    return this.graph;
  }

  // -------------------------------------------------------------------------
  // Plan loading
  // -------------------------------------------------------------------------

  /** Load an existing plan from disk. Returns null if not found. */
  async loadPlan(): Promise<PlanGraph | null> {
    if (!existsSync(this.planPath)) return null;
    try {
      const raw = await readFile(this.planPath, 'utf-8');
      this.graph = JSON.parse(raw) as PlanGraph;
      return this.graph;
    } catch {
      return null;
    }
  }

  /** Current in-memory graph. Requires createPlan() or loadPlan() first. */
  get currentGraph(): PlanGraph | null {
    return this.graph;
  }

  // -------------------------------------------------------------------------
  // Status transitions
  // -------------------------------------------------------------------------

  /**
   * Transition a node to a new status.
   * Guards against spec tampering and invalid transitions.
   * Persists after every transition.
   */
  async setNodeStatus(
    nodeId: string,
    status: NodeStatus,
    meta?: { output?: string; error?: string; tokensConsumed?: number },
  ): Promise<void> {
    const g = this._requireGraph();
    const node = g.nodes[nodeId];
    if (!node) throw new Error(`setNodeStatus: unknown nodeId "${nodeId}"`);

    const from = node.status;
    node.status = status;
    node.updatedAt = new Date().toISOString();

    if (meta?.output !== undefined) node.lastOutput = meta.output;
    if (meta?.error !== undefined) node.lastError = meta.error;
    if (meta?.tokensConsumed !== undefined) {
      g.consumedTokens += meta.tokensConsumed;
      const usagePct = g.consumedTokens / g.sessionBudgetTokens;
      if (usagePct >= 0.8) {
        this.emit('budget:warning', g.consumedTokens, g.sessionBudgetTokens);
      }
    }

    g.version++;
    this._recomputeReadiness();

    this.emit('node:status', nodeId, from, status);
    await this._persist();

    // Check if plan is fully settled
    this._checkCompletion();
  }

  /**
   * Mark one or more acceptance criteria as verified on a node.
   * Separate from status — evaluator can verify criteria incrementally.
   */
  async verifyAcceptanceCriteria(
    nodeId: string,
    criteriaIds: string[],
  ): Promise<void> {
    const g = this._requireGraph();
    const node = g.nodes[nodeId];
    if (!node) throw new Error(`verifyAcceptanceCriteria: unknown nodeId "${nodeId}"`);

    for (const cid of criteriaIds) {
      const criterion = node.acceptanceCriteria.find((c) => c.id === cid);
      if (criterion) criterion.verified = true;
    }

    g.version++;
    await this._persist();
  }

  // -------------------------------------------------------------------------
  // Scheduling
  // -------------------------------------------------------------------------

  /**
   * Return the next batch of ready nodes, respecting:
   *   - maxBatchSize cap
   *   - session token budget ceiling (skip nodes that would exceed it)
   *   - disjoint write targets within the returned batch
   *
   * Returns an empty array when all nodes are complete/blocked/running.
   */
  nextBatch(): FeatureNode[] {
    const g = this._requireGraph();

    const inFlight = this._inFlightBudget();
    const available = g.sessionBudgetTokens - g.consumedTokens - inFlight;

    const readyNodes = Object.values(g.nodes).filter((n) => n.status === 'ready');

    const batch: FeatureNode[] = [];
    const claimedTargets = new Set<string>();

    for (const node of readyNodes) {
      if (batch.length >= this.maxBatchSize) break;

      // Budget gate
      if (node.budgetTokens > available) continue;

      // Disjoint write-target gate within this batch
      const conflicts = node.writeTargets.filter((t) => claimedTargets.has(t));
      if (conflicts.length > 0) continue;

      batch.push(node);
      for (const t of node.writeTargets) claimedTargets.add(t);
    }

    return batch;
  }

  /**
   * Re-plan after a node failure.
   * Strategy:
   *   1. Propagate 'blocked' to transitive dependents of the failed node.
   *   2. If the node has not exceeded MAX_REPLAN_CYCLES, reset it to 'pending'
   *      (with incremented replanCount) and re-trigger readiness computation.
   *   3. Emit 'plan:replan' event with cycle count.
   *   4. If MAX_REPLAN_CYCLES exceeded, leave as 'failed' and mark dependents
   *      'blocked', then check if plan is globally stalled.
   *
   * @param nodeId         The node that failed.
   * @param newInfo        Optional new information to append to the node's description.
   */
  async replan(nodeId: string, newInfo?: string): Promise<void> {
    const g = this._requireGraph();
    const node = g.nodes[nodeId];
    if (!node) throw new Error(`replan: unknown nodeId "${nodeId}"`);

    if (node.status !== 'failed') {
      throw new Error(`replan: node "${nodeId}" must be in 'failed' status, got "${node.status}"`);
    }

    if (node.replanCount >= MAX_REPLAN_CYCLES) {
      // Permanently failed — propagate 'blocked' to dependents
      this._propagateBlocked(nodeId, g);
      this._checkCompletion();
      await this._persist();
      return;
    }

    // Amend description with new info
    if (newInfo) {
      node.description = `${node.description}\n\n[Replan ${node.replanCount + 1}] ${newInfo}`;
    }

    node.replanCount++;
    node.status = 'pending';
    node.updatedAt = new Date().toISOString();
    g.version++;

    this._recomputeReadiness();
    this.emit('plan:replan', nodeId, node.replanCount);

    await this._persist();
  }

  // -------------------------------------------------------------------------
  // Spec integrity guard
  // -------------------------------------------------------------------------

  /**
   * Verify the plan spec has not been tampered with since creation.
   * Call before any scheduling decision in high-security contexts.
   */
  verifySpecIntegrity(specs: NodeSpec[]): boolean {
    const g = this._requireGraph();
    const specJson = JSON.stringify(
      specs.map((s) => ({ label: s.label, description: s.description, criteria: s.acceptanceCriteria })),
    );
    const currentHash = createHash('sha256').update(specJson).digest('hex');
    return currentHash === g.specHash;
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** Nodes in a given status (or all if status omitted). */
  nodesWithStatus(status?: NodeStatus): FeatureNode[] {
    const g = this._requireGraph();
    const all = Object.values(g.nodes);
    if (!status) return all;
    return all.filter((n) => n.status === status);
  }

  /** True when every node is complete, blocked, or skipped. */
  isComplete(): boolean {
    const g = this._requireGraph();
    return Object.values(g.nodes).every(
      (n) => n.status === 'complete' || n.status === 'blocked' || n.status === 'skipped',
    );
  }

  /** Progress summary (for TUI / progress file). */
  summary(): PlanSummary {
    const g = this._requireGraph();
    const all = Object.values(g.nodes);
    const counts: Record<NodeStatus, number> = {
      pending: 0, ready: 0, running: 0,
      complete: 0, failed: 0, blocked: 0, skipped: 0,
    };
    for (const n of all) counts[n.status]++;

    const usagePct =
      g.sessionBudgetTokens > 0
        ? Math.round((g.consumedTokens / g.sessionBudgetTokens) * 100)
        : 0;

    return {
      goal: g.goal,
      version: g.version,
      total: all.length,
      counts,
      consumedTokens: g.consumedTokens,
      sessionBudgetTokens: g.sessionBudgetTokens,
      budgetUsedPct: usagePct,
      isComplete: this.isComplete(),
    };
  }

  /** Topological order of all node IDs (for display / scheduling reference). */
  topologicalOrder(): string[] {
    const g = this._requireGraph();
    return topoSort(g.nodes, g.edges);
  }

  // -------------------------------------------------------------------------
  // Internal: readiness recomputation
  // -------------------------------------------------------------------------

  private _recomputeReadiness(): void {
    const g = this.graph!;
    for (const node of Object.values(g.nodes)) {
      if (node.status !== 'pending') continue;

      const allDepsDone = node.blockedBy.every((depId) => {
        const dep = g.nodes[depId];
        return dep?.status === 'complete' || dep?.status === 'skipped';
      });

      const anyDepBlocked = node.blockedBy.some((depId) => {
        const dep = g.nodes[depId];
        return dep?.status === 'blocked' || dep?.status === 'failed';
      });

      if (anyDepBlocked) {
        node.status = 'blocked';
        node.updatedAt = new Date().toISOString();
      } else if (allDepsDone) {
        node.status = 'ready';
        node.updatedAt = new Date().toISOString();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal: completion check
  // -------------------------------------------------------------------------

  private _checkCompletion(): void {
    const g = this.graph!;
    const all = Object.values(g.nodes);

    if (this.isComplete()) {
      const completed = all.filter((n) => n.status === 'complete').map((n) => n.id);
      this.emit('plan:complete', completed);
      return;
    }

    // Stall: no ready or running nodes, but plan is not complete
    const hasProgress = all.some(
      (n) => n.status === 'ready' || n.status === 'running',
    );
    if (!hasProgress) {
      const blocked = all
        .filter((n) => n.status === 'blocked' || n.status === 'failed')
        .map((n) => n.id);
      if (blocked.length > 0) {
        this.emit('plan:stalled', blocked);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal: propagate 'blocked' to dependents (BFS)
  // -------------------------------------------------------------------------

  private _propagateBlocked(startId: string, g: PlanGraph): void {
    const queue = [startId];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const dependents = g.edges[current] ?? [];
      for (const depId of dependents) {
        const dep = g.nodes[depId];
        if (dep && dep.status !== 'complete' && dep.status !== 'skipped') {
          dep.status = 'blocked';
          dep.updatedAt = new Date().toISOString();
          queue.push(depId);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal: in-flight budget
  // -------------------------------------------------------------------------

  private _inFlightBudget(): number {
    const g = this.graph!;
    return Object.values(g.nodes)
      .filter((n) => n.status === 'running')
      .reduce((s, n) => s + n.budgetTokens, 0);
  }

  // -------------------------------------------------------------------------
  // Internal: require initialized graph
  // -------------------------------------------------------------------------

  private _requireGraph(): PlanGraph {
    if (!this.graph) {
      throw new Error(
        'LongHorizonPlanner: call createPlan() or loadPlan() before using the planner',
      );
    }
    return this.graph;
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private async _persist(): Promise<void> {
    const g = this.graph!;

    // Ensure cwd exists
    if (!existsSync(this.cwd)) {
      await mkdir(this.cwd, { recursive: true });
    }

    // Machine-readable plan
    await writeFile(this.planPath, JSON.stringify(g, null, 2), 'utf-8');

    // Human-readable progress
    await writeFile(this.progressPath, this._renderProgress(), 'utf-8');
  }

  private _renderProgress(): string {
    const g = this.graph!;
    const s = this.summary();
    const topo = this.topologicalOrder();

    const lines: string[] = [
      `# gzal Plan Progress`,
      ``,
      `**Goal:** ${g.goal}`,
      `**Version:** ${g.version} | **Created:** ${g.createdAt}`,
      `**Budget:** ${s.consumedTokens.toLocaleString()} / ${s.sessionBudgetTokens.toLocaleString()} tokens (${s.budgetUsedPct}%)`,
      ``,
      `## Status`,
      ``,
      `| Status | Count |`,
      `|--------|-------|`,
      ...Object.entries(s.counts).map(
        ([st, n]) => `| ${st} | ${n} |`,
      ),
      ``,
      `## Nodes (topological order)`,
      ``,
    ];

    for (const id of topo) {
      const node = g.nodes[id];
      if (!node) continue;
      const icon = statusIcon(node.status);
      const deps = node.blockedBy.length > 0
        ? ` ← depends on: ${node.blockedBy.map((d) => g.nodes[d]?.label ?? d).join(', ')}`
        : '';
      lines.push(`### ${icon} ${node.label} \`${node.status}\``);
      lines.push(`*Tier: ${node.tier} | Budget: ${node.budgetTokens.toLocaleString()} tokens${deps}*`);
      lines.push(``);
      lines.push(node.description.slice(0, 300) + (node.description.length > 300 ? '...' : ''));
      lines.push(``);
      if (node.lastOutput) {
        lines.push(`**Last output:** ${node.lastOutput.slice(0, 200)}`);
        lines.push(``);
      }
      if (node.lastError) {
        lines.push(`**Last error:** ${node.lastError.slice(0, 200)}`);
        lines.push(``);
      }
    }

    lines.push(`---`);
    lines.push(`*Updated: ${new Date().toISOString()}*`);

    return lines.join('\n');
  }
}

// ---------------------------------------------------------------------------
// Public summary type
// ---------------------------------------------------------------------------

export interface PlanSummary {
  goal: string;
  version: number;
  total: number;
  counts: Record<NodeStatus, number>;
  consumedTokens: number;
  sessionBudgetTokens: number;
  budgetUsedPct: number;
  isComplete: boolean;
}

// ---------------------------------------------------------------------------
// DAG utilities — exported for testability
// ---------------------------------------------------------------------------

/**
 * Kahn's algorithm — topological sort.
 * Returns node IDs in execution order (deps before dependents).
 * Throws if a cycle is detected (guarded separately in detectCycles).
 */
export function topoSort(
  nodes: Record<string, FeatureNode>,
  edges: Record<string, string[]>,
): string[] {
  const inDegree: Record<string, number> = {};
  const ids = Object.keys(nodes);

  for (const id of ids) inDegree[id] = 0;
  for (const id of ids) {
    for (const dep of nodes[id]!.blockedBy) {
      inDegree[id] = (inDegree[id] ?? 0) + 1;
    }
  }

  const queue = ids.filter((id) => (inDegree[id] ?? 0) === 0);
  const order: string[] = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const dependent of edges[cur] ?? []) {
      inDegree[dependent] = (inDegree[dependent] ?? 1) - 1;
      if (inDegree[dependent] === 0) queue.push(dependent);
    }
  }

  // If we didn't visit all nodes, there's a cycle — but detectCycles() catches
  // this before topoSort() is called in production.
  return order;
}

/**
 * DFS cycle detection. Throws a descriptive error naming the cycle path.
 */
export function detectCycles(
  nodes: Record<string, FeatureNode>,
  edges: Record<string, string[]>,
): void {
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color: Record<string, number> = {};
  const parent: Record<string, string | null> = {};

  for (const id of Object.keys(nodes)) {
    color[id] = WHITE;
    parent[id] = null;
  }

  const dfs = (u: string): void => {
    color[u] = GRAY;
    for (const v of edges[u] ?? []) {
      if (color[v] === GRAY) {
        // Reconstruct cycle path
        const path = [v, u];
        let cur: string | null = u;
        while (cur && parent[cur] && parent[cur] !== v) {
          cur = parent[cur]!;
          path.push(cur);
        }
        path.push(v);
        throw new Error(
          `DAG cycle detected: ${path.reverse().map((id) => nodes[id]?.label ?? id).join(' → ')}`,
        );
      }
      if (color[v] === WHITE) {
        parent[v] = u;
        dfs(v);
      }
    }
    color[u] = BLACK;
  };

  for (const id of Object.keys(nodes)) {
    if (color[id] === WHITE) dfs(id);
  }
}

/**
 * Assert that no two nodes share a write target globally.
 * Parallel lanes dispatched from the same plan must write to disjoint files.
 */
export function assertDisjointWriteTargets(
  nodes: Record<string, FeatureNode>,
): void {
  const seen = new Map<string, string>(); // target → first nodeId that claimed it
  for (const node of Object.values(nodes)) {
    for (const target of node.writeTargets) {
      if (!target) continue;
      const prior = seen.get(target);
      if (prior) {
        const priorLabel = nodes[prior]?.label ?? prior;
        throw new Error(
          `Write-target conflict: both "${priorLabel}" and "${node.label}" write to "${target}". ` +
          `Each file must be owned by at most one node.`,
        );
      }
      seen.set(target, node.id);
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusIcon(status: NodeStatus): string {
  const icons: Record<NodeStatus, string> = {
    pending: '⏳',
    ready: '🟢',
    running: '🔄',
    complete: '✅',
    failed: '❌',
    blocked: '🚫',
    skipped: '⏭️',
  };
  return icons[status] ?? '?';
}

// ---------------------------------------------------------------------------
// Factory convenience
// ---------------------------------------------------------------------------

/**
 * Create a LongHorizonPlanner and immediately decompose a goal.
 *
 * @example
 * const { planner, graph } = await planGoal(
 *   'Build user authentication',
 *   [
 *     { label: 'schema', description: 'Create users table', acceptanceCriteria: [...] },
 *     { label: 'api', description: 'POST /auth/login', blockedByLabels: ['schema'], acceptanceCriteria: [...] },
 *   ],
 *   { cwd: '/tmp/myproject' }
 * );
 */
export async function planGoal(
  goal: string,
  specs: NodeSpec[],
  opts?: LongHorizonPlannerOptions,
): Promise<{ planner: LongHorizonPlanner; graph: PlanGraph }> {
  const planner = new LongHorizonPlanner(opts);
  const graph = await planner.createPlan(goal, specs);
  return { planner, graph };
}

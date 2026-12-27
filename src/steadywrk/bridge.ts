/**
 * gzal — SteadyWrk Bridge (gzal REPLACES maestro/sirius)
 *
 * Control plane client for the SteadyWrk brain API.
 * Auth: STEADYWRK_BRAIN_TOKEN env bearer (same header the brain expects: x-brain-token).
 * Base URL: STEADYWRK_BASE_URL env or https://steadywrk.app
 *
 * Endpoints covered (read from brain routes):
 *   GET  /api/brain/status    — agents, services, domains, providers, metrics, blockers
 *   GET  /api/brain/state     — claws, OCTV, dispatch stats, hardening, autonomy
 *   GET  /api/brain/metrics   — provider health, RPM, swarm, infrastructure
 *   GET  /api/brain/agents    — swarm missions + pending handoffs
 *   GET  /api/brain/directive — list directives (optional ?status=&limit=)
 *   POST /api/brain/directive — submit directive → SSE stream of events
 *   DEL  /api/brain/directive — kill directive by ?id= or ?id=all
 *
 * CLI surface: gzal steadywrk <cmd> [options]
 *   status                   Print live brain status (agents, services, blockers)
 *   state                    Print full brain state (claws, OCTV, dispatch, hardening)
 *   metrics                  Print provider health + RPM + swarm stats
 *   agents                   Print active swarm missions + pending handoffs
 *   directives [--status <s>] [--limit <n>]  List directives
 *   directive  <text>        Submit a new directive and stream events
 *   kill       <id|all>      Kill a directive by ID or all active
 */

// ---------------------------------------------------------------------------
// Types derived from live brain API shapes
// ---------------------------------------------------------------------------

export interface BrainAgent {
  id: string;
  designation: string;
  name: string;
  role: string;
  tier: string;
  models: { primary: string; fallback: string[] };
  status: string;
  claw: string;
}

export interface BrainService {
  id: string;
  name: string;
  purpose: string;
  status: string;
}

export interface BrainBlocker {
  id: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  description: string;
  owner: string;
}

export interface BrainStatusResponse {
  production: Record<string, unknown>;
  domains: Array<{ domain: string; status: string; purpose: string }>;
  agents: BrainAgent[];
  services: BrainService[];
  providers: {
    total: number;
    configured: string[];
  };
  metrics: {
    totalTables: number;
    totalApiRoutes: number;
    totalDoctrine: number;
    totalProviders: number;
    freeTokensPerMonth: string;
    agentSummary: { active: number; partial: number; docked: number; total: number };
    claws: Record<string, { agents: string[]; status: string }>;
  };
  blockers: BrainBlocker[];
  timestamp: string;
}

export interface ClawState {
  name: string;
  status: string;
  agents: string[];
  models: string[];
  purpose: string;
}

export interface BrainStateResponse {
  identity: { name: string; designation: string; model: string; role: string; version: string };
  claws: Record<string, ClawState>;
  domains: Record<string, { status: string; purpose: string }>;
  existentialRisks: Array<{ id: number; risk: string; impact: string; status: string }>;
  execution: {
    currentPhase: string;
    completion: number;
    nextAction: string;
    providers: { total: number; brain: string[]; muscle: string[]; freeTokens: string };
  };
  brain: Record<string, unknown>;
  octv: { mutations: number; proposed: number; applied: number };
  interviews: { total: number; active: number; completed: number };
  passkeys: { enrolled: number; devices: Array<{ name: string | null; lastUsed: string | null }> };
  dispatch: { total: number; active: number; completed: number; pending: number };
  hardening: {
    version: string;
    applied: Array<{ fix: string; status: string; detail: string }>;
    pending: Array<{ fix: string; priority: string; detail: string }>;
  };
  autonomy: {
    level: number;
    online: string[];
    blocked: Array<{ capability: string; blocker: string; owner: string; priority: string }>;
  };
  timestamp: string;
}

export interface BrainMetricsResponse {
  providers: {
    total: number;
    configured: number;
    free: number;
    freeConfigured: number;
    details: Array<{
      id: string;
      configured: boolean;
      tier: string;
      freeQuota: string;
      endpoint: string;
    }>;
  };
  rpm: {
    current: number;
    theoretical: number;
    freeTierTokens: string;
    breakdown: Record<string, string>;
  };
  live: Record<string, unknown>;
  swarm: {
    agents: number;
    active: number;
    claws: Record<string, { agents: string[]; status: string }>;
  };
  infrastructure: {
    mcpServers: number;
    mcpTools: number;
    agentTypes: number;
    doctrineFiles: number;
    freeToolsAvailable: number;
    freeToolsActive: number;
  };
  autonomy: { level: number; capabilities: string[] };
  timestamp: string;
}

export interface BrainAgentsResponse {
  missions: Array<Record<string, unknown>>;
  handoffs: Array<Record<string, unknown>>;
  summary: { activeMissions: number; pendingHandoffs: number };
  timestamp: string;
}

export interface BrainDirective {
  id: string;
  directive: string;
  priority: string;
  status: string;
  clawHint?: string;
  createdAt: string;
  tasks?: Array<{ id: string; claw: string; action: string; status: string }>;
}

export interface BrainDirectivesResponse {
  directives: BrainDirective[];
  count: number;
}

/** SSE event types emitted by POST /api/brain/directive */
export type DirectiveEventType =
  | 'directive_accepted'
  | 'decomposed'
  | 'task_start'
  | 'task_complete'
  | 'task_skip'
  | 'task_error'
  | 'directive_complete'
  | 'degraded'
  | 'error';

export interface DirectiveEvent {
  type: DirectiveEventType;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Client errors
// ---------------------------------------------------------------------------

export class BrainAuthError extends Error {
  constructor(baseUrl: string) {
    super(
      `SteadyWrk brain auth failed (${baseUrl}). ` +
        'Set STEADYWRK_BRAIN_TOKEN env var — must match the brain API bearer.',
    );
    this.name = 'BrainAuthError';
  }
}

export class BrainApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly endpoint: string,
    message: string,
  ) {
    super(`Brain API error ${status} on ${endpoint}: ${message}`);
    this.name = 'BrainApiError';
  }
}

// ---------------------------------------------------------------------------
// SteadyWrkClient — the real HTTP client
// ---------------------------------------------------------------------------

/**
 * Low-level client for the SteadyWrk brain API.
 * All methods throw BrainAuthError (401) or BrainApiError (other non-2xx).
 */
export class SteadyWrkClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(opts?: { baseUrl?: string; token?: string; timeoutMs?: number }) {
    this.baseUrl = (
      opts?.baseUrl ?? process.env['STEADYWRK_BASE_URL'] ?? 'https://steadywrk.app'
    ).replace(/\/$/, '');

    const token = opts?.token ?? process.env['STEADYWRK_BRAIN_TOKEN'] ?? '';
    if (!token) {
      throw new BrainAuthError(this.baseUrl);
    }
    this.token = token;
    this.timeoutMs = opts?.timeoutMs ?? 30_000;
  }

  // -------------------------------------------------------------------------
  // Internal fetch helpers
  // -------------------------------------------------------------------------

  private headers(): Record<string, string> {
    return {
      'x-brain-token': this.token,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  private async fetchJson<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 401 || res.status === 403) {
      throw new BrainAuthError(this.baseUrl);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: string };
        detail = body.error ?? '';
      } catch {
        detail = await res.text().catch(() => '');
      }
      throw new BrainApiError(res.status, path, detail);
    }

    return res.json() as Promise<T>;
  }

  private async postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 401 || res.status === 403) {
      throw new BrainAuthError(this.baseUrl);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const b = (await res.json()) as { error?: string };
        detail = b.error ?? '';
      } catch {
        detail = await res.text().catch(() => '');
      }
      throw new BrainApiError(res.status, path, detail);
    }

    return res.json() as Promise<T>;
  }

  private async deleteJson<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method: 'DELETE',
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 401 || res.status === 403) {
      throw new BrainAuthError(this.baseUrl);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const b = (await res.json()) as { error?: string };
        detail = b.error ?? '';
      } catch {
        detail = await res.text().catch(() => '');
      }
      throw new BrainApiError(res.status, path, detail);
    }

    return res.json() as Promise<T>;
  }

  // -------------------------------------------------------------------------
  // Public API methods
  // -------------------------------------------------------------------------

  /** GET /api/brain/status — agents, services, domains, metrics, blockers. */
  async getStatus(): Promise<BrainStatusResponse> {
    return this.fetchJson<BrainStatusResponse>('/api/brain/status');
  }

  /** GET /api/brain/state — claws, OCTV, dispatch, hardening, autonomy. */
  async getState(): Promise<BrainStateResponse> {
    return this.fetchJson<BrainStateResponse>('/api/brain/state');
  }

  /** GET /api/brain/metrics — provider health + RPM + swarm + infrastructure. */
  async getMetrics(): Promise<BrainMetricsResponse> {
    return this.fetchJson<BrainMetricsResponse>('/api/brain/metrics');
  }

  /** GET /api/brain/agents — swarm missions + pending handoffs. */
  async getAgents(): Promise<BrainAgentsResponse> {
    return this.fetchJson<BrainAgentsResponse>('/api/brain/agents');
  }

  /** GET /api/brain/directive — list directives. */
  async listDirectives(opts?: {
    status?: string;
    limit?: number;
  }): Promise<BrainDirectivesResponse> {
    const params = new URLSearchParams();
    if (opts?.status) params.set('status', opts.status);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.fetchJson<BrainDirectivesResponse>(
      `/api/brain/directive${qs ? `?${qs}` : ''}`,
    );
  }

  /**
   * POST /api/brain/directive — submit directive, stream SSE events.
   * Yields DirectiveEvent objects as they arrive.
   * The caller is responsible for handling the 'directive_complete' / 'error' events.
   */
  async *submitDirective(opts: {
    directive: string;
    priority?: 'normal' | 'critical';
    clawHint?: 'fm' | 'talent' | 'intel' | 'defense' | 'cortex';
    domain?: string;
  }): AsyncGenerator<DirectiveEvent> {
    const url = `${this.baseUrl}/api/brain/directive`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'x-brain-token': this.token,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        directive: opts.directive,
        priority: opts.priority ?? 'normal',
        ...(opts.clawHint && { clawHint: opts.clawHint }),
        ...(opts.domain && { domain: opts.domain }),
      }),
      signal: AbortSignal.timeout(120_000), // directives can be slow — 2 min
    });

    if (res.status === 401 || res.status === 403) {
      throw new BrainAuthError(this.baseUrl);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const b = (await res.json()) as { error?: string };
        detail = b.error ?? '';
      } catch {
        detail = await res.text().catch(() => '');
      }
      throw new BrainApiError(res.status, '/api/brain/directive', detail);
    }

    if (!res.body) {
      throw new BrainApiError(0, '/api/brain/directive', 'No response body');
    }

    // Parse SSE stream — format: "event: <type>\ndata: <json>\n\n"
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        if (!block.trim()) continue;

        let eventType = 'message';
        let dataLine = '';

        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) {
            eventType = line.slice(7).trim();
          } else if (line.startsWith('data: ')) {
            dataLine = line.slice(6).trim();
          }
        }

        if (!dataLine) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(dataLine) as Record<string, unknown>;
        } catch {
          continue;
        }

        yield { type: eventType as DirectiveEventType, data: parsed };
      }
    }
  }

  /** DELETE /api/brain/directive?id=<id> — kill a specific directive. */
  async killDirective(id: string): Promise<{ killed: boolean; id: string }> {
    return this.deleteJson<{ killed: boolean; id: string }>(
      `/api/brain/directive?id=${encodeURIComponent(id)}`,
    );
  }

  /** DELETE /api/brain/directive?id=all — kill all active directives. */
  async killAllDirectives(): Promise<{ killed: boolean; message: string }> {
    return this.deleteJson<{ killed: boolean; message: string }>('/api/brain/directive?id=all');
  }
}

// ---------------------------------------------------------------------------
// Singleton factory — reuses one client per process (no reconnect overhead)
// ---------------------------------------------------------------------------

let _client: SteadyWrkClient | null = null;

/**
 * Get or create the singleton SteadyWrkClient.
 * Reads STEADYWRK_BRAIN_TOKEN + STEADYWRK_BASE_URL from env.
 * Throws BrainAuthError if token is missing.
 */
export function getSteadyWrkClient(opts?: {
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
}): SteadyWrkClient {
  if (!_client || opts) {
    _client = new SteadyWrkClient(opts);
  }
  return _client;
}

// ---------------------------------------------------------------------------
// CLI command handler — gzal steadywrk <cmd> [args]
// ---------------------------------------------------------------------------

const isColor = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;
const bold = (s: string): string => (isColor ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string): string => (isColor ? `\x1b[2m${s}\x1b[0m` : s);
const green = (s: string): string => (isColor ? `\x1b[32m${s}\x1b[0m` : s);
const red = (s: string): string => (isColor ? `\x1b[31m${s}\x1b[0m` : s);
const yellow = (s: string): string => (isColor ? `\x1b[33m${s}\x1b[0m` : s);
const cyan = (s: string): string => (isColor ? `\x1b[36m${s}\x1b[0m` : s);

/** Format severity as colored string. */
function fmtSeverity(sev: string): string {
  switch (sev) {
    case 'critical': return red(sev.toUpperCase());
    case 'high': return yellow(sev.toUpperCase());
    case 'medium': return cyan(sev.toUpperCase());
    default: return dim(sev.toUpperCase());
  }
}

/** Print the brain status summary. */
function printStatus(data: BrainStatusResponse): void {
  const prod = data.production as { status?: string; db?: string };
  process.stdout.write(`${bold('Production')} ${prod.status === 'ok' ? green('OK') : red(prod.status ?? 'unknown')}`);
  if (prod.db) process.stdout.write(` db=${dim(String(prod.db))}`);
  process.stdout.write('\n');

  process.stdout.write(`${bold('Agents')} ${data.metrics.agentSummary.active}/${data.metrics.agentSummary.total} active\n`);
  process.stdout.write(`${bold('Providers')} ${data.providers.configured.length}/${data.providers.total} configured: ${dim(data.providers.configured.join(', '))}\n`);
  process.stdout.write(`${bold('Free tokens')} ${data.metrics.freeTokensPerMonth}/month\n`);

  if (data.services.length > 0) {
    process.stdout.write(`${bold('Services')}\n`);
    for (const svc of data.services) {
      const icon = svc.status === 'LIVE' ? green('●') : yellow('○');
      process.stdout.write(`  ${icon} ${svc.name.padEnd(14)} ${dim(svc.purpose)}\n`);
    }
  }

  if (data.blockers.length > 0) {
    process.stdout.write(`${bold('Blockers')}\n`);
    for (const b of data.blockers) {
      process.stdout.write(`  ${fmtSeverity(b.severity)} [${b.owner}] ${b.description}\n`);
    }
  }

  process.stdout.write(`${dim(data.timestamp)}\n`);
}

/** Print brain state summary. */
function printState(data: BrainStateResponse): void {
  const id = data.identity;
  process.stdout.write(`${bold('Identity')} ${id.name} ${id.designation} (${id.model}) — ${id.role}\n`);
  process.stdout.write(`${bold('Phase')} ${data.execution.currentPhase}\n`);
  process.stdout.write(`${bold('Completion')} ${Math.round(data.execution.completion * 100)}%\n`);
  process.stdout.write(`${bold('Autonomy')} ${Math.round(data.autonomy.level * 100)}%\n`);

  process.stdout.write(`${bold('Claws')}\n`);
  for (const [key, claw] of Object.entries(data.claws)) {
    const icon = claw.status === 'active' ? green('●') : dim('○');
    process.stdout.write(`  ${icon} ${claw.name.padEnd(16)} ${dim(claw.agents.join(', '))}\n`);
    void key;
  }

  process.stdout.write(`${bold('Dispatch')} total=${data.dispatch.total} active=${data.dispatch.active} pending=${data.dispatch.pending}\n`);
  process.stdout.write(`${bold('OCTV')} mutations=${data.octv.mutations} proposed=${data.octv.proposed} applied=${data.octv.applied}\n`);

  if (data.autonomy.blocked.length > 0) {
    process.stdout.write(`${bold('Blocked capabilities')}\n`);
    for (const b of data.autonomy.blocked) {
      process.stdout.write(`  ${yellow(b.priority)} ${b.capability}: ${dim(b.blocker)}\n`);
    }
  }

  process.stdout.write(`${dim(data.timestamp)}\n`);
}

/** Print metrics summary. */
function printMetrics(data: BrainMetricsResponse): void {
  process.stdout.write(`${bold('Providers')} ${data.providers.configured}/${data.providers.total} configured (${data.providers.freeConfigured} free tier active)\n`);
  process.stdout.write(`${bold('RPM')} current=${data.rpm.current} theoretical=${data.rpm.theoretical}\n`);
  process.stdout.write(`${bold('Free tier')} ${data.rpm.freeTierTokens}\n`);
  process.stdout.write(`${bold('Swarm')} ${data.swarm.active}/${data.swarm.agents} agents active\n`);
  process.stdout.write(`${bold('Infrastructure')} ${data.infrastructure.mcpServers} MCP servers, ${data.infrastructure.mcpTools} tools, ${data.infrastructure.agentTypes} agent types\n`);

  const configured = data.providers.details.filter((p) => p.configured);
  if (configured.length > 0) {
    process.stdout.write(`${bold('Live providers')}\n`);
    for (const p of configured) {
      process.stdout.write(`  ${green('●')} ${p.id.padEnd(14)} ${dim(p.tier.padEnd(8))} ${p.freeQuota}\n`);
    }
  }

  process.stdout.write(`${dim(data.timestamp)}\n`);
}

/** Print agents summary. */
function printAgents(data: BrainAgentsResponse): void {
  process.stdout.write(`${bold('Missions')} active=${data.summary.activeMissions} total=${data.missions.length}\n`);
  process.stdout.write(`${bold('Handoffs')} pending=${data.summary.pendingHandoffs}\n`);

  if (data.missions.length > 0) {
    process.stdout.write(`${bold('Recent missions')}\n`);
    for (const m of data.missions.slice(0, 10) as Array<Record<string, unknown>>) {
      const status = String(m['status'] ?? '');
      const icon = status === 'active' ? green('●') : status === 'completed' ? dim('✓') : yellow('○');
      process.stdout.write(`  ${icon} ${String(m['id'] ?? '').slice(0, 8)} ${dim(String(m['objective'] ?? m['type'] ?? '').slice(0, 60))}\n`);
    }
  }

  process.stdout.write(`${dim(data.timestamp)}\n`);
}

/** Print directives list. */
function printDirectives(data: BrainDirectivesResponse): void {
  process.stdout.write(`${bold('Directives')} ${data.count} total\n`);
  for (const d of data.directives) {
    const statusColor =
      d.status === 'completed' ? green :
      d.status === 'executing' || d.status === 'decomposing' ? yellow :
      d.status === 'killed' || d.status === 'failed' ? red :
      dim;

    process.stdout.write(
      `  ${statusColor(d.status.padEnd(12))} [${d.id.slice(0, 8)}] ${d.directive.slice(0, 60)}${d.directive.length > 60 ? '…' : ''}\n`,
    );
  }
}

/** Stream and print directive events. */
async function runDirectiveStream(
  client: SteadyWrkClient,
  opts: {
    directive: string;
    priority?: 'normal' | 'critical';
    clawHint?: 'fm' | 'talent' | 'intel' | 'defense' | 'cortex';
  },
): Promise<void> {
  process.stdout.write(`${bold('Directive')} ${dim(opts.directive.slice(0, 80))}\n`);

  for await (const event of client.submitDirective(opts)) {
    switch (event.type) {
      case 'directive_accepted': {
        const d = event.data as { id?: string; status?: string };
        process.stdout.write(`${dim('accepted')} id=${d.id?.slice(0, 8) ?? '?'} status=${d.status ?? '?'}\n`);
        break;
      }
      case 'decomposed': {
        const d = event.data as { taskCount?: number; tasks?: Array<{ id: string; claw: string; action: string }> };
        process.stdout.write(`${cyan('decomposed')} ${d.taskCount ?? 0} tasks\n`);
        for (const t of d.tasks ?? []) {
          process.stdout.write(`  ${dim(t.id)} [${t.claw}] ${t.action.slice(0, 60)}\n`);
        }
        break;
      }
      case 'task_start': {
        const d = event.data as { taskId?: string; claw?: string; action?: string };
        process.stdout.write(`${yellow('→')} [${d.claw ?? '?'}] ${d.taskId?.slice(0, 8) ?? '?'}: ${String(d.action ?? '').slice(0, 60)}\n`);
        break;
      }
      case 'task_complete': {
        const d = event.data as { taskId?: string; claw?: string; result?: string };
        process.stdout.write(`${green('✓')} [${d.claw ?? '?'}] ${d.taskId?.slice(0, 8) ?? '?'}: ${String(d.result ?? '').slice(0, 80)}\n`);
        break;
      }
      case 'task_error': {
        const d = event.data as { taskId?: string; error?: string };
        process.stdout.write(`${red('✗')} ${d.taskId?.slice(0, 8) ?? '?'}: ${d.error ?? 'unknown error'}\n`);
        break;
      }
      case 'task_skip': {
        const d = event.data as { taskId?: string; reason?: string };
        process.stdout.write(`${dim('skip')} ${d.taskId?.slice(0, 8) ?? '?'}: ${d.reason ?? ''}\n`);
        break;
      }
      case 'directive_complete': {
        const d = event.data as { tasksCompleted?: number; tasksTotal?: number; status?: string };
        const icon = d.status === 'completed' ? green('✓') : yellow('~');
        process.stdout.write(`${icon} ${d.tasksCompleted ?? 0}/${d.tasksTotal ?? 0} tasks ${d.status ?? ''}\n`);
        break;
      }
      case 'degraded': {
        const d = event.data as { reason?: string };
        process.stdout.write(`${yellow('degraded')} ${d.reason ?? 'no inference provider'}\n`);
        break;
      }
      case 'error': {
        const d = event.data as { error?: string };
        process.stdout.write(`${red('error')} ${d.error ?? 'unknown'}\n`);
        break;
      }
    }
  }
}

/**
 * steadywrkCommand — the gzal CLI handler for `gzal steadywrk <cmd>`.
 *
 * @param subArgs  argv starting AFTER "steadywrk" — e.g. ["status"] or ["directive", "Fix the bug"]
 * @param flags    parsed flags map from cli.ts
 */
export async function steadywrkCommand(
  subArgs: string[],
  flags: Map<string, string | boolean>,
): Promise<void> {
  const subCmd = subArgs[0] ?? 'status';

  // Build client (throws BrainAuthError if token missing)
  let client: SteadyWrkClient;
  try {
    client = getSteadyWrkClient({
      baseUrl: flags.get('base-url') as string | undefined,
      token: flags.get('token') as string | undefined,
    });
  } catch (err) {
    process.stderr.write(`${red('[steadywrk]')} ${err instanceof Error ? err.message : String(err)}\n`);
    process.stderr.write(`Set STEADYWRK_BRAIN_TOKEN env var.\n`);
    process.exit(1);
    return;
  }

  try {
    switch (subCmd) {
      case 'status': {
        const data = await client.getStatus();
        printStatus(data);
        break;
      }

      case 'state': {
        const data = await client.getState();
        printState(data);
        break;
      }

      case 'metrics': {
        const data = await client.getMetrics();
        printMetrics(data);
        break;
      }

      case 'agents': {
        const data = await client.getAgents();
        printAgents(data);
        break;
      }

      case 'directives': {
        const statusFilter = flags.get('status') as string | undefined;
        const limitFlag = flags.get('limit');
        const limit = limitFlag ? parseInt(limitFlag as string, 10) : undefined;
        const data = await client.listDirectives({ status: statusFilter, limit });
        printDirectives(data);
        break;
      }

      case 'directive': {
        const text = subArgs.slice(1).join(' ').trim();
        if (!text) {
          process.stderr.write(`${red('error')} Usage: gzal steadywrk directive <text>\n`);
          process.exit(1);
          return;
        }
        const priority = flags.get('priority') as 'normal' | 'critical' | undefined;
        const clawHint = flags.get('claw') as 'fm' | 'talent' | 'intel' | 'defense' | 'cortex' | undefined;
        await runDirectiveStream(client, { directive: text, priority, clawHint });
        break;
      }

      case 'kill': {
        const id = subArgs[1];
        if (!id) {
          process.stderr.write(`${red('error')} Usage: gzal steadywrk kill <id|all>\n`);
          process.exit(1);
          return;
        }
        if (id === 'all') {
          const res = await client.killAllDirectives();
          process.stdout.write(`${res.killed ? green('killed') : red('failed')} ${res.message}\n`);
        } else {
          const res = await client.killDirective(id);
          process.stdout.write(`${res.killed ? green('killed') : red('failed')} id=${res.id}\n`);
        }
        break;
      }

      default: {
        process.stderr.write(`${yellow('[steadywrk]')} Unknown subcommand: ${subCmd}\n`);
        process.stderr.write(`Available: status, state, metrics, agents, directives, directive, kill\n`);
        process.exit(1);
      }
    }
  } catch (err) {
    if (err instanceof BrainAuthError) {
      process.stderr.write(`${red('[steadywrk auth]')} ${err.message}\n`);
      process.exit(1);
    } else if (err instanceof BrainApiError) {
      process.stderr.write(`${red(`[steadywrk ${err.status}]`)} ${err.message}\n`);
      process.exit(1);
    } else {
      process.stderr.write(`${red('[steadywrk]')} ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }
}

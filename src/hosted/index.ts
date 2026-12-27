/**
 * gzal Hosted Cloud — thin client stub for GZAL_CLOUD_URL.
 *
 * Feature-flagged OFF by default (local-first; no cloud required).
 * When GZAL_CLOUD_URL is set AND the feature flag is enabled, this client
 * syncs session metadata, usage telemetry, and tier entitlements to the
 * gzal cloud backend.
 *
 * Design contract:
 *   - LOCAL ALWAYS WORKS. Cloud sync is best-effort; failures are silent.
 *   - No cloud key required for local operation.
 *   - The client NEVER blocks the main execution path.
 *   - Sync runs fire-and-forget (non-awaited) unless explicitly flushed.
 *
 * Wire-in point (orchestrator.ts or session.ts):
 *   const cloud = createHostedClient();
 *   if (cloud.isEnabled()) {
 *     cloud.syncSession(sessionId, { model, usage, tier }).catch(() => {});
 *   }
 *
 * Env vars:
 *   GZAL_CLOUD_URL          — base URL of the gzal cloud API (e.g. https://cloud.gzal.dev)
 *   GZAL_CLOUD_KEY          — bearer token for authenticating to the cloud API
 *   GZAL_CLOUD_ENABLED      — set to "1" or "true" to enable (default: off)
 *   GZAL_CLOUD_TIMEOUT_MS   — per-request timeout in ms (default: 5000)
 *
 * Protocol (v1 — stable):
 *   POST /v1/sessions/sync        — session record + usage
 *   POST /v1/usage/record         — token usage increment
 *   GET  /v1/tier                 — authoritative tier from cloud
 *   POST /v1/heartbeat            — liveness ping (opt-in)
 */

import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Tier values must match src/tiers/index.ts:GzalTier */
export type CloudTier = 'free' | 'pro' | 'max' | 'godlike';

/** Payload for POST /v1/sessions/sync */
export interface SessionSyncPayload {
  sessionId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  tier: CloudTier;
  /** ISO 8601 timestamp */
  startedAt: string;
  /** ISO 8601 timestamp */
  endedAt?: string;
  /** Arbitrary k/v metadata (e.g. cwd hash, task summary) */
  meta?: Record<string, string | number | boolean>;
}

/** Payload for POST /v1/usage/record */
export interface UsageRecordPayload {
  sessionId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** ISO 8601 */
  recordedAt: string;
}

/** Response from GET /v1/tier */
export interface TierResponse {
  tier: CloudTier;
  /** ISO 8601 — when this entitlement was last confirmed by cloud */
  confirmedAt: string;
  /** Optional: model routing overrides from cloud tier policy */
  routingPolicy?: Record<string, string>;
}

/** Heartbeat payload for POST /v1/heartbeat */
export interface HeartbeatPayload {
  sessionId: string;
  /** ISO 8601 */
  ts: string;
  version: string;
}

/** Result of any cloud API call */
export interface CloudResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
  /** HTTP status if a response was received */
  status?: number;
}

// ---------------------------------------------------------------------------
// HostedClient
// ---------------------------------------------------------------------------

const PACKAGE_VERSION = '1.0.0'; // kept in sync with package.json manually

/**
 * Thin client for the gzal cloud backend.
 *
 * All network calls are fire-and-forget by design — callers should
 * `.catch(() => {})` or use the convenience `syncSession` / `recordUsage`
 * methods which swallow all errors internally.
 */
export class HostedClient {
  readonly cloudUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly enabled: boolean;

  constructor(opts?: {
    cloudUrl?: string;
    apiKey?: string;
    timeoutMs?: number;
    enabled?: boolean;
  }) {
    // Resolve from opts > env > defaults
    this.cloudUrl = (opts?.cloudUrl ?? process.env['GZAL_CLOUD_URL'] ?? '').replace(/\/$/, '');
    this.apiKey = opts?.apiKey ?? process.env['GZAL_CLOUD_KEY'] ?? '';
    this.timeoutMs = opts?.timeoutMs ?? parseInt(process.env['GZAL_CLOUD_TIMEOUT_MS'] ?? '5000', 10);

    // Feature flag: off by default, on when GZAL_CLOUD_ENABLED=1 AND cloudUrl is set
    const envEnabled =
      process.env['GZAL_CLOUD_ENABLED'] === '1' ||
      process.env['GZAL_CLOUD_ENABLED'] === 'true';
    this.enabled = (opts?.enabled ?? envEnabled) && this.cloudUrl.length > 0;
  }

  // ---------------------------------------------------------------------------
  // isEnabled — guard for all callers
  // ---------------------------------------------------------------------------

  /**
   * Returns true only when the feature flag is on AND cloudUrl is configured.
   * Use this as the outer guard before every cloud call.
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  // ---------------------------------------------------------------------------
  // syncSession — POST /v1/sessions/sync
  // ---------------------------------------------------------------------------

  /**
   * Sync a session record to the cloud.
   * Fire-and-forget: errors are caught and returned as CloudResult, never thrown.
   */
  async syncSession(payload: SessionSyncPayload): Promise<CloudResult<{ synced: boolean }>> {
    return this.post<{ synced: boolean }>('/v1/sessions/sync', payload);
  }

  // ---------------------------------------------------------------------------
  // recordUsage — POST /v1/usage/record
  // ---------------------------------------------------------------------------

  /**
   * Record incremental token usage.
   * Fire-and-forget safe.
   */
  async recordUsage(payload: UsageRecordPayload): Promise<CloudResult<{ recorded: boolean }>> {
    return this.post<{ recorded: boolean }>('/v1/usage/record', payload);
  }

  // ---------------------------------------------------------------------------
  // fetchTier — GET /v1/tier
  // ---------------------------------------------------------------------------

  /**
   * Fetch the authoritative tier from cloud.
   * Returns null on any error (falls back to local tier resolution).
   */
  async fetchTier(): Promise<CloudTier | null> {
    const result = await this.get<TierResponse>('/v1/tier');
    if (result.ok && result.data?.tier) {
      return result.data.tier;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // heartbeat — POST /v1/heartbeat (opt-in)
  // ---------------------------------------------------------------------------

  /**
   * Send a liveness ping.
   * No-op if not enabled.
   */
  async heartbeat(sessionId: string): Promise<CloudResult<{ alive: boolean }>> {
    const payload: HeartbeatPayload = {
      sessionId,
      ts: new Date().toISOString(),
      version: PACKAGE_VERSION,
    };
    return this.post<{ alive: boolean }>('/v1/heartbeat', payload);
  }

  // ---------------------------------------------------------------------------
  // Internal fetch helpers
  // ---------------------------------------------------------------------------

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': `gzal/${PACKAGE_VERSION}`,
      'X-Request-Id': randomUUID(),
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private async post<T>(path: string, body: unknown): Promise<CloudResult<T>> {
    if (!this.enabled) {
      return { ok: false, error: 'hosted cloud disabled' };
    }

    const url = `${this.cloudUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error: `HTTP ${response.status}: ${response.statusText}`,
        };
      }

      const data = await response.json() as T;
      return { ok: true, status: response.status, data };
    } catch (err) {
      clearTimeout(timer);
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: message };
    }
  }

  private async get<T>(path: string): Promise<CloudResult<T>> {
    if (!this.enabled) {
      return { ok: false, error: 'hosted cloud disabled' };
    }

    const url = `${this.cloudUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error: `HTTP ${response.status}: ${response.statusText}`,
        };
      }

      const data = await response.json() as T;
      return { ok: true, status: response.status, data };
    } catch (err) {
      clearTimeout(timer);
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: message };
    }
  }
}

// ---------------------------------------------------------------------------
// Module-level singleton
// ---------------------------------------------------------------------------

let _client: HostedClient | null = null;

/**
 * Get or create the process-level HostedClient singleton.
 * On first call, reads env vars. Subsequent calls return the cached instance.
 *
 * @example
 * const cloud = getHostedClient();
 * if (cloud.isEnabled()) {
 *   cloud.syncSession(payload).catch(() => {});
 * }
 */
export function getHostedClient(): HostedClient {
  if (!_client) {
    _client = new HostedClient();
  }
  return _client;
}

/**
 * Reset the singleton (test isolation).
 */
export function resetHostedClient(): void {
  _client = null;
}

/**
 * Create a fresh HostedClient with explicit options.
 * Does NOT affect the module singleton.
 */
export function createHostedClient(opts?: {
  cloudUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  enabled?: boolean;
}): HostedClient {
  return new HostedClient(opts);
}

/**
 * Tests for src/hosted/index.ts — gzal cloud stub.
 *
 * All tests run against a real in-process HTTP server (node:http) so no mocks.
 * Tests cover:
 *   - isEnabled() flag logic (env + constructor)
 *   - syncSession()  → POST /v1/sessions/sync
 *   - recordUsage()  → POST /v1/usage/record
 *   - fetchTier()    → GET /v1/tier
 *   - heartbeat()    → POST /v1/heartbeat
 *   - timeout (AbortSignal path)
 *   - non-2xx HTTP response handling
 *   - disabled-when-no-url behavior
 *   - singleton reset / re-creation
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  HostedClient,
  createHostedClient,
  getHostedClient,
  resetHostedClient,
  type SessionSyncPayload,
  type UsageRecordPayload,
  type TierResponse,
  type CloudTier,
} from './index.js';

// ---------------------------------------------------------------------------
// Minimal in-process test server — no external deps
// ---------------------------------------------------------------------------

interface CapturedRequest {
  method: string;
  path: string;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

interface TestServer {
  url: string;
  lastRequest: () => CapturedRequest | null;
  setResponse: (status: number, body: unknown) => void;
  setDelay: (ms: number) => void;
  close: () => Promise<void>;
}

function startTestServer(): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    let capturedReq: CapturedRequest | null = null;
    let responseStatus = 200;
    let responseBody: unknown = { ok: true };
    let delayMs = 0;

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let rawBody = '';
      req.on('data', (chunk: Buffer) => {
        rawBody += chunk.toString();
      });
      req.on('end', () => {
        capturedReq = {
          method: req.method ?? '',
          path: req.url ?? '',
          body: rawBody,
          headers: req.headers as Record<string, string | string[] | undefined>,
        };

        const send = () => {
          res.writeHead(responseStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(responseBody));
        };

        if (delayMs > 0) {
          setTimeout(send, delayMs);
        } else {
          send();
        }
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Could not bind test server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        lastRequest: () => capturedReq,
        setResponse: (status, body) => {
          responseStatus = status;
          responseBody = body;
        },
        setDelay: (ms) => {
          delayMs = ms;
        },
        close: () =>
          new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res())),
          ),
      });
    });

    server.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('HostedClient', () => {
  let srv: TestServer;

  before(async () => {
    srv = await startTestServer();
  });

  after(async () => {
    await srv.close();
  });

  beforeEach(() => {
    // Reset each test to a clean state
    srv.setResponse(200, { ok: true });
    srv.setDelay(0);
    resetHostedClient();
    // Clear relevant env vars
    delete process.env['GZAL_CLOUD_URL'];
    delete process.env['GZAL_CLOUD_KEY'];
    delete process.env['GZAL_CLOUD_ENABLED'];
    delete process.env['GZAL_CLOUD_TIMEOUT_MS'];
  });

  // -------------------------------------------------------------------------
  // isEnabled
  // -------------------------------------------------------------------------

  describe('isEnabled()', () => {
    it('returns false when no cloudUrl provided', () => {
      const client = createHostedClient({ enabled: true });
      assert.equal(client.isEnabled(), false);
    });

    it('returns false when cloudUrl set but enabled not set', () => {
      const client = createHostedClient({ cloudUrl: srv.url });
      assert.equal(client.isEnabled(), false);
    });

    it('returns true when cloudUrl + enabled: true', () => {
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });
      assert.equal(client.isEnabled(), true);
    });

    it('returns true when GZAL_CLOUD_URL + GZAL_CLOUD_ENABLED=1', () => {
      process.env['GZAL_CLOUD_URL'] = srv.url;
      process.env['GZAL_CLOUD_ENABLED'] = '1';
      const client = new HostedClient();
      assert.equal(client.isEnabled(), true);
    });

    it('returns true when GZAL_CLOUD_ENABLED=true', () => {
      process.env['GZAL_CLOUD_URL'] = srv.url;
      process.env['GZAL_CLOUD_ENABLED'] = 'true';
      const client = new HostedClient();
      assert.equal(client.isEnabled(), true);
    });

    it('returns false when GZAL_CLOUD_ENABLED=false', () => {
      process.env['GZAL_CLOUD_URL'] = srv.url;
      process.env['GZAL_CLOUD_ENABLED'] = 'false';
      const client = new HostedClient();
      assert.equal(client.isEnabled(), false);
    });
  });

  // -------------------------------------------------------------------------
  // syncSession
  // -------------------------------------------------------------------------

  describe('syncSession()', () => {
    it('returns ok:false when disabled', async () => {
      const client = createHostedClient({ cloudUrl: srv.url, enabled: false });
      const result = await client.syncSession({
        sessionId: 'test-session-1',
        model: 'claude-sonnet-4-6',
        inputTokens: 100,
        outputTokens: 50,
        tier: 'free',
        startedAt: new Date().toISOString(),
      });
      assert.equal(result.ok, false);
      assert.equal(result.error, 'hosted cloud disabled');
    });

    it('POSTs to /v1/sessions/sync and returns ok:true', async () => {
      srv.setResponse(200, { synced: true });
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });

      const payload: SessionSyncPayload = {
        sessionId: 'sess-abc123',
        model: 'claude-opus-4-8',
        inputTokens: 1200,
        outputTokens: 300,
        tier: 'godlike',
        startedAt: '2026-06-24T10:00:00.000Z',
        endedAt: '2026-06-24T10:05:00.000Z',
        meta: { cwdHash: 'abc', taskLength: 42 },
      };

      const result = await client.syncSession(payload);

      assert.equal(result.ok, true);
      assert.deepEqual(result.data, { synced: true });

      const req = srv.lastRequest();
      assert.ok(req, 'server received request');
      assert.equal(req.method, 'POST');
      assert.equal(req.path, '/v1/sessions/sync');

      const parsed = JSON.parse(req.body) as SessionSyncPayload;
      assert.equal(parsed.sessionId, 'sess-abc123');
      assert.equal(parsed.model, 'claude-opus-4-8');
      assert.equal(parsed.inputTokens, 1200);
      assert.equal(parsed.tier, 'godlike');
    });

    it('sends Authorization header when apiKey is set', async () => {
      srv.setResponse(200, { synced: true });
      const client = createHostedClient({
        cloudUrl: srv.url,
        enabled: true,
        apiKey: 'sk-test-key-xyz',
      });

      await client.syncSession({
        sessionId: 'sess-auth-check',
        model: 'claude-haiku-4-5',
        inputTokens: 10,
        outputTokens: 5,
        tier: 'pro',
        startedAt: new Date().toISOString(),
      });

      const req = srv.lastRequest();
      assert.ok(req);
      assert.equal(req.headers['authorization'], 'Bearer sk-test-key-xyz');
    });

    it('returns ok:false on HTTP 500', async () => {
      srv.setResponse(500, { error: 'internal server error' });
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });

      const result = await client.syncSession({
        sessionId: 'sess-fail',
        model: 'claude-sonnet-4-6',
        inputTokens: 10,
        outputTokens: 5,
        tier: 'free',
        startedAt: new Date().toISOString(),
      });

      assert.equal(result.ok, false);
      assert.equal(result.status, 500);
      assert.ok(result.error?.includes('500'));
    });

    it('returns ok:false on HTTP 401', async () => {
      srv.setResponse(401, { error: 'unauthorized' });
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });

      const result = await client.syncSession({
        sessionId: 'sess-unauth',
        model: 'claude-sonnet-4-6',
        inputTokens: 10,
        outputTokens: 5,
        tier: 'free',
        startedAt: new Date().toISOString(),
      });

      assert.equal(result.ok, false);
      assert.equal(result.status, 401);
    });
  });

  // -------------------------------------------------------------------------
  // recordUsage
  // -------------------------------------------------------------------------

  describe('recordUsage()', () => {
    it('POSTs to /v1/usage/record', async () => {
      srv.setResponse(200, { recorded: true });
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });

      const payload: UsageRecordPayload = {
        sessionId: 'sess-usage-1',
        model: 'claude-sonnet-4-6',
        inputTokens: 450,
        outputTokens: 120,
        recordedAt: '2026-06-24T12:00:00.000Z',
      };

      const result = await client.recordUsage(payload);

      assert.equal(result.ok, true);
      assert.deepEqual(result.data, { recorded: true });

      const req = srv.lastRequest();
      assert.ok(req);
      assert.equal(req.path, '/v1/usage/record');
      const parsed = JSON.parse(req.body) as UsageRecordPayload;
      assert.equal(parsed.inputTokens, 450);
    });

    it('returns ok:false when disabled', async () => {
      const client = createHostedClient({ enabled: false });
      const result = await client.recordUsage({
        sessionId: 'x',
        model: 'claude-sonnet-4-6',
        inputTokens: 1,
        outputTokens: 1,
        recordedAt: new Date().toISOString(),
      });
      assert.equal(result.ok, false);
    });
  });

  // -------------------------------------------------------------------------
  // fetchTier
  // -------------------------------------------------------------------------

  describe('fetchTier()', () => {
    it('returns the tier from cloud on success', async () => {
      const tierResponse: TierResponse = {
        tier: 'pro',
        confirmedAt: '2026-06-24T00:00:00.000Z',
      };
      srv.setResponse(200, tierResponse);
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });

      const tier = await client.fetchTier();

      assert.equal(tier, 'pro');

      const req = srv.lastRequest();
      assert.ok(req);
      assert.equal(req.method, 'GET');
      assert.equal(req.path, '/v1/tier');
    });

    it('returns null when disabled', async () => {
      const client = createHostedClient({ enabled: false });
      const tier = await client.fetchTier();
      assert.equal(tier, null);
    });

    it('returns null on HTTP error', async () => {
      srv.setResponse(503, { error: 'service unavailable' });
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });
      const tier = await client.fetchTier();
      assert.equal(tier, null);
    });

    it('returns all valid tiers correctly', async () => {
      const tiers: CloudTier[] = ['free', 'pro', 'max', 'godlike'];

      for (const expectedTier of tiers) {
        srv.setResponse(200, { tier: expectedTier, confirmedAt: new Date().toISOString() });
        const client = createHostedClient({ cloudUrl: srv.url, enabled: true });
        const tier = await client.fetchTier();
        assert.equal(tier, expectedTier);
      }
    });
  });

  // -------------------------------------------------------------------------
  // heartbeat
  // -------------------------------------------------------------------------

  describe('heartbeat()', () => {
    it('POSTs to /v1/heartbeat with sessionId + ts + version', async () => {
      srv.setResponse(200, { alive: true });
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });

      const result = await client.heartbeat('sess-ping-123');

      assert.equal(result.ok, true);
      assert.deepEqual(result.data, { alive: true });

      const req = srv.lastRequest();
      assert.ok(req);
      assert.equal(req.path, '/v1/heartbeat');

      const parsed = JSON.parse(req.body) as { sessionId: string; ts: string; version: string };
      assert.equal(parsed.sessionId, 'sess-ping-123');
      assert.ok(parsed.ts, 'ts should be set');
      assert.ok(parsed.version, 'version should be set');
    });

    it('returns ok:false when disabled', async () => {
      const client = createHostedClient({ enabled: false });
      const result = await client.heartbeat('sess-x');
      assert.equal(result.ok, false);
    });
  });

  // -------------------------------------------------------------------------
  // Timeout
  // -------------------------------------------------------------------------

  describe('timeout handling', () => {
    it('returns ok:false on timeout (AbortError)', async () => {
      // Server delays longer than client timeout
      srv.setDelay(300);
      const client = createHostedClient({
        cloudUrl: srv.url,
        enabled: true,
        timeoutMs: 50, // 50ms — shorter than 300ms delay
      });

      const result = await client.syncSession({
        sessionId: 'sess-timeout',
        model: 'claude-sonnet-4-6',
        inputTokens: 1,
        outputTokens: 1,
        tier: 'free',
        startedAt: new Date().toISOString(),
      });

      assert.equal(result.ok, false);
      assert.ok(result.error, 'error message should be set');
    });
  });

  // -------------------------------------------------------------------------
  // GZAL_CLOUD_TIMEOUT_MS env var
  // -------------------------------------------------------------------------

  describe('GZAL_CLOUD_TIMEOUT_MS env', () => {
    it('reads timeout from env', async () => {
      process.env['GZAL_CLOUD_URL'] = srv.url;
      process.env['GZAL_CLOUD_ENABLED'] = '1';
      process.env['GZAL_CLOUD_TIMEOUT_MS'] = '9999';

      const client = new HostedClient();
      // Access internal field via cast to verify it was set
      assert.equal((client as unknown as { timeoutMs: number }).timeoutMs, 9999);
    });
  });

  // -------------------------------------------------------------------------
  // Singleton
  // -------------------------------------------------------------------------

  describe('singleton (getHostedClient / resetHostedClient)', () => {
    it('returns same instance on repeated calls', () => {
      process.env['GZAL_CLOUD_URL'] = srv.url;
      process.env['GZAL_CLOUD_ENABLED'] = '1';

      const a = getHostedClient();
      const b = getHostedClient();
      assert.strictEqual(a, b);
    });

    it('returns new instance after reset', () => {
      process.env['GZAL_CLOUD_URL'] = srv.url;
      process.env['GZAL_CLOUD_ENABLED'] = '1';

      const a = getHostedClient();
      resetHostedClient();
      const b = getHostedClient();
      assert.notStrictEqual(a, b);
    });

    it('singleton respects env at creation time', () => {
      // Disabled — no URL
      const disabled = getHostedClient();
      assert.equal(disabled.isEnabled(), false);

      // After reset with URL
      resetHostedClient();
      process.env['GZAL_CLOUD_URL'] = srv.url;
      process.env['GZAL_CLOUD_ENABLED'] = '1';
      const enabled = getHostedClient();
      assert.equal(enabled.isEnabled(), true);
    });
  });

  // -------------------------------------------------------------------------
  // Request-Id header
  // -------------------------------------------------------------------------

  describe('X-Request-Id header', () => {
    it('sends a unique X-Request-Id on each request', async () => {
      srv.setResponse(200, { synced: true });
      const client = createHostedClient({ cloudUrl: srv.url, enabled: true });

      const payload: SessionSyncPayload = {
        sessionId: 'sess-rid-1',
        model: 'claude-sonnet-4-6',
        inputTokens: 10,
        outputTokens: 5,
        tier: 'free',
        startedAt: new Date().toISOString(),
      };

      await client.syncSession(payload);
      const req1 = srv.lastRequest();

      await client.syncSession({ ...payload, sessionId: 'sess-rid-2' });
      const req2 = srv.lastRequest();

      assert.ok(req1);
      assert.ok(req2);
      const id1 = req1.headers['x-request-id'];
      const id2 = req2.headers['x-request-id'];
      assert.ok(id1, 'X-Request-Id should be set on request 1');
      assert.ok(id2, 'X-Request-Id should be set on request 2');
      assert.notEqual(id1, id2, 'Each request gets a unique X-Request-Id');
    });
  });

  // -------------------------------------------------------------------------
  // Trailing slash in cloudUrl
  // -------------------------------------------------------------------------

  describe('cloudUrl normalization', () => {
    it('strips trailing slash from cloudUrl', async () => {
      srv.setResponse(200, { synced: true });
      const client = createHostedClient({
        cloudUrl: `${srv.url}/`, // trailing slash
        enabled: true,
      });

      const result = await client.syncSession({
        sessionId: 'sess-slash',
        model: 'claude-sonnet-4-6',
        inputTokens: 1,
        outputTokens: 1,
        tier: 'free',
        startedAt: new Date().toISOString(),
      });

      // Path must be /v1/sessions/sync, not //v1/sessions/sync
      assert.equal(result.ok, true);
      const req = srv.lastRequest();
      assert.ok(req);
      assert.equal(req.path, '/v1/sessions/sync');
    });
  });
});

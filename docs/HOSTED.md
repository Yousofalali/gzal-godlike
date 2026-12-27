# HOSTED — gzal Cloud Sync (Stub)

**Status: FEATURE-FLAGGED OFF. Local-first. No cloud required.**

`src/hosted/index.ts` is the thin client stub for the future gzal cloud backend. It is wired but dormant. When V is ready to host gzal, flip the flag.

---

## What this does (when enabled)

Syncs three things to `GZAL_CLOUD_URL`:

| Endpoint | Payload | When |
|---|---|---|
| `POST /v1/sessions/sync` | session record + usage | after each session ends |
| `POST /v1/usage/record` | incremental token counts | per-iteration, optional |
| `GET /v1/tier` | authoritative tier from cloud | on startup |
| `POST /v1/heartbeat` | liveness ping | opt-in per session |

---

## How to enable

Set three env vars:

```bash
GZAL_CLOUD_URL=https://cloud.gzal.dev   # base URL (no trailing slash)
GZAL_CLOUD_KEY=sk-gzal-...               # bearer token
GZAL_CLOUD_ENABLED=1                     # flip the flag
```

All three required. Without `GZAL_CLOUD_ENABLED=1` the client is a no-op regardless of URL/key.

Optional:

```bash
GZAL_CLOUD_TIMEOUT_MS=5000   # per-request timeout (default 5000ms)
```

---

## Local-first guarantee

The cloud client NEVER blocks the main execution path. Every call is fire-and-forget:

```typescript
const cloud = getHostedClient();
if (cloud.isEnabled()) {
  // never awaited in the hot path
  cloud.syncSession(payload).catch(() => {});
}
```

A timeout, 5xx, network error, or missing URL — none of these affect gzal's local operation.

---

## Wiring (future)

Add to `src/orchestrator.ts` at session end:

```typescript
import { getHostedClient } from './hosted/index.js';

const cloud = getHostedClient();
if (cloud.isEnabled()) {
  cloud.syncSession({
    sessionId,
    model: config.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    tier: resolveTier(config.taskTier) as CloudTier,
    startedAt: sessionStartIso,
    endedAt: new Date().toISOString(),
  }).catch(() => {});
}
```

Add to `src/session.ts` after each `save()`:

```typescript
const cloud = getHostedClient();
if (cloud.isEnabled()) {
  cloud.recordUsage({
    sessionId,
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    recordedAt: new Date().toISOString(),
  }).catch(() => {});
}
```

---

## API surface

```typescript
// Factory (does not affect singleton)
createHostedClient(opts?) → HostedClient

// Singleton (reads env vars on first call)
getHostedClient() → HostedClient
resetHostedClient() → void   // test isolation only

// HostedClient instance methods
client.isEnabled() → boolean
client.syncSession(payload) → Promise<CloudResult<{ synced: boolean }>>
client.recordUsage(payload) → Promise<CloudResult<{ recorded: boolean }>>
client.fetchTier() → Promise<CloudTier | null>
client.heartbeat(sessionId) → Promise<CloudResult<{ alive: boolean }>>
```

---

## Protocol (v1 — future backend contract)

The backend must implement:

```
POST /v1/sessions/sync
  Body: SessionSyncPayload
  Response: { synced: boolean }

POST /v1/usage/record
  Body: UsageRecordPayload
  Response: { recorded: boolean }

GET /v1/tier
  Auth: Bearer <GZAL_CLOUD_KEY>
  Response: { tier: "free"|"pro"|"max"|"godlike", confirmedAt: ISO8601 }

POST /v1/heartbeat
  Body: { sessionId, ts, version }
  Response: { alive: boolean }
```

All requests carry:
- `Authorization: Bearer <GZAL_CLOUD_KEY>` (when key is set)
- `User-Agent: gzal/<version>`
- `X-Request-Id: <uuid>` (unique per call, for server-side dedup)

---

## Test coverage

`src/hosted/index.test.ts` — 20 assertions, real in-process HTTP server, zero mocks:

- `isEnabled()` flag matrix (6 cases)
- `syncSession()` success, disabled, 500, 401, auth header
- `recordUsage()` success, disabled
- `fetchTier()` all 4 tier values, null-on-error, null-when-disabled
- `heartbeat()` success, disabled
- Timeout via AbortSignal (50ms client vs 300ms server delay)
- `GZAL_CLOUD_TIMEOUT_MS` env var read
- Singleton `getHostedClient` / `resetHostedClient` identity
- `X-Request-Id` uniqueness per request
- Trailing-slash normalization in `cloudUrl`

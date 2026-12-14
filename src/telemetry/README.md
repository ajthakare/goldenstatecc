# Telemetry

Club-internal usage analytics and (later) the audit trail. Nothing leaves club
storage; there is no third-party analytics service.

## Two streams

| | Analytics | Audit (later PR) |
| :-- | :-- | :-- |
| Answers | What people look at and use | Who changed what, did it work |
| Written by | Browser / app → `telemetry-ingest` | Netlify functions directly |
| Complete? | Best effort, batched, can be sampled | Always, never sampled |
| Store | `analytics` | `audit-trail` |

Until the audit stream lands, `addAuditLog` (`src/utils/auditLog.ts`) and
`/admin/audit-logs` work as before. The plan is to run both side by side
before retiring the old one.

## Layout

```
catalog.ts            the tracking plan: event names, allowed properties, tracked controls
envelope.ts           stored event + client batch types
client/tracker.ts     browser: page views, time on page, data-track clicks, sendBeacon
server/client-info.ts web / pwa-player / pwa-admin / ios / android, device, OS, bots
server/ingest.ts      validates a batch against the catalog, sets actor from the session
server/sink.ts        storage adapter (Blobs, one NDJSON blob per batch)
server/config.ts      env switches, club day
```

## Pipeline

1. Both layouts call `startTelemetry()`. The layout puts the route pattern
   (`/players/[id]`) and params on `<html data-route data-route-params>`.
2. Events queue in the page and go out in one `sendBeacon` when the page is
   hidden or closed (about one request per page visit).
3. `telemetry-ingest` drops bots, unknown events and unknown properties,
   corrects the device clock, keeps ids only for `ROUTE_TARGETS`, and takes
   who it is from the session cookie / Bearer token.
4. Each batch is a new blob `raw/<Pacific day>/<time>-<random>.ndjson` in the
   `analytics` store: append-only, never rewritten. Raw events are the source
   of truth; the nightly rollup and the dashboards (later PRs) are rebuilt from
   them, so a new metric can be computed over old data.

## Tracking something new

- A click: add the control to `TRACKED_CONTROLS`, then `data-track="<control>"`
  on the element. `tests/unit/telemetry.test.ts` fails if they disagree.
- A page whose URL names something: add it to `ROUTE_TARGETS`.
- Anything else: add an event to `CLIENT_EVENTS`. Name it
  `<domain>.<object>.<past-tense verb>`.

Never record typed text, phone numbers, emails or passwords.

## Privacy

- Members: events carry the player ID (from the session), never email or IP.
- Visitors: a random id that changes every day, so they're counted but can't
  be followed from day to day.
- Automated browsers (`navigator.webdriver`, including the e2e tests) send nothing.

## Switches (env vars, no deploy needed)

- `TELEMETRY_ENABLED=false`: stop recording
- `TELEMETRY_SAMPLE=0.5`: keep that share of analytics batches
- `TELEMETRY_DEV=true`: record under `netlify dev`. Off by default because a
  plain `netlify dev` writes to production Blobs; the sandbox script sets it.

## If the endpoint is abused

`telemetry-ingest` is public. Guards: browsers must come from a page on this
site (Origin/Referer), the app must send a well-formed `X-GSCC-Client`, bots are
dropped, bodies are capped at 16 KB / 50 events. There is no per-client rate
limit. If the `analytics` store suddenly grows (Netlify → Blobs) or function
calls jump:

1. Set `TELEMETRY_SAMPLE=0` (stops storing analytics, keeps the endpoint
   answering) or `TELEMETRY_ENABLED=false` in Netlify env vars. No deploy needed.
2. Delete the flooded `raw/<day>/` blobs; nothing else is derived from them
   until the nightly rollup runs.

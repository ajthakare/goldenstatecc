# Telemetry

Club-internal usage analytics and (later) the audit trail. Nothing leaves club
storage; there is no third-party analytics service.

## Two streams

| | Analytics | Audit |
| :-- | :-- | :-- |
| Answers | What people look at and use | Who changed what, did it work |
| Written by | Browser / app → `telemetry-ingest` | Netlify functions directly |
| Complete? | Best effort, batched, can be sampled | Always, never sampled |
| Store | `analytics` | `audit-trail` |

### Audit stream

- `addAuditLog` (`src/utils/auditLog.ts`) records an event in `audit-trail`.
  The old monthly list (`audit-logs`, `/admin/audit-logs`) ran side by side from
  15 Dec 2026 and was then retired: its history (Feb–Dec 2026) was copied in by
  `local-debug/scripts/backfill-audit-trail.ts` (marked `props.backfill`), the
  page redirects to `/admin/activity`, and the store is kept read-only.
- The event name comes from `LEGACY_AUDIT_ACTIONS` in `catalog.ts`; a test fails
  if a call site uses an action that isn't mapped.
- Kept from the old arguments: a summary with emails removed, the target label,
  club ids (`KEPT_ID_KEYS`), numbers, true/false, changed field names. Other
  text in `details` is dropped (it can hold emails).
- Every function is exported through `withTelemetry('<name>', handle)`, which
  gives `audit()` the request: actor from the session, page from the Referer
  (ids as `[id]`), device from the User-Agent, web vs installed web app from the
  `gscc_client` cookie the tracker sets. It also records `api.request.failed`
  for crashes and 5xx, and for refused/invalid changes (4xx on non-GET).
- Sign-in records `auth.login.succeeded` / `auth.login.failed` (the account as
  target, never the actor, no email); the logout pages record `auth.logout.completed`.
- `/admin/activity` (super admins) reads the audit stream through `activity-list`.
- `backup-weekly` keeps `audit-trail`'s rollup files (`daily/`, `monthly/`),
  not `raw/` (one blob per event would grow the backup's reads without limit).

### Nightly rollup

`schedule-telemetry-rollup` (09:30 UTC) runs `src/telemetry/server/rollup.ts`
for both stores:

    raw/<day>/*.ndjson        written by the sink, never changed
    daily/<day>.ndjson        every event of the day, oldest first, duplicate ids dropped
    daily/<day>.summary.json  totals: per event, channel, OS, outcome, player (+ last seen),
                              page views per route / channel / player, time on page,
                              clicks per control, problems per function, members, visitors
    monthly/<YYYY-MM>.json    the month's daily totals added up

It does yesterday every night, plus any of the last 7 days that have raw
events but no totals (a missed run). A day is rebuilt from `raw/` plus its
existing daily file (old raw blobs get deleted, see Retention), so running it
again just overwrites it: call `rollupDay(store, stream, day)` from a local
script. Readers use `readDay()`: the daily file if it exists, else the raw
blobs (today).

### Retention

The same job then runs `pruneAnalytics()` on the `analytics` store only:

- raw blobs (one per page visit) are deleted once the day is 35 days old **and**
  has its daily file;
- the daily file (every visit) is deleted after 400 days (about 13 months);
- daily and monthly totals are kept. At most 1,000 deletes a night.

The `audit-trail` store is the club's record of changes and is kept in full.

### Insights

`/admin/insights` (super admins) reads `insights-get` (`?days=7..92`): the
analytics daily totals (today and not-yet-rolled-up days from raw), the audit
events of the period, and the monthly totals for the first day with data.
Added up by `src/telemetry/server/insights.ts`: how many members are active,
views per page / device, average time on page, tracked buttons (unused ones
too), votes and practice replies as a share of members, what failed.

Club totals only: Insights shows nothing per member (no names, no one's last
seen, views or changes; removed 18 Dec 2026 for players' privacy). Player
profile views are a total only. Who changed what is on Activity.

## Layout

```
catalog.ts            the tracking plan: event names, allowed properties, tracked controls
envelope.ts           stored event + client batch types
client/tracker.ts     browser: page views, time on page, data-track clicks, sendBeacon
server/client-info.ts web / pwa-player / pwa-admin / ios / android, device, OS, bots
server/ingest.ts      validates a batch against the catalog, sets actor from the session
server/sink.ts        storage adapter (Blobs, one NDJSON blob per batch / audit event)
server/audit.ts       audit(), legacy addAuditLog mapping, email redaction, logout
server/withTelemetry.ts  handler wrapper: request context + failure events
server/context.ts     the current request (AsyncLocalStorage)
server/rollup.ts      nightly rollup (daily files, totals) and readDay()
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

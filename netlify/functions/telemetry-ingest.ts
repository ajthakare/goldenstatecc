/**
 * Receives usage events (page views, tracked clicks) from the website and the
 * apps and files them in the `analytics` store. Public: visitors are counted
 * too, under a daily-changing anonymous id. A signed-in session only names who
 * it was; it grants nothing, so the token alone is enough here.
 *
 * Always answers 204 for a well-formed request, even when events are dropped,
 * so the page never retries or shows an error. See src/telemetry/README.md.
 *
 * Abuse guards (it's public): browsers must send an Origin/Referer on this
 * site, the native app must send a well-formed X-GSCC-Client, bots are
 * dropped, and the body is capped at 16 KB / 50 events. There's no per-client
 * rate limit (that would cost a Blobs read per request); if the store is ever
 * flooded, set TELEMETRY_SAMPLE=0 or TELEMETRY_ENABLED=false (README runbook).
 */
import type { Context } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { buildEvents, parseBatch } from '../../src/telemetry/server/ingest';
import { clientInfo, header, isBot, isSameSite, parseClientHeader } from '../../src/telemetry/server/client-info';
import { keepBatch, telemetryEnabled } from '../../src/telemetry/server/config';
import { blobsSink, type TelemetrySink } from '../../src/telemetry/server/sink';

const noContent = () => new Response(null, { status: 204 });

export async function ingest(req: Request, sink: TelemetrySink = blobsSink, now = new Date()): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  if (!telemetryEnabled()) return noContent();

  const fromApp = parseClientHeader(header(req.headers, 'x-gscc-client')) !== null;
  if (!fromApp) {
    if (isBot(header(req.headers, 'user-agent'))) return noContent();
    // Browsers send Origin on POST (and sendBeacon); scripts elsewhere usually don't bother
    const source = header(req.headers, 'origin') || header(req.headers, 'referer');
    if (!isSameSite(source, req.url)) return noContent();
  }

  const batch = parseBatch(await req.text());
  if (!batch) return new Response(null, { status: 400 });
  if (!keepBatch('analytics')) return noContent();

  const session = sessionFromHeaders(req.headers);
  const { events } = buildEvents(batch, {
    session: session ? { userId: session.userId, role: session.role } : null,
    client: clientInfo(req.headers, batch.channel),
    now,
  });

  try {
    await sink.write('analytics', events);
  } catch (error) {
    // Losing a page view must never break the page
    console.error('telemetry-ingest: could not store events', error);
  }
  return noContent();
}

export default async (req: Request, _context: Context) => ingest(req);

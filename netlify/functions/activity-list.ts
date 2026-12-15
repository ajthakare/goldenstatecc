import type { Handler, HandlerEvent } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentSuperAdmin } from './_admin-auth';
import { loadPlayers } from './_profile-stats';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';
import { clubDay } from '../../src/telemetry/server/config';
import { readDay, type RollupStore } from '../../src/telemetry/server/rollup';
import type { TelemetryEvent } from '../../src/telemetry/envelope';

/**
 * The audit stream for /admin/activity: who did what, from where, and what failed.
 * GET ?from=YYYY-MM-DD&to=YYYY-MM-DD (club days, Pacific; default the last 7 days, at most 31)
 * Super admins only (club data, never shared outside the club).
 * Returns { events (newest first), players: { id: name }, from, to, truncated }.
 */
export const MAX_DAYS = 31;
export const MAX_EVENTS = 3000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const json = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

/** Club days from..to inclusive, or an error message */
export function dayRange(from: string, to: string): string[] | string {
  if (!DAY.test(from) || !DAY.test(to)) return 'from and to must be YYYY-MM-DD';
  if (from > to) return 'from must not be after to';
  const days: string[] = [];
  // Noon UTC never crosses a day boundary in Pacific time
  for (let t = Date.parse(`${from}T12:00:00Z`); ; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (day > to) break;
    days.push(day);
    if (days.length > MAX_DAYS) return `At most ${MAX_DAYS} days at a time`;
  }
  return days;
}

const handle: Handler = async (event: HandlerEvent) => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'Method not allowed' });

  const session = sessionFromHeaders(event.headers);
  if (!session) return json(401, { error: 'Unauthorized' });
  if (!(await isCurrentSuperAdmin(session))) return json(403, { error: 'Only super admins can view activity' });

  const today = clubDay(new Date());
  const to = event.queryStringParameters?.to || today;
  const from = event.queryStringParameters?.from || clubDay(new Date(Date.parse(`${to}T12:00:00Z`) - 6 * 86_400_000));
  const days = dayRange(from, to);
  if (typeof days === 'string') return json(400, { error: days });

  try {
    const store = getStore({
      name: 'audit-trail',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    }) as unknown as RollupStore;

    const perDay = await Promise.all(days.filter((d) => d <= today).map((d) => readDay(store, d)));
    const all: TelemetryEvent[] = perDay.flat().sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
    const events = all.slice(0, MAX_EVENTS);

    // Names for actors and player targets only (no contact details)
    const ids = new Set<string>();
    for (const e of events) {
      if (e.actor?.id) ids.add(e.actor.id);
      if (e.target?.type === 'player' && e.target.id) ids.add(e.target.id);
    }
    const players: Record<string, string> = {};
    if (ids.size) {
      for (const p of await loadPlayers()) {
        if (ids.has(p.id)) players[p.id] = `${p.firstName || ''} ${p.lastName || ''}`.trim() || p.id;
      }
    }

    return json(200, { events, players, from, to, truncated: all.length > events.length });
  } catch (error) {
    console.error('activity-list failed:', error);
    return json(500, { error: 'Failed to load activity' });
  }
};

export const handler = withTelemetry('activity-list', handle);

import type { Handler, HandlerEvent } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentSuperAdmin } from './_admin-auth';
import { isListedMember, loadPlayers } from './_profile-stats';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';
import { clubDay } from '../../src/telemetry/server/config';
import {
  readDay, readRawDay, summarize, summaryKey, type DailySummary, type MonthlySummary, type RollupStore,
} from '../../src/telemetry/server/rollup';
import { buildInsights } from '../../src/telemetry/server/insights';

/**
 * Usage for /admin/insights: page and screen visits, devices, features, members' last seen,
 * votes and replies, and what failed. GET ?days=7..92 (default 30, ending today, Pacific).
 * Super admins only (club data, never shared outside the club).
 */
export const MAX_DAYS = 92;
/** Days without daily totals are read from raw only this close to today (the rollup catches up 7 days) */
const RAW_FALLBACK_DAYS = 8;

const json = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

const parse = <T>(text: string | null): T | null => {
  if (!text) return null;
  try { return JSON.parse(text) as T; } catch { return null; }
};

/** The last `count` club days, oldest first, ending today */
export function lastDays(count: number, now = new Date()): string[] {
  const days: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const day = clubDay(new Date(now.getTime() - i * 86_400_000));
    if (!days.includes(day)) days.push(day);
  }
  return days;
}

/** Monthly totals of a store: last seen per player, and the first day with data */
async function history(store: RollupStore) {
  const { blobs } = await store.list({ prefix: 'monthly/' });
  const months = await Promise.all(blobs.map((b) => store.get(b.key, { type: 'text' }).then((t) => parse<MonthlySummary>(t))));
  const lastSeen: Record<string, string> = {};
  let since: string | null = null;
  for (const m of months) {
    if (!m) continue;
    for (const [id, ts] of Object.entries(m.lastSeen || {})) if (!lastSeen[id] || lastSeen[id] < ts) lastSeen[id] = ts;
    const first = m.days?.[0];
    if (first && (!since || first < since)) since = first;
  }
  return { lastSeen, since };
}

/** Read both stores and add them up (also used by local-debug checks) */
export async function loadInsights(asked: number, now = new Date()) {
  const opts = { siteID: process.env.SITE_ID || '', token: process.env.NETLIFY_AUTH_TOKEN || '' };
  const analytics = getStore({ name: 'analytics', ...opts }) as unknown as RollupStore;
  const audit = getStore({ name: 'audit-trail', ...opts }) as unknown as RollupStore;

  const days = lastDays(asked, now);
  const recent = new Set(lastDays(RAW_FALLBACK_DAYS, now));

  const [summaries, auditDays, analyticsHistory, auditHistory, players] = await Promise.all([
    Promise.all(days.map(async (day): Promise<DailySummary | null> => {
      const built = parse<DailySummary>(await analytics.get(summaryKey(day), { type: 'text' }));
      if (built) return built;
      if (!recent.has(day)) return null;
      const events = await readRawDay(analytics, day);
      return events.length ? summarize(day, 'analytics', events, now) : null;
    })),
    Promise.all(days.map((day) => readDay(audit, day))),
    history(analytics),
    history(audit),
    loadPlayers(),
  ]);

  const lastSeen = { ...auditHistory.lastSeen };
  for (const [id, ts] of Object.entries(analyticsHistory.lastSeen)) if (!lastSeen[id] || lastSeen[id] < ts) lastSeen[id] = ts;
  const present = summaries.filter((s): s is DailySummary => !!s);

  const insights = buildInsights({
    days,
    analytics: present,
    audit: auditDays.flat(),
    lastSeen,
    // Names only, no contact details
    members: players.filter(isListedMember).map((p) => ({ id: p.id, name: `${p.firstName || ''} ${p.lastName || ''}`.trim() || p.id })),
    analyticsSince: analyticsHistory.since ?? present[0]?.day ?? null,
    auditSince: auditHistory.since,
    now,
  });
  return insights;
}

const handle: Handler = async (event: HandlerEvent) => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'Method not allowed' });

  const session = sessionFromHeaders(event.headers);
  if (!session) return json(401, { error: 'Unauthorized' });
  if (!(await isCurrentSuperAdmin(session))) return json(403, { error: 'Only super admins can view insights' });

  const asked = Number(event.queryStringParameters?.days || 30);
  if (!Number.isInteger(asked) || asked < 1 || asked > MAX_DAYS) return json(400, { error: `days must be 1–${MAX_DAYS}` });

  try {
    return json(200, await loadInsights(asked));
  } catch (error) {
    console.error('insights-get failed:', error);
    return json(500, { error: 'Failed to load insights' });
  }
};

export const handler = withTelemetry('insights-get', handle);

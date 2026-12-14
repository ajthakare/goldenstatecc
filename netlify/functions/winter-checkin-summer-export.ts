import { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import Papa from 'papaparse';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentAdmin } from './_admin-auth';
import { SITE_CONFIG, isWinterCheckInAdminRestricted } from '../../src/config';
import {
  SUMMER_FEEDBACK_COLUMNS,
  type WinterCheckInResponse,
} from '../../src/types/winter';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

const wc = SITE_CONFIG.winterCheckIn;
const RESPONSES_KEY = `responses-${wc.seasonKey}`;

/**
 * Export Summer '26 feedback as CSV.
 * GET /.netlify/functions/winter-checkin-summer-export
 * Requires: admin / super_admin session
 */
const handle: Handler = async (
  event: HandlerEvent,
  _context: HandlerContext
) => {
  const session = sessionFromHeaders(event.headers);
  if (!session || !(await isCurrentAdmin(session)) || isWinterCheckInAdminRestricted(session.email)) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  try {
    const store = getStore({
      name: 'winter-checkin',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });
    const all =
      ((await store.get(RESPONSES_KEY, { type: 'json' })) as WinterCheckInResponse[]) || [];

    // Per-team captain / vice-captain feedback → one column pair per team.
    const teams: string[] = wc.summerFeedback?.teams ?? [];
    const slug = (t: string) => t.replace(/[^A-Za-z0-9]/g, '');
    const leadershipCols = teams.flatMap((t) => [
      { label: `${t} — captain`, slug: slug(t), role: 'captain' as const },
      { label: `${t} — vice-captain`, slug: slug(t), role: 'viceCaptain' as const },
    ]);

    const rows = all
      .filter((r) => r.summerPlayed === 'yes')
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map((r) => {
        const row: Record<string, string> = {};
        for (const { key, label } of SUMMER_FEEDBACK_COLUMNS) {
          const v = r[key];
          row[label] = Array.isArray(v)
            ? v.join('; ')
            : typeof v === 'boolean'
              ? v
                ? 'Yes'
                : 'No'
              : v == null
                ? ''
                : String(v);
        }
        const slf = r.summerLeadershipFeedback ?? {};
        for (const c of leadershipCols) {
          row[c.label] = slf[c.slug]?.[c.role] ?? '';
        }
        return row;
      });

    const csv = Papa.unparse(rows, {
      columns: [
        ...SUMMER_FEEDBACK_COLUMNS.map((c) => c.label),
        ...leadershipCols.map((c) => c.label),
      ],
    });
    const today = new Date().toISOString().split('T')[0];

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': `attachment; filename="summer-26-feedback-${today}.csv"`,
      },
      body: csv,
    };
  } catch (error) {
    console.error('winter-checkin-summer-export error:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'Failed to export' }) };
  }
};

export const handler = withTelemetry('winter-checkin-summer-export', handle);

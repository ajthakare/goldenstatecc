import { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentAdmin } from './_admin-auth';
import { battingCount } from '../../src/utils/practiceSlots';
import type { PracticeSession } from '../../src/types/player';
import { loadPractices, loadSeasonsInPlay } from './_seasons';
import { todayString } from './_profile-stats';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * List all practice sessions for admin
 * GET /.netlify/functions/practice-admin-list?seasonId=...&inPlay=1&team=...&dateFrom=...&dateTo=...
 * inPlay=1 adds upcoming practices from the other seasons in play (e.g. this
 * week's, made before the next season was activated).
 * Requires: Valid admin session
 * Returns: Array of practice sessions with stats
 */
const handle: Handler = async (
  event: HandlerEvent,
  context: HandlerContext
) => {
  try {
    // Validate admin session
    const session = sessionFromHeaders(event.headers);

    if (!session) {
      return {
        statusCode: 401,
        body: JSON.stringify({ error: 'Unauthorized' }),
      };
    }

    // Admin endpoint: a valid member session isn't enough
    if (!(await isCurrentAdmin(session))) {
      return {
        statusCode: 403,
        body: JSON.stringify({ error: 'Admin access required' }),
      };
    }

    // Only GET method allowed
    if (event.httpMethod !== 'GET') {
      return {
        statusCode: 405,
        body: JSON.stringify({ error: 'Method not allowed' }),
      };
    }

    // Parse query parameters
    const params = event.queryStringParameters || {};
    const { seasonId, inPlay, team, dateFrom, dateTo } = params;

    // Get practices from Blobs
    const practicesStore = getStore({
      name: 'practice-sessions',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });

    let practiceIds: string[] = [];

    // If seasonId provided, get from season index
    if (seasonId) {
      const seasonIndex = await practicesStore.get(`practice-index-${seasonId}`, { type: 'json' }) as string[] | null;
      practiceIds = seasonIndex || [];
    } else {
      // Otherwise get all active practices
      const activeIndex = await practicesStore.get('practices-active', { type: 'json' }) as string[] | null;
      practiceIds = activeIndex || [];
    }

    // Fetch all practices in parallel (sequential awaits here previously
    // added seconds of latency as the season's practice index grew)
    const fetchedPractices = await Promise.all(
      practiceIds.map(id =>
        practicesStore.get(`practice-${id}`, { type: 'json' }) as Promise<PracticeSession | null>
      )
    );
    const practices: PracticeSession[] = fetchedPractices.filter((p): p is PracticeSession => p !== null);

    if (seasonId && inPlay) {
      const today = todayString();
      const { seasons } = await loadSeasonsInPlay(today);
      const others = await loadPractices(seasons.filter((s) => s.id !== seasonId));
      practices.push(...others.filter((p) => p.date >= today));
    }

    // Filter by team if provided
    let filteredPractices = practices;
    if (team && team !== 'all') {
      filteredPractices = filteredPractices.filter(p => p.team === team || p.team === 'all');
    }

    // Filter by date range if provided
    if (dateFrom) {
      filteredPractices = filteredPractices.filter(p => p.date >= dateFrom);
    }
    if (dateTo) {
      filteredPractices = filteredPractices.filter(p => p.date <= dateTo);
    }

    // Calculate stats for each practice
    const practicesWithStats = filteredPractices.map(practice => {
      const totalPlayers = practice.playerAvailability.length;
      const yesCount = practice.playerAvailability.filter(p => p.response === 'yes').length;
      const bowlingOnlyCount = practice.playerAvailability.filter(p => p.response === 'bowling-only').length;
      const notAvailableCount = practice.playerAvailability.filter(p => p.response === 'not-available').length;
      const noResponseCount = practice.playerAvailability.filter(p => p.response === null).length;
      const respondedCount = totalPlayers - noResponseCount;
      const responseRate = totalPlayers > 0 ? Math.round((respondedCount / totalPlayers) * 100) : 0;

      return {
        ...practice,
        stats: {
          totalPlayers,
          respondedCount,
          yesCount,
          bowlingOnlyCount,
          notAvailableCount,
          noResponseCount,
          responseRate,
          battingCount: battingCount(practice),
        },
      };
    });

    // Sort by date (newest first)
    practicesWithStats.sort((a, b) => b.date.localeCompare(a.date) || (a.slotNumber || 0) - (b.slotNumber || 0));

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        success: true,
        data: practicesWithStats,
      }),
    };
  } catch (error) {
    console.error('Error listing practices:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to list practice sessions',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('practice-admin-list', handle);

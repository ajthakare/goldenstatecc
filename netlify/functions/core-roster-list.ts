import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentAdmin } from './_admin-auth';
import { readJSON } from './_profile-stats';
import type { CoreRosterAssignment } from '../../src/types/player';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * List core roster assignments (filtered by season/team)
 * GET /api/core-roster-list?seasonId=xxx&teamName=Bengal Tigers
 * Requires: Valid admin session
 * Returns: Array of core roster assignments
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

    // Get query parameters
    const params = event.queryStringParameters || {};
    const seasonId = params.seasonId;
    const teamName = params.teamName;

    let assignments: CoreRosterAssignment[] = [];

    // Strong reads so recent edits from /admin/roster reflect immediately
    // If both seasonId and teamName are provided, use specific key
    if (seasonId && teamName) {
      const key = `core-roster-${seasonId}-${teamName}`;
      const data = await readJSON<CoreRosterAssignment[]>('core-roster', key, { strong: true });
      assignments = data || [];
    }
    // If only seasonId is provided, get all assignments for that season
    else if (seasonId) {
      const key = `core-roster-${seasonId}`;
      const data = await readJSON<CoreRosterAssignment[]>('core-roster', key, { strong: true });
      assignments = data || [];
    }
    // If no filters, try to get active season's roster
    else {
      const activeSeason = await readJSON<{ id?: string }>('seasons', 'active-season');

      if (activeSeason && activeSeason.id) {
        const key = `core-roster-${activeSeason.id}`;
        const data = await readJSON<CoreRosterAssignment[]>('core-roster', key, { strong: true });
        assignments = data || [];
      }
    }

    // Sort by player name
    assignments.sort((a, b) => a.playerName.localeCompare(b.playerName));

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
      body: JSON.stringify(assignments),
    };
  } catch (error) {
    console.error('Error listing core roster:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to list core roster',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('core-roster-list', handle);

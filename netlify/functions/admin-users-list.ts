import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { currentRole } from './_admin-auth';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * List all admin users (without password hashes)
 * GET /api/admin-users-list
 * Requires: Valid admin session
 * Returns: Array of admin users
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

    // Get user role (with fallback for old sessions without role)
    const userRole = await currentRole(session);

    // Only super admin can list all users
    if (userRole !== 'super_admin') {
      return {
        statusCode: 403,
        body: JSON.stringify({
          error: 'Forbidden: Only super admins can view all admin users'
        }),
      };
    }

    // Get all players with strong consistency so recent role/club-role edits appear immediately
    const playersStore = getStore({
      name: 'players',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });
    let playersData: unknown;
    try {
      playersData = await playersStore.get('players-all', { type: 'json', consistency: 'strong' });
    } catch (err) {
      if (!(err instanceof Error && err.name === 'BlobsConsistencyError')) throw err;
      playersData = await playersStore.get('players-all', { type: 'json' });
    }
    const players = (playersData as any[]) || [];

    // Filter players who have admin or super_admin role
    const adminPlayers = players.filter(
      (p: any) => p.role_auth === 'admin' || p.role_auth === 'super_admin'
    );

    if (!adminPlayers || adminPlayers.length === 0) {
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify([]),
      };
    }

    // Return users without password hashes
    const safeUsers = adminPlayers.map((player: any) => {
      const clubRoles = Array.isArray(player.clubRoles) ? player.clubRoles : [];
      return {
        id: player.id,
        firstName: player.firstName || '',
        lastName: player.lastName || '',
        username: player.email,
        role: player.role_auth,
        clubRoles,
        isTreasurer: clubRoles.includes('treasurer'),
        createdAt: player.createdAt || player.dateJoined,
      };
    });

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(safeUsers),
    };
  } catch (error) {
    console.error('Error listing admin users:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to list admin users',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('admin-users-list', handle);

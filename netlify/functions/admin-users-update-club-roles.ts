import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { CLUB_ROLES, type ClubRole } from '../../src/types/player';
import { addAuditLog } from '../../src/utils/auditLog';
import { currentRole, _resetAdminAuthCache } from './_admin-auth';
import { readPlayersForUpdate, writePlayers } from './_players-store';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * Update a user's multi-select club / governance roles (e.g. President, Treasurer, BOD).
 * POST /.netlify/functions/admin-users-update-club-roles
 * Body: { username?: string, playerId?: string, clubRoles: ClubRole[] }
 * Requires: Super admin session
 */
const handle: Handler = async (
  event: HandlerEvent,
  _context: HandlerContext
) => {
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  try {
    const session = sessionFromHeaders(event.headers);
    if (!session) {
      return {
        statusCode: 401,
        body: JSON.stringify({ error: 'Unauthorized' }),
      };
    }

    const userRole = await currentRole(session);
    if (userRole !== 'super_admin') {
      return {
        statusCode: 403,
        body: JSON.stringify({
          error: 'Forbidden: Only super admins can manage club roles',
        }),
      };
    }

    let body: Record<string, any>;
    try {
      const parsed = JSON.parse(event.body || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          statusCode: 400,
          body: JSON.stringify({ error: 'Invalid JSON request body' }),
        };
      }
      body = parsed;
    } catch {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Invalid JSON request body' }),
      };
    }
    const { username, playerId, clubRoles } = body;

    if (!username && !playerId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'username or playerId is required' }),
      };
    }

    if (!Array.isArray(clubRoles)) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'clubRoles must be an array' }),
      };
    }

    const validSet = new Set<string>(CLUB_ROLES);
    const cleanedRoles: ClubRole[] = [];
    for (const r of clubRoles) {
      if (typeof r !== 'string' || !validSet.has(r)) {
        return {
          statusCode: 400,
          body: JSON.stringify({ error: `Invalid club role: ${String(r)}` }),
        };
      }
      if (!cleanedRoles.includes(r as ClubRole)) cleanedRoles.push(r as ClubRole);
    }

    const players = await readPlayersForUpdate();
    const idx = players.findIndex((p) =>
      playerId
        ? p.id === playerId
        : p.email?.toLowerCase() === String(username).toLowerCase()
    );

    if (idx === -1) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: 'User not found' }),
      };
    }

    const target = players[idx];
    if (target.role_auth !== 'admin' && target.role_auth !== 'super_admin') {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error: 'Club roles can only be assigned to admin or super_admin users',
        }),
      };
    }

    const oldRoles = target.clubRoles || [];
    players[idx] = {
      ...target,
      clubRoles: cleanedRoles,
      updatedAt: new Date().toISOString(),
      updatedBy: session.email || session.username || 'super_admin',
    };

    await writePlayers(players);
    _resetAdminAuthCache();

    try {
      await addAuditLog(
        session.username || session.email,
        'admin_user_club_roles_change',
        `Updated club roles for ${target.email || target.firstName}: [${cleanedRoles.join(', ') || 'none'}]`,
        target.email || target.id,
        { oldRoles, newRoles: cleanedRoles }
      );
    } catch (err) {
      console.error('Audit log failed:', err);
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        success: true,
        username: target.email,
        playerId: target.id,
        clubRoles: cleanedRoles,
        isTreasurer: cleanedRoles.includes('treasurer'),
      }),
    };
  } catch (error) {
    console.error('Error updating club roles:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to update club roles',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('admin-users-update-club-roles', handle);

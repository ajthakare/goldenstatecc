import { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { sessionFromHeaders, AdminUser } from '../../src/middleware/auth';
import { currentRole, _resetAdminAuthCache } from './_admin-auth';
import { addAuditLog } from '../../src/utils/auditLog';
import { CLUB_ROLES, type ClubRole, type Player } from '../../src/types/player';
import { readPlayersForUpdate, writePlayers } from './_players-store';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * Promote a registered member to admin or super_admin role
 * POST /.netlify/functions/admin-users-promote
 * Body: { playerId, role }
 * Requires: Super admin session
 */
const handle: Handler = async (
  event: HandlerEvent,
  context: HandlerContext
) => {
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  try {
    // Validate admin session
    const session = sessionFromHeaders(event.headers);

    if (!session || (await currentRole(session)) !== 'super_admin') {
      return {
        statusCode: 403,
        body: JSON.stringify({ error: 'Super admin access required' }),
      };
    }

    // Parse request body
    const { playerId, role, clubRoles } = JSON.parse(event.body || '{}');

    // Validate optional clubRoles strictly (reject non-array or unknown role values with 400)
    const validClubSet = new Set<string>(CLUB_ROLES);
    let cleanedClubRoles: ClubRole[] | undefined;
    if (clubRoles !== undefined) {
      if (!Array.isArray(clubRoles)) {
        return {
          statusCode: 400,
          body: JSON.stringify({ error: 'clubRoles must be an array' }),
        };
      }
      cleanedClubRoles = [];
      for (const r of clubRoles) {
        if (typeof r !== 'string' || !validClubSet.has(r)) {
          return {
            statusCode: 400,
            body: JSON.stringify({ error: `Invalid club role: ${String(r)}` }),
          };
        }
        if (!cleanedClubRoles.includes(r as ClubRole)) {
          cleanedClubRoles.push(r as ClubRole);
        }
      }
    }

    // Validate inputs
    if (!playerId || !role) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Missing required fields: playerId, role' }),
      };
    }

    if (role !== 'admin' && role !== 'super_admin') {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Invalid role. Must be "admin" or "super_admin"' }),
      };
    }

    // Load players
    const playersStore = getStore({
      name: 'players',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });

    const playersData = await readPlayersForUpdate();
    const players: Player[] = (playersData as Player[]) || [];

    // Find the player
    const player = players.find((p) => p.id === playerId);
    if (!player) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: 'Player not found' }),
      };
    }

    // Check if player is an approved member
    if (player.registrationStatus !== 'approved') {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Player must be an approved member' }),
      };
    }

    // Check if player already has admin role
    if (player.role_auth === 'admin' || player.role_auth === 'super_admin') {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Player is already an admin' }),
      };
    }

    // Check if player has email (required for admin)
    if (!player.email) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Player must have an email address' }),
      };
    }

    // Update player record with admin role (always replace any stale clubRoles)
    player.role_auth = role;
    player.clubRoles = cleanedClubRoles ?? [];
    const now = new Date().toISOString();

    // Save updated players
    await writePlayers(players);
    _resetAdminAuthCache();

    // Create admin user entry
    const adminStore = getStore({
      name: 'admin-users',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });

    const adminUsers =
      (await adminStore.get('users', { type: 'json' })) as AdminUser[] | null;
    const users = adminUsers || [];

    // Check if admin user already exists for this email
    const existingAdmin = users.find((u) => u.username === player.email);
    if (!existingAdmin) {
      // Create new admin user record
      const newAdminUser: AdminUser = {
        username: player.email,
        passwordHash: player.passwordHash || '', // Use existing password from registration
        role: role as 'admin' | 'super_admin',
        createdAt: now,
      };
      users.push(newAdminUser);
      await adminStore.setJSON('users', users);
    }

    await addAuditLog(
      session.email!,
      'PROMOTE_TO_ADMIN',
      `Promoted member ${player.firstName} ${player.lastName} (${player.email}) to ${role}`,
      playerId,
      { entityType: 'admin-user' }
    );

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        success: true,
        message: 'Member promoted to admin successfully',
        player: {
          id: player.id,
          firstName: player.firstName,
          lastName: player.lastName,
          email: player.email,
          role: role,
        },
      }),
    };
  } catch (error) {
    console.error('Error promoting member:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to promote member',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('admin-users-promote', handle);

import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { sessionFromHeaders } from '../../src/middleware/auth';
import type { Player } from '../../src/types/player';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * Check if user has a valid session (admin or member)
 * GET /api/auth-check
 * Returns: Session status and user info
 */
const handle: Handler = async (
  event: HandlerEvent,
  context: HandlerContext
) => {
  try {
    // Validate session
    const session = sessionFromHeaders(event.headers);

    if (!session) {
      return {
        statusCode: 401,
        body: JSON.stringify({
          authenticated: false,
          error: 'No valid session',
        }),
      };
    }

    // Load user data from players store with strong consistency (fallback on local/mock)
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
    const players: Player[] = (playersData as Player[]) || [];

    const player = players.find((p) => p.id === session.userId);

    if (!player) {
      return {
        statusCode: 401,
        body: JSON.stringify({
          authenticated: false,
          error: 'User not found',
        }),
      };
    }

    // Reject deleted or non-approved accounts (members require explicit 'approved';
    // admins/super_admins allow legacy undefined or 'approved', rejecting suspended/pending/rejected)
    const isAdminOrSuperAdmin = player.role_auth === 'admin' || player.role_auth === 'super_admin';
    const isApprovedStatus = isAdminOrSuperAdmin
      ? !player.registrationStatus || player.registrationStatus === 'approved'
      : player.registrationStatus === 'approved';
    if (player.accountDeletedAt || !isApprovedStatus) {
      return {
        statusCode: 401,
        body: JSON.stringify({
          authenticated: false,
          error: 'Account no longer active',
        }),
      };
    }

    // Effective role is the lower of session token and database (matching _admin-auth.ts)
    const dbRoleAuth = player.role_auth || 'member';
    const tokenRole = session.role || 'member';
    const effectiveRoleAuth =
      tokenRole === 'member' || dbRoleAuth === 'member'
        ? 'member'
        : dbRoleAuth === 'super_admin' && tokenRole === 'super_admin'
          ? 'super_admin'
          : 'admin';

    const clubRoles = Array.isArray(player.clubRoles) ? player.clubRoles : [];
    const isTreasurer = clubRoles.includes('treasurer');
    const canAccessFinance =
      effectiveRoleAuth === 'super_admin' ||
      (effectiveRoleAuth === 'admin' && isTreasurer);
    const isSocialMediaManager = clubRoles.includes('social_media');
    const canAccessHighlights =
      effectiveRoleAuth === 'super_admin' ||
      (effectiveRoleAuth === 'admin' && isSocialMediaManager);

    const userData = {
      id: player.id,
      email: player.email,
      firstName: player.firstName,
      lastName: player.lastName,
      phone: player.phone,
      usacId: player.usacId,
      role: player.role, // Playing role/position (Batsman, Bowler, etc.)
      role_auth: effectiveRoleAuth,
      clubRoles,
      isTreasurer,
      canAccessFinance,
      isSocialMediaManager,
      canAccessHighlights,
      emergencyContactName: player.emergencyContactName,
      emergencyContactNumber: player.emergencyContactNumber,
      jobCompany: player.jobCompany,
      jobTitle: player.jobTitle,
      isFullTimeMember: player.isFullTimeMember ?? false,
    };

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        authenticated: true,
        user: userData,
        expiresAt: session.exp ? new Date(session.exp * 1000).toISOString() : null,
      }),
    };
  } catch (error) {
    console.error('Auth check error:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        authenticated: false,
        error: 'Internal server error',
      }),
    };
  }
};

export const handler = withTelemetry('auth-check', handle);

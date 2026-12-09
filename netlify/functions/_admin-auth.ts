/**
 * Role and account checks against the player database, not just the session token.
 *
 * Session tokens last 15 days and carry the role from login time, so on their
 * own they'd let a demoted, suspended or deleted admin keep admin access until
 * the token expires. These helpers use the token only to rule people OUT (a
 * member token is rejected without any lookup), then confirm the CURRENT role
 * and account status (deleted, or registrationStatus suspended/rejected/pending)
 * in `players-all`. A token can lose privileges this way,
 * never gain them: someone newly promoted gets admin access at their next login.
 */
import { getStore } from '@netlify/blobs';
import { isMember, type AuthRole, type SessionPayload } from '../../src/middleware/auth';
import type { Player } from '../../src/types/player';
import { loginBlock } from './_login-status';

// One function invocation often checks the role more than once; admin traffic is
// low, so a few seconds of reuse is plenty (a role change applies within 5s).
const CACHE_MS = 5000;
let cache: { at: number; players: Player[]; strong: boolean } | null = null;

async function loadPlayers(opts: { strong?: boolean } = {}): Promise<Player[]> {
  const wantStrong = Boolean(opts.strong);
  if (cache && Date.now() - cache.at < CACHE_MS && (!wantStrong || cache.strong)) {
    return cache.players;
  }
  const store = getStore({
    name: 'players',
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });
  let raw: Player[] | null = null;
  let fetchedStrong = false;
  if (wantStrong) {
    try {
      raw = (await store.get('players-all', { type: 'json', consistency: 'strong' })) as Player[] | null;
      fetchedStrong = true;
    } catch (err) {
      if (!(err instanceof Error && err.name === 'BlobsConsistencyError')) throw err;
      raw = (await store.get('players-all', { type: 'json' })) as Player[] | null;
    }
  } else {
    raw = (await store.get('players-all', { type: 'json' })) as Player[] | null;
  }
  const players = raw || [];
  cache = { at: Date.now(), players, strong: fetchedStrong };
  return players;
}

/** The session holder's role right now, or null if they no longer have an active account. */
export async function currentRole(session: SessionPayload | null): Promise<AuthRole | null> {
  if (!session?.userId) return null;
  // Never look up members: the token can only narrow access, not widen it
  if (session.role !== 'admin' && session.role !== 'super_admin') return session.role ?? null;

  // Account status only: `isActive` is the club roster flag (playing this
  // season), not an account switch, so an admin who isn't playing keeps access
  const player = (await loadPlayers({ strong: true })).find((p) => p.id === session.userId);
  if (!player) return null;
  if (player.accountDeletedAt) return null;
  if (player.registrationStatus && player.registrationStatus !== 'approved') return null;

  const role = (player.role_auth || 'member') as AuthRole;
  // Effective role is the lower of token and database (a promotion needs a new login)
  if (role === 'super_admin') return session.role;
  if (role === 'admin') return 'admin';
  return 'member';
}

export async function isCurrentAdmin(session: SessionPayload | null): Promise<boolean> {
  const role = await currentRole(session);
  return role === 'admin' || role === 'super_admin';
}

export async function isCurrentSuperAdmin(session: SessionPayload | null): Promise<boolean> {
  return (await currentRole(session)) === 'super_admin';
}

/**
 * True if the session holder can access /admin/finance and finance APIs:
 * either an active super_admin, OR an active admin who currently holds the
 * 'treasurer' club role in players-all.
 *
 * Returns false BEFORE reading Blobs if the token isn't admin/super_admin,
 * preserving the zero-storage-lookup invariant for member/unauthenticated probes.
 */
export async function canAccessFinance(session: SessionPayload | null): Promise<boolean> {
  if (!session?.userId) return false;
  if (session.role !== 'admin' && session.role !== 'super_admin') return false;

  const player = (await loadPlayers({ strong: true })).find((p) => p.id === session.userId);
  if (!player) return false;
  if (player.accountDeletedAt) return false;
  if (player.registrationStatus && player.registrationStatus !== 'approved') return false;

  const dbRole = (player.role_auth || 'member') as AuthRole;
  if (dbRole === 'super_admin' && session.role === 'super_admin') return true;
  if (dbRole === 'admin' || dbRole === 'super_admin') {
    return (player.clubRoles || []).includes('treasurer');
  }
  return false;
}

/**
 * Resolves Highlights Studio authorization AND the verified display name of
 * the requesting user (from players-all) in a single lookup.
 */
export async function getHighlightsAccess(
  session: SessionPayload | null
): Promise<{ allowed: boolean; requesterName: string }> {
  if (!session?.userId) return { allowed: false, requesterName: '' };
  if (session.role !== 'admin' && session.role !== 'super_admin') {
    return { allowed: false, requesterName: '' };
  }

  const player = (await loadPlayers({ strong: true })).find((p) => p.id === session.userId);
  if (!player) return { allowed: false, requesterName: '' };
  if (player.accountDeletedAt) return { allowed: false, requesterName: '' };
  if (player.registrationStatus && player.registrationStatus !== 'approved') {
    return { allowed: false, requesterName: '' };
  }

  const dbRole = (player.role_auth || 'member') as AuthRole;
  const allowed =
    (dbRole === 'super_admin' && session.role === 'super_admin') ||
    ((dbRole === 'admin' || dbRole === 'super_admin') &&
      (player.clubRoles || []).includes('social_media'));

  if (!allowed) {
    return { allowed: false, requesterName: '' };
  }

  const fullName = [player.firstName, player.lastName]
    .map((s) => (s || '').trim())
    .filter(Boolean)
    .join(' ');
  const rawName = fullName || session.username || session.email || 'GSCC Admin';
  const requesterName = rawName.replace(/[\r\n]+/g, ' ').trim().slice(0, 60);

  return { allowed: true, requesterName };
}

/**
 * True if the session holder can access /admin/highlights and highlights APIs:
 * either an active super_admin, OR an active admin who currently holds the
 * 'social_media' (Social Media Manager) club role in players-all.
 */
export async function canAccessHighlights(session: SessionPayload | null): Promise<boolean> {
  const { allowed } = await getHighlightsAccess(session);
  return allowed;
}

/**
 * Resolves both Finance and Highlights Studio nav access in a single players-all lookup.
 * Returns { false, false } without touching Blobs for null or member sessions.
 */
export async function getAdminNavAccess(
  session: SessionPayload | null
): Promise<{ canAccessFinance: boolean; canAccessHighlights: boolean }> {
  if (!session?.userId) return { canAccessFinance: false, canAccessHighlights: false };
  if (session.role !== 'admin' && session.role !== 'super_admin') {
    return { canAccessFinance: false, canAccessHighlights: false };
  }

  const player = (await loadPlayers({ strong: true })).find((p) => p.id === session.userId);
  if (!player) return { canAccessFinance: false, canAccessHighlights: false };
  if (player.accountDeletedAt) return { canAccessFinance: false, canAccessHighlights: false };
  if (player.registrationStatus && player.registrationStatus !== 'approved') {
    return { canAccessFinance: false, canAccessHighlights: false };
  }

  const dbRole = (player.role_auth || 'member') as AuthRole;
  if (dbRole === 'super_admin' && session.role === 'super_admin') {
    return { canAccessFinance: true, canAccessHighlights: true };
  }
  if (dbRole === 'admin' || dbRole === 'super_admin') {
    const roles = player.clubRoles || [];
    return {
      canAccessFinance: roles.includes('treasurer'),
      canAccessHighlights: roles.includes('social_media'),
    };
  }
  return { canAccessFinance: false, canAccessHighlights: false };
}

/**
 * True if the session holder may still use the members' area: any signed-in
 * role whose account, looked up now in players-all, passes the same rule as
 * login (exists, has a login, not pending, rejected or suspended). Without
 * this a deleted or suspended player's token keeps working until it expires
 * (15 days on the website, 30 in the app). Member endpoints call this instead
 * of isMember(session).
 */
export async function isCurrentMember(session: SessionPayload | null): Promise<boolean> {
  if (!session?.userId || !isMember(session)) return false;
  const player = (await loadPlayers()).find((p) => p.id === session.userId);
  return loginBlock(player) === null;
}

/** Tests only: forget cached player data. */
export function _resetAdminAuthCache(): void {
  cache = null;
}

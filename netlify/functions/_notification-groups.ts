/**
 * Shared Blobs accessors for Admin Notification Groups:
 * - `notification-groups/groups-all`: saved custom groups (`kind: 'custom'`)
 * - `notification-groups/role-templates`: optional default message templates for live role-based groups
 * - Live active-season roster/player context loader shared by `notification-groups-list` and `push-send`
 */
import { getStore } from '@netlify/blobs';
import type { CoreRosterAssignment, Player, Season } from '../../src/types/player';
import type { CustomNotificationGroup, RoleTemplateMap } from '../../src/types/notificationGroup';
import { updateJSON } from './_blobs';

export const GROUP_STORE = 'notification-groups';
export const GROUPS_KEY = 'groups-all';
export const ROLE_TEMPLATES_KEY = 'role-templates';

function blobStoreOpts() {
  return {
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  };
}

export function groupsStore() {
  return getStore({
    name: GROUP_STORE,
    ...blobStoreOpts(),
  });
}

function normalizeCustomGroup(raw: CustomNotificationGroup): CustomNotificationGroup {
  return {
    ...raw,
    kind: 'custom',
  };
}

export async function loadNotificationGroups(): Promise<CustomNotificationGroup[]> {
  const store = groupsStore();
  const data = (await store.get(GROUPS_KEY, { type: 'json' })) as CustomNotificationGroup[] | null;
  return Array.isArray(data) ? data.map(normalizeCustomGroup) : [];
}

export async function updateNotificationGroups(
  next: (
    current: CustomNotificationGroup[]
  ) => Promise<CustomNotificationGroup[] | null> | CustomNotificationGroup[] | null
): Promise<CustomNotificationGroup[] | null> {
  const store = groupsStore();
  return updateJSON<CustomNotificationGroup[]>(store, GROUPS_KEY, (current) =>
    next(Array.isArray(current) ? current.map(normalizeCustomGroup) : [])
  );
}

export async function loadRoleTemplates(): Promise<RoleTemplateMap> {
  const store = groupsStore();
  const data = (await store.get(ROLE_TEMPLATES_KEY, { type: 'json' })) as RoleTemplateMap | null;
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export async function updateRoleTemplates(
  next: (current: RoleTemplateMap) => Promise<RoleTemplateMap | null> | RoleTemplateMap | null
): Promise<RoleTemplateMap | null> {
  const store = groupsStore();
  return updateJSON<RoleTemplateMap>(store, ROLE_TEMPLATES_KEY, (current) =>
    next(current && typeof current === 'object' && !Array.isArray(current) ? current : {})
  );
}

export interface LiveRosterContext {
  players: Player[];
  activeSeason: Season | null;
  coreRoster: CoreRosterAssignment[];
}

/**
 * Load current players, active season setup, and active-season core roster
 * directly from Blobs so role-based groups always resolve live.
 */
export async function loadLiveRosterContext(): Promise<LiveRosterContext> {
  const opts = blobStoreOpts();
  const playersStore = getStore({ name: 'players', ...opts });
  const seasonsStore = getStore({ name: 'seasons', ...opts });

  const [playersRaw, activeSeasonRaw, seasonsListRaw] = await Promise.all([
    playersStore.get('players-all', { type: 'json' }).catch(() => null),
    seasonsStore.get('active-season', { type: 'json' }).catch(() => null),
    seasonsStore.get('seasons-list', { type: 'json' }).catch(() => null),
  ]);

  const players: Player[] = Array.isArray(playersRaw) ? (playersRaw as Player[]) : [];
  const seasonsList: Season[] = Array.isArray(seasonsListRaw) ? (seasonsListRaw as Season[]) : [];
  const activeSeason: Season | null =
    (activeSeasonRaw as Season | null)?.id
      ? (activeSeasonRaw as Season)
      : seasonsList.find((s) => s.isActive) || null;

  let coreRoster: CoreRosterAssignment[] = [];
  if (activeSeason?.id) {
    const rosterStore = getStore({ name: 'core-roster', ...opts });
    const rosterRaw = await rosterStore
      .get(`core-roster-${activeSeason.id}`, { type: 'json' })
      .catch(() => null);
    if (Array.isArray(rosterRaw)) coreRoster = rosterRaw as CoreRosterAssignment[];
  }

  return { players, activeSeason, coreRoster };
}

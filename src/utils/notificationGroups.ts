/**
 * Pure helpers for Admin Notification Groups:
 * - Validation (custom groups + message templates + internal URL checks)
 * - Live role-based group generation & rule evaluation from active season,
 *   core roster, and player records (nothing hard-coded)
 * - Deduplicated recipient resolution with active/eligible player filtering
 * - Subscriber reach counts and quick-fill presets
 */
import type { CoreRosterAssignment, Player, Season } from '../types/player';
import type {
  NotificationGroup,
  NotificationGroupInput,
  NotificationGroupRule,
  NotificationGroupTemplate,
  NotificationGroupTemplateInput,
  QuickFillPreset,
  RoleNotificationGroup,
  RoleTemplateMap,
} from '../types/notificationGroup';

export const MAX_GROUP_NAME_LENGTH = 60;
export const MAX_GROUP_DESCRIPTION_LENGTH = 160;
export const MAX_NOTIF_TITLE_LENGTH = 60;
export const MAX_NOTIF_BODY_LENGTH = 140;

export const ROLE_GROUP_ID_PREFIX = 'role:';

export interface ValidatedGroupFields {
  name: string;
  description?: string;
  playerIds: string[];
  defaultMessage?: NotificationGroupTemplate;
}

export type ValidationResult =
  | { ok: true; data: ValidatedGroupFields }
  | { ok: false; error: string };

export type TemplateValidationResult =
  | { ok: true; data: NotificationGroupTemplate | undefined }
  | { ok: false; error: string };

/**
 * Internal relative path only (prevents javascript:, protocol-relative //host,
 * and backslash-relative /\host redirects which browsers treat like //host).
 */
export function isSafeInternalUrl(url: string): boolean {
  return (
    url.startsWith('/') &&
    !url.startsWith('//') &&
    !url.startsWith('/\\') &&
    !url.includes('\\') &&
    !/\s/.test(url)
  );
}

/** Shared eligibility rule for UI counts, live role resolution, and server push-send. */
export function isEligiblePlayer(player: Player): boolean {
  if (player.accountDeletedAt) return false;
  if (player.isActive === false) return false;
  if (player.registrationStatus && player.registrationStatus !== 'approved') return false;
  return true;
}

export function isRoleGroupId(id: string): boolean {
  return id.startsWith(ROLE_GROUP_ID_PREFIX);
}

export function normalizeTeamKey(teamName: string): string {
  return teamName.trim().toLowerCase().replace(/\s+/g, '');
}

/**
 * Build the deterministic role-group ID used for both live resolution and saved
 * default message templates (`role-templates`).
 *
 * Note: per-team IDs (`role:team_captains:<team>`, `role:team_squad:<team>`) are
 * keyed by normalized team name, so renaming a team in a future season will not
 * carry over its previously saved template.
 */
export function roleGroupIdForRule(rule: NotificationGroupRule): string {
  switch (rule.type) {
    case 'captains_all':
      return `${ROLE_GROUP_ID_PREFIX}captains_all`;
    case 'team_captains':
      return `${ROLE_GROUP_ID_PREFIX}team_captains:${normalizeTeamKey(rule.teamName)}`;
    case 'team_squad':
      return `${ROLE_GROUP_ID_PREFIX}team_squad:${normalizeTeamKey(rule.teamName)}`;
    case 'umpires':
      return `${ROLE_GROUP_ID_PREFIX}umpires`;
    case 'admins':
      return `${ROLE_GROUP_ID_PREFIX}admins`;
  }
}

/** Validate an optional notification message template (used by both custom and role groups). */
export function validateTemplateInput(
  rawTemplate: NotificationGroupTemplateInput | null | undefined
): TemplateValidationResult {
  if (!rawTemplate || typeof rawTemplate !== 'object') {
    return { ok: true, data: undefined };
  }

  const title = typeof rawTemplate.title === 'string' ? rawTemplate.title.trim() : '';
  const body = typeof rawTemplate.body === 'string' ? rawTemplate.body.trim() : '';
  const url =
    typeof rawTemplate.url === 'string' && rawTemplate.url.trim()
      ? rawTemplate.url.trim()
      : '/myfixtures';

  if (!title && !body) {
    return { ok: true, data: undefined };
  }
  if (!title || !body) {
    return { ok: false, error: 'Default message needs both a title and a body' };
  }
  if (title.length > MAX_NOTIF_TITLE_LENGTH) {
    return {
      ok: false,
      error: `Default message title must be ${MAX_NOTIF_TITLE_LENGTH} characters or fewer`,
    };
  }
  if (body.length > MAX_NOTIF_BODY_LENGTH) {
    return {
      ok: false,
      error: `Default message body must be ${MAX_NOTIF_BODY_LENGTH} characters or fewer`,
    };
  }
  if (!isSafeInternalUrl(url)) {
    return { ok: false, error: 'Default message URL must be an internal path starting with /' };
  }

  return { ok: true, data: { title, body, url } };
}

/** Validate and normalize create/update payloads for a custom notification group. */
export function validateGroupInput(
  input: NotificationGroupInput,
  existingGroups: Array<Pick<NotificationGroup, 'id' | 'name'>> = [],
  excludeId?: string
): ValidationResult {
  const rawName = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!rawName) {
    return { ok: false, error: 'Group name is required' };
  }
  if (rawName.length > MAX_GROUP_NAME_LENGTH) {
    return { ok: false, error: `Group name must be ${MAX_GROUP_NAME_LENGTH} characters or fewer` };
  }

  const normalizedName = rawName.toLowerCase();
  const duplicate = existingGroups.some(
    (g) => g.id !== excludeId && g.name.trim().toLowerCase() === normalizedName
  );
  if (duplicate) {
    return { ok: false, error: `A group named "${rawName}" already exists` };
  }

  let description: string | undefined;
  if (input?.description !== undefined && input?.description !== null) {
    if (typeof input.description !== 'string') {
      return { ok: false, error: 'Description must be a string' };
    }
    const trimmed = input.description.trim();
    if (trimmed.length > MAX_GROUP_DESCRIPTION_LENGTH) {
      return {
        ok: false,
        error: `Description must be ${MAX_GROUP_DESCRIPTION_LENGTH} characters or fewer`,
      };
    }
    if (trimmed) description = trimmed;
  }

  if (!Array.isArray(input?.playerIds)) {
    return { ok: false, error: 'playerIds must be an array' };
  }
  const seen = new Set<string>();
  const playerIds: string[] = [];
  for (const id of input.playerIds) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    playerIds.push(trimmed);
  }
  if (playerIds.length === 0) {
    return { ok: false, error: 'Select at least one player for the group' };
  }

  const tplResult = validateTemplateInput(input?.defaultMessage);
  if (tplResult.ok === false) {
    return { ok: false, error: tplResult.error };
  }

  return {
    ok: true,
    data: {
      name: rawName,
      ...(description ? { description } : {}),
      playerIds,
      ...(tplResult.data ? { defaultMessage: tplResult.data } : {}),
    },
  };
}

/**
 * Resolve Captain & Vice-Captain player IDs for one team.
 * Primary source: active-season core roster `isCaptain` / `isViceCaptain` flags.
 * Fallback ONLY if a role isn't flagged in the core roster: full-name match from season team setup.
 */
function resolveTeamLeadershipIds(
  team: { teamName: string; captain?: string; viceCaptain?: string },
  coreRoster: CoreRosterAssignment[],
  eligibleIds: Set<string>,
  idByFullName: Map<string, string>
): string[] {
  const teamKey = normalizeTeamKey(team.teamName);
  const teamEntries = coreRoster.filter(
    (r) => eligibleIds.has(r.playerId) && normalizeTeamKey(r.teamName) === teamKey
  );

  const captainIds = teamEntries.filter((r) => r.isCaptain).map((r) => r.playerId);
  const vcIds = teamEntries.filter((r) => r.isViceCaptain).map((r) => r.playerId);
  const result = new Set<string>([...captainIds, ...vcIds]);

  if (captainIds.length === 0 && team.captain) {
    const matched = idByFullName.get(team.captain.trim().toLowerCase());
    if (matched) result.add(matched);
  }
  if (vcIds.length === 0 && team.viceCaptain) {
    const matched = idByFullName.get(team.viceCaptain.trim().toLowerCase());
    if (matched) result.add(matched);
  }

  return [...result];
}

/** Evaluate a single role-based group rule live against current players, active season, and core roster. */
export function resolveRulePlayerIds(
  rule: NotificationGroupRule,
  players: Player[],
  activeSeason: Season | null,
  coreRoster: CoreRosterAssignment[]
): string[] {
  const eligible = players.filter(isEligiblePlayer);
  const eligibleIds = new Set(eligible.map((p) => p.id));
  const idByFullName = new Map(
    eligible.map((p) => [`${p.firstName} ${p.lastName}`.trim().toLowerCase(), p.id])
  );

  switch (rule.type) {
    case 'captains_all': {
      const ids = new Set<string>();
      for (const entry of coreRoster) {
        if ((entry.isCaptain || entry.isViceCaptain) && eligibleIds.has(entry.playerId)) {
          ids.add(entry.playerId);
        }
      }
      for (const team of activeSeason?.teams ?? []) {
        for (const id of resolveTeamLeadershipIds(team, coreRoster, eligibleIds, idByFullName)) {
          ids.add(id);
        }
      }
      return [...ids];
    }
    case 'team_captains': {
      const targetKey = normalizeTeamKey(rule.teamName);
      const seasonTeam = activeSeason?.teams?.find((t) => normalizeTeamKey(t.teamName) === targetKey);
      return resolveTeamLeadershipIds(
        seasonTeam || { teamName: rule.teamName },
        coreRoster,
        eligibleIds,
        idByFullName
      );
    }
    case 'team_squad': {
      const targetKey = normalizeTeamKey(rule.teamName);
      // Include every eligible roster assignment for this team (core and non-core);
      // players removed from the team roster have their entry deleted.
      return [
        ...new Set(
          coreRoster
            .filter(
              (r) =>
                eligibleIds.has(r.playerId) &&
                normalizeTeamKey(r.teamName) === targetKey
            )
            .map((r) => r.playerId)
        ),
      ];
    }
    case 'umpires':
      return eligible.filter((p) => !!p.umpireStatus).map((p) => p.id);
    case 'admins':
      return eligible
        .filter((p) => p.role_auth === 'admin' || p.role_auth === 'super_admin')
        .map((p) => p.id);
  }
}

/**
 * Derive all live role-based groups directly from the active season setup,
 * core roster, and player records — nothing stored as built-in groups and
 * nothing hard-coded.
 */
export function buildRoleBasedGroups(
  players: Player[],
  activeSeason: Season | null,
  coreRoster: CoreRosterAssignment[],
  roleTemplates: RoleTemplateMap = {}
): RoleNotificationGroup[] {
  const seasonLabel = activeSeason?.name ? `${activeSeason.name} active season` : 'active season';
  const groups: RoleNotificationGroup[] = [];

  const pushRoleGroup = (
    rule: NotificationGroupRule,
    category: RoleNotificationGroup['category'],
    name: string,
    description: string
  ) => {
    const id = roleGroupIdForRule(rule);
    const defaultMessage = roleTemplates[id];
    groups.push({
      id,
      kind: 'role',
      category,
      rule,
      name,
      description,
      playerIds: resolveRulePlayerIds(rule, players, activeSeason, coreRoster),
      ...(defaultMessage ? { defaultMessage } : {}),
    });
  };

  // 1. All teams Captains & VCs
  pushRoleGroup(
    { type: 'captains_all' },
    'leadership',
    'Captains & VCs (All Teams)',
    `All team captains and vice-captains in the ${seasonLabel}`
  );

  // 2. Per-team Captain & VC groups for every team in the active season
  const teams = activeSeason?.teams ?? [];
  for (const team of teams) {
    pushRoleGroup(
      { type: 'team_captains', teamName: team.teamName },
      'leadership',
      `${team.teamName} — Captain & VC`,
      `Captain and vice-captain of ${team.teamName} (${seasonLabel})`
    );
  }

  // 3. Per-team Squad groups for every team in the active season (all rostered players, core and non-core)
  for (const team of teams) {
    pushRoleGroup(
      { type: 'team_squad', teamName: team.teamName },
      'team',
      `${team.teamName} Squad`,
      `All rostered players for ${team.teamName} (${seasonLabel})`
    );
  }

  // 4. Club Umpires & 5. Admins
  pushRoleGroup(
    { type: 'umpires' },
    'role',
    'Club Umpires',
    'Active players with certified, pre-panel, or panel umpire status'
  );
  pushRoleGroup(
    { type: 'admins' },
    'role',
    'Admins',
    'Club admins and super admins'
  );

  return groups;
}

/**
 * Resolve deduplicated recipient playerIds from selected group IDs + optional ad-hoc player IDs.
 * When `eligiblePlayerIds` is provided (server-side push-send), excludes inactive, deleted,
 * or unapproved players so delivery matches the UI reach counts.
 */
export function resolveGroupRecipients(
  groups: NotificationGroup[],
  selectedGroupIds: string[],
  extraPlayerIds: string[] = [],
  eligiblePlayerIds?: Set<string>
): {
  playerIds: string[];
  matchedGroups: NotificationGroup[];
  missingGroupIds: string[];
} {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const matchedGroups: NotificationGroup[] = [];
  const missingGroupIds: string[] = [];
  const recipientSet = new Set<string>();

  const addIfEligible = (pid: string) => {
    if (!eligiblePlayerIds || eligiblePlayerIds.has(pid)) {
      recipientSet.add(pid);
    }
  };

  for (const rawId of selectedGroupIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) continue;
    const group = byId.get(id);
    if (!group) {
      missingGroupIds.push(id);
      continue;
    }
    if (!matchedGroups.some((m) => m.id === group.id)) {
      matchedGroups.push(group);
    }
    for (const pid of group.playerIds) {
      addIfEligible(pid);
    }
  }

  for (const rawPid of extraPlayerIds) {
    const pid = typeof rawPid === 'string' ? rawPid.trim() : '';
    if (pid) addIfEligible(pid);
  }

  return {
    playerIds: [...recipientSet],
    matchedGroups,
    missingGroupIds,
  };
}

/** Count total vs subscribed members in a group (optionally excluding removed/inactive players). */
export function countGroupReach(
  group: Pick<NotificationGroup, 'playerIds'>,
  subscribedPlayerIds: Set<string>,
  activePlayerIds?: Set<string>
): { totalMembers: number; subscribedMembers: number; unsubscribedMembers: number } {
  const uniqueIds = [...new Set(group.playerIds)].filter(
    (id) => !activePlayerIds || activePlayerIds.has(id)
  );
  const subscribedMembers = uniqueIds.filter((id) => subscribedPlayerIds.has(id)).length;
  return {
    totalMembers: uniqueIds.length,
    subscribedMembers,
    unsubscribedMembers: uniqueIds.length - subscribedMembers,
  };
}

/**
 * Build one-click quick-fill presets for the custom-group editor using the exact same
 * live role-based group resolution (excluding empty sets).
 */
export function buildQuickFillPresets(
  players: Player[],
  activeSeason: Season | null,
  coreRoster: CoreRosterAssignment[]
): QuickFillPreset[] {
  return buildRoleBasedGroups(players, activeSeason, coreRoster)
    .filter((g) => g.playerIds.length > 0)
    .map((g) => ({
      id: g.id,
      label: g.name,
      category: g.category,
      playerIds: g.playerIds,
    }));
}

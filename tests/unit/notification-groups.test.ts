/**
 * Unit Tests: Admin Notification Groups
 * - Pure helpers (validation, URL safety, live role-based groups, core-roster C/VC priority, reach counts)
 * - CRUD endpoints (custom groups in `groups-all`, live role groups + `role-templates`)
 * - `push-send` live role-group resolution at send time + active/eligible player filtering
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Handler, HandlerResponse } from '@netlify/functions';
import type { CoreRosterAssignment, Player, Season } from '../../src/types/player';
import type { CustomNotificationGroup, NotificationGroup } from '../../src/types/notificationGroup';

// ---- Fake Blobs store with ETags for compare-and-swap + optional read fault injection ----
const blobs = new Map<string, { value: string; version: number }>();
const failReads = new Set<string>();
const keyOf = (store: string, key: string) => `${store}/${key}`;
const read = (store: string, key: string) => {
  if (failReads.has(keyOf(store, key))) {
    throw new Error(`Simulated Blobs read failure for ${keyOf(store, key)}`);
  }
  const e = blobs.get(keyOf(store, key));
  return e ? JSON.parse(e.value) : null;
};
const put = (store: string, key: string, data: unknown) => {
  const prev = blobs.get(keyOf(store, key));
  blobs.set(keyOf(store, key), { value: JSON.stringify(data), version: (prev?.version ?? 0) + 1 });
};

vi.mock('@netlify/blobs', () => ({
  getStore: (opts: { name: string } | string) => {
    const name = typeof opts === 'string' ? opts : opts.name;
    return {
      get: async (key: string) => read(name, key),
      getWithMetadata: async (key: string) => {
        const e = blobs.get(keyOf(name, key));
        return e ? { data: JSON.parse(e.value), etag: `v${e.version}` } : null;
      },
      set: async (key: string, value: string, opts: { onlyIfMatch?: string; onlyIfNew?: boolean } = {}) => {
        const e = blobs.get(keyOf(name, key));
        if (opts.onlyIfMatch && opts.onlyIfMatch !== `v${e?.version}`) return { modified: false };
        if (opts.onlyIfNew && e) return { modified: false };
        put(name, key, JSON.parse(value));
        return { modified: true };
      },
      setJSON: async (key: string, data: unknown) => put(name, key, data),
      delete: async (key: string) => void blobs.delete(keyOf(name, key)),
    };
  },
}));

const auditCalls: Array<{ username: string; action: string; description: string; target?: string; details?: any }> = [];
vi.mock('../../src/utils/auditLog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/auditLog')>();
  return {
    ...actual,
    addAuditLog: async (username: string, action: string, description: string, target?: string, details?: any) => {
      auditCalls.push({ username, action, description, target, details });
    },
  };
});

const webSent: Array<{ endpoint: string; payload: any }> = [];
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: () => {},
    sendNotification: async (sub: { endpoint: string }, rawPayload: string) => {
      webSent.push({ endpoint: sub.endpoint, payload: JSON.parse(rawPayload) });
    },
  },
}));

const expoSent: Array<{ to: string; title: string; body: string; data: { url: string } }> = [];
vi.stubGlobal(
  'fetch',
  vi.fn(async (_url: string, init: { body: string }) => {
    const messages = JSON.parse(init.body);
    expoSent.push(...messages);
    return {
      ok: true,
      json: async () => ({ data: messages.map(() => ({ status: 'ok', id: 'ticket-1' })) }),
    };
  })
);

import {
  buildQuickFillPresets,
  buildRoleBasedGroups,
  countGroupReach,
  isEligiblePlayer,
  isSafeInternalUrl,
  resolveGroupRecipients,
  validateGroupInput,
} from '../../src/utils/notificationGroups';
import { createSession } from '../../src/middleware/auth';
import { _resetAdminAuthCache } from '../../netlify/functions/_admin-auth';
import { handler as listGroups } from '../../netlify/functions/notification-groups-list';
import { handler as createGroup } from '../../netlify/functions/notification-groups-create';
import { handler as updateGroup } from '../../netlify/functions/notification-groups-update';
import { handler as deleteGroup } from '../../netlify/functions/notification-groups-delete';
import pushSend from '../../netlify/functions/push-send';

const makePlayer = (overrides: Partial<Player> & { id: string; firstName: string; lastName: string }): Player => ({
  isActive: true,
  registrationStatus: 'approved',
  role_auth: 'member',
  passwordHash: '$2a$10$fakehashvalueforunitests000000000000000000000000000',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'test',
  updatedBy: 'test',
  ...overrides,
});

const PLAYERS: Player[] = [
  makePlayer({ id: 'p-super', firstName: 'Sam', lastName: 'Super', email: 'super@test.local', role_auth: 'super_admin', umpireStatus: 'panel' }),
  makePlayer({ id: 'p-admin', firstName: 'Alex', lastName: 'Admin', email: 'admin@test.local', role_auth: 'admin' }),
  makePlayer({ id: 'p-vc', firstName: 'Vikram', lastName: 'VC', email: 'vc@test.local', role_auth: 'member', umpireStatus: 'certified' }),
  makePlayer({ id: 'p-member', firstName: 'Maya', lastName: 'Member', email: 'maya@test.local', role_auth: 'member' }),
  makePlayer({ id: 'p-inactive', firstName: 'Ian', lastName: 'Inactive', email: 'ian@test.local', isActive: false }),
  makePlayer({ id: 'p-deleted', firstName: 'Del', lastName: 'Deleted', email: 'del@test.local', accountDeletedAt: '2026-05-01T00:00:00.000Z' }),
  makePlayer({ id: 'p-suspended', firstName: 'Sue', lastName: 'Suspended', email: 'sue@test.local', registrationStatus: 'suspended' }),
  makePlayer({ id: 'p-pending', firstName: 'Pat', lastName: 'Pending', email: 'pat@test.local', registrationStatus: 'pending', isActive: false }),
];

const ACTIVE_SEASON: Season = {
  id: 'season-2026',
  name: '2026 Summer',
  startDate: '2026-04-01',
  endDate: '2026-10-31',
  isActive: true,
  teams: [
    { teamName: 'Tigers', division: 'T20-D1', captain: 'Alex Admin', viceCaptain: 'Vikram VC' },
    { teamName: 'Bulls', division: 'WB-D2', captain: 'Sam Super' },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'test',
};

const CORE_ROSTER: CoreRosterAssignment[] = [
  { id: 'r1', playerId: 'p-admin', playerName: 'Alex Admin', teamName: 'Tigers', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
  { id: 'r2', playerId: 'p-vc', playerName: 'Vikram VC', teamName: 'Tigers', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isViceCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
  { id: 'r3', playerId: 'p-member', playerName: 'Maya Member', teamName: 'Tigers', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: false, createdAt: '', updatedAt: '', updatedBy: '' },
  { id: 'r3b', playerId: 'p-inactive', playerName: 'Ian Inactive', teamName: 'Tigers', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: false, createdAt: '', updatedAt: '', updatedBy: '' },
  { id: 'r4', playerId: 'p-super', playerName: 'Sam Super', teamName: 'Bulls', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
];

const cookieFor = (id: string, role: 'member' | 'admin' | 'super_admin') =>
  `bengals_admin_session=${createSession(id, `${id}@test.local`, role, id)}`;

const invokeV1 = async (
  fn: Handler,
  method: string,
  authCookie: string | undefined,
  body?: unknown,
  query?: Record<string, string>
) =>
  (await fn(
    {
      httpMethod: method,
      headers: authCookie ? { cookie: authCookie } : {},
      queryStringParameters: query || {},
      body: body !== undefined ? JSON.stringify(body) : '',
      isBase64Encoded: false,
    } as any,
    {} as any,
    () => {}
  )) as HandlerResponse;

beforeEach(() => {
  blobs.clear();
  failReads.clear();
  auditCalls.length = 0;
  webSent.length = 0;
  expoSent.length = 0;
  _resetAdminAuthCache();
  put('players', 'players-all', PLAYERS);
  put('seasons', 'seasons-list', [ACTIVE_SEASON]);
  put('seasons', 'active-season', ACTIVE_SEASON);
  put('core-roster', 'core-roster-season-2026', CORE_ROSTER);
});

describe('notificationGroups pure helpers', () => {
  it('validates custom group inputs, rejects protocol-relative & backslash URLs, and enforces unique names', () => {
    const ok = validateGroupInput({
      name: '  Club Board  ',
      description: '  Board & officers  ',
      playerIds: ['p-admin', 'p-vc', 'p-admin', ''],
      defaultMessage: {
        title: 'Board Sync',
        body: 'Agenda posted for tonight.',
        url: '/admin/fixtures',
      },
    });
    expect(ok).toEqual({
      ok: true,
      data: {
        name: 'Club Board',
        description: 'Board & officers',
        playerIds: ['p-admin', 'p-vc'],
        defaultMessage: {
          title: 'Board Sync',
          body: 'Agenda posted for tonight.',
          url: '/admin/fixtures',
        },
      },
    });

    const existing: NotificationGroup[] = [
      {
        id: 'g1',
        kind: 'custom',
        name: 'Club Board',
        playerIds: ['p-admin'],
        createdAt: '',
        createdBy: '',
        updatedAt: '',
        updatedBy: '',
      },
    ];
    expect(validateGroupInput({ name: 'club board', playerIds: ['p-vc'] }, existing).ok).toBe(false);
    expect(validateGroupInput({ name: 'club board', playerIds: ['p-vc'] }, existing, 'g1').ok).toBe(true);
    expect(validateGroupInput({ name: 'Empty', playerIds: [] }).ok).toBe(false);
    expect(
      validateGroupInput({ name: 'Half Template', playerIds: ['p-admin'], defaultMessage: { title: 'Only title', body: '' } }).ok
    ).toBe(false);

    // URL safety checks including /\evil.com
    expect(isSafeInternalUrl('/admin/fixtures')).toBe(true);
    expect(isSafeInternalUrl('https://evil.example')).toBe(false);
    expect(isSafeInternalUrl('//evil.example')).toBe(false);
    expect(isSafeInternalUrl('/\\evil.com')).toBe(false);
    expect(isSafeInternalUrl('/admin\\evil')).toBe(false);
    expect(isSafeInternalUrl('/admin fixtures')).toBe(false);
    expect(
      validateGroupInput({
        name: 'Bad URL',
        playerIds: ['p-admin'],
        defaultMessage: { title: 'Hi', body: 'There', url: '/\\evil.com' },
      }).ok
    ).toBe(false);
  });

  it('derives live role-based groups including per-team Captain & VC and full Squad (core + non-core), using roster flags as primary source', () => {
    const roleGroups = buildRoleBasedGroups(PLAYERS, ACTIVE_SEASON, CORE_ROSTER);
    const byId = Object.fromEntries(roleGroups.map((g) => [g.id, g]));

    expect(byId['role:captains_all'].playerIds.sort()).toEqual(['p-admin', 'p-super', 'p-vc']);
    expect(byId['role:team_captains:tigers'].playerIds.sort()).toEqual(['p-admin', 'p-vc']);
    expect(byId['role:team_captains:bulls'].playerIds).toEqual(['p-super']);
    // Tigers Squad includes non-core rostered player p-member (isCore: false) and excludes inactive p-inactive
    expect(byId['role:team_squad:tigers'].playerIds.sort()).toEqual(['p-admin', 'p-member', 'p-vc']);
    expect(byId['role:team_squad:bulls'].playerIds).toEqual(['p-super']);
    expect(byId['role:umpires'].playerIds.sort()).toEqual(['p-super', 'p-vc']);
    expect(byId['role:admins'].playerIds.sort()).toEqual(['p-admin', 'p-super']);

    // Mid-season swap: Maya is flagged captain of Tigers in core roster while season setup still lists Alex Admin.
    // Core roster flag wins; stale season name is NOT merged in.
    const swappedRoster: CoreRosterAssignment[] = [
      { id: 'r1', playerId: 'p-member', playerName: 'Maya Member', teamName: 'Tigers', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
      // No VC flagged on Tigers -> falls back to season team setup name ('Vikram VC')
      { id: 'r4', playerId: 'p-super', playerName: 'Sam Super', teamName: 'Bulls', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
    ];
    const swappedGroups = buildRoleBasedGroups(PLAYERS, ACTIVE_SEASON, swappedRoster);
    const swappedById = Object.fromEntries(swappedGroups.map((g) => [g.id, g]));
    expect(swappedById['role:team_captains:tigers'].playerIds.sort()).toEqual(['p-member', 'p-vc']);
    expect(swappedById['role:captains_all'].playerIds.sort()).toEqual(['p-member', 'p-super', 'p-vc']);
  });

  it('resolves, deduplicates, and filters recipients by eligible active players', () => {
    const groups: NotificationGroup[] = [
      { id: 'g1', kind: 'custom', name: 'Board', playerIds: ['p-admin', 'p-super', 'p-inactive', 'p-deleted'], createdAt: '', createdBy: '', updatedAt: '', updatedBy: '' },
      { id: 'g2', kind: 'custom', name: 'Volunteers', playerIds: ['p-admin', 'p-vc', 'p-suspended'], createdAt: '', createdBy: '', updatedAt: '', updatedBy: '' },
    ];
    const eligible = new Set(PLAYERS.filter(isEligiblePlayer).map((p) => p.id));
    const res = resolveGroupRecipients(groups, ['g1', 'g2', 'g-missing'], [], eligible);
    expect(res.playerIds).toEqual(['p-admin', 'p-super', 'p-vc']);
    expect(res.matchedGroups.map((g) => g.id)).toEqual(['g1', 'g2']);
    expect(res.missingGroupIds).toEqual(['g-missing']);

    const reach = countGroupReach(
      { playerIds: ['p-admin', 'p-vc', 'p-member', 'p-deleted'] },
      new Set(['p-admin', 'p-vc']),
      eligible
    );
    expect(reach).toEqual({ totalMembers: 3, subscribedMembers: 2, unsubscribedMembers: 1 });

    const presets = buildQuickFillPresets(PLAYERS, ACTIVE_SEASON, CORE_ROSTER);
    expect(presets.some((p) => p.id === 'role:team_captains:tigers')).toBe(true);
  });
});

describe('notification-groups CRUD and role templates', () => {
  it('lists live role-based groups without storing them in Blobs, supports custom CRUD and role message templates', async () => {
    const adminCookie = cookieFor('p-admin', 'admin');
    const superCookie = cookieFor('p-super', 'super_admin');

    // Before saving anything, list returns live role-based groups and 0 custom groups
    const initialList = await invokeV1(listGroups, 'GET', adminCookie);
    expect(initialList.statusCode).toBe(200);
    const initialBody = JSON.parse(initialList.body!);
    expect(initialBody.customGroups).toEqual([]);
    expect(initialBody.roleGroups.map((g: any) => g.id)).toEqual([
      'role:captains_all',
      'role:team_captains:tigers',
      'role:team_captains:bulls',
      'role:team_squad:tigers',
      'role:team_squad:bulls',
      'role:umpires',
      'role:admins',
    ]);
    expect(read('notification-groups', 'groups-all')).toBeNull();

    // Save a default message template on a role-based group (stored only in role-templates, NOT groups-all)
    const saveTplRes = await invokeV1(updateGroup, 'PUT', adminCookie, {
      id: 'role:captains_all',
      defaultMessage: {
        title: 'Upload Match Summary',
        body: 'Captains & VCs: please complete scorecards tonight.',
        url: '/admin/fixtures',
      },
    });
    expect(saveTplRes.statusCode).toBe(200);
    expect(read('notification-groups', 'groups-all')).toBeNull();
    expect(read('notification-groups', 'role-templates')['role:captains_all'].title).toBe('Upload Match Summary');

    // Cannot delete a role-based group
    const delRoleRes = await invokeV1(deleteGroup, 'DELETE', adminCookie, undefined, { id: 'role:captains_all' });
    expect(delRoleRes.statusCode).toBe(400);

    // Create a custom group as regular admin
    const createdRes = await invokeV1(createGroup, 'POST', adminCookie, {
      name: 'Club Board',
      description: 'Board & committee members',
      playerIds: ['p-admin', 'p-super'],
      defaultMessage: {
        title: 'Board Sync',
        body: 'Quick check-in at 8 PM.',
        url: '/feed',
      },
    });
    expect(createdRes.statusCode).toBe(201);
    const created = JSON.parse(createdRes.body!).group as CustomNotificationGroup;
    expect(created.kind).toBe('custom');
    expect(created.name).toBe('Club Board');

    // Cannot shadow a live role group name or duplicate an existing custom group
    expect((await invokeV1(createGroup, 'POST', superCookie, { name: 'Admins', playerIds: ['p-member'] })).statusCode).toBe(400);
    expect((await invokeV1(createGroup, 'POST', superCookie, { name: 'club board', playerIds: ['p-member'] })).statusCode).toBe(400);

    // List combines live roleGroups (with saved template) + customGroups
    const listRes = await invokeV1(listGroups, 'GET', adminCookie);
    const listBody = JSON.parse(listRes.body!);
    expect(listBody.customGroups).toHaveLength(1);
    expect(listBody.roleGroups.find((g: any) => g.id === 'role:captains_all').defaultMessage.title).toBe('Upload Match Summary');
    expect(listBody.activeSeasonName).toBe('2026 Summer');

    // Update custom group as super_admin
    const updateRes = await invokeV1(updateGroup, 'PUT', superCookie, {
      id: created.id,
      name: 'Board & Volunteers',
      description: 'Updated description',
      playerIds: ['p-admin', 'p-vc'],
      defaultMessage: null,
    });
    expect(updateRes.statusCode).toBe(200);
    const updated = JSON.parse(updateRes.body!).group as CustomNotificationGroup;
    expect(updated.name).toBe('Board & Volunteers');
    expect(updated.defaultMessage).toBeUndefined();

    // Clear role template
    const clearTplRes = await invokeV1(updateGroup, 'PUT', superCookie, {
      id: 'role:captains_all',
      defaultMessage: null,
    });
    expect(clearTplRes.statusCode).toBe(200);
    expect(read('notification-groups', 'role-templates')['role:captains_all']).toBeUndefined();

    // Update missing ID -> 404
    expect((await invokeV1(updateGroup, 'PUT', adminCookie, { id: 'does-not-exist', name: 'Ghost', playerIds: ['p-admin'] })).statusCode).toBe(404);
    expect((await invokeV1(updateGroup, 'PUT', adminCookie, { id: 'role:unknown_rule', defaultMessage: null })).statusCode).toBe(404);

    // Delete custom group
    const delRes = await invokeV1(deleteGroup, 'DELETE', adminCookie, undefined, { id: created.id });
    expect(delRes.statusCode).toBe(200);
    expect(read('notification-groups', 'groups-all')).toEqual([]);
    expect((await invokeV1(deleteGroup, 'DELETE', adminCookie, undefined, { id: created.id })).statusCode).toBe(404);

    expect(auditCalls.map((a) => a.action)).toEqual([
      'notification_group_template_update',
      'notification_group_create',
      'notification_group_update',
      'notification_group_template_update',
      'notification_group_delete',
    ]);
  });

  it('rejects non-admins and unauthenticated requests', async () => {
    const memberCookie = cookieFor('p-member', 'member');
    expect((await invokeV1(listGroups, 'GET', memberCookie)).statusCode).toBe(403);
    expect((await invokeV1(createGroup, 'POST', memberCookie, { name: 'X', playerIds: ['p-member'] })).statusCode).toBe(403);
    expect((await invokeV1(updateGroup, 'PUT', memberCookie, { id: 'g1', name: 'X', playerIds: ['p-member'] })).statusCode).toBe(403);
    expect((await invokeV1(deleteGroup, 'DELETE', memberCookie, undefined, { id: 'g1' })).statusCode).toBe(403);
    expect((await invokeV1(listGroups, 'GET', undefined)).statusCode).toBe(401);
  });
});

describe('push-send with live role-based & custom groups', () => {
  const send = (body: unknown, cookie = cookieFor('p-admin', 'admin')) =>
    pushSend(
      new Request('https://gscc.test/.netlify/functions/push-send', {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      {} as any
    );

  beforeEach(() => {
    put('notification-groups', 'groups-all', [
      {
        id: 'g-board',
        kind: 'custom',
        name: 'Club Board',
        playerIds: ['p-admin', 'p-inactive', 'p-deleted', 'p-suspended'],
        createdAt: '',
        createdBy: 'p-admin',
        updatedAt: '',
        updatedBy: 'p-admin',
      },
    ]);
    put('push-subscriptions', 'subscriptions', [
      { playerId: 'p-admin', email: 'admin@test.local', subscription: { endpoint: 'https://push.test/admin' }, createdAt: '' },
      { playerId: 'p-member', email: 'maya@test.local', subscription: { endpoint: 'https://push.test/member' }, createdAt: '' },
      { playerId: 'p-inactive', email: 'ian@test.local', subscription: { endpoint: 'https://push.test/inactive' }, createdAt: '' },
      { playerId: 'p-deleted', email: 'del@test.local', subscription: { endpoint: 'https://push.test/deleted' }, createdAt: '' },
      { playerId: 'p-suspended', email: 'sue@test.local', subscription: { endpoint: 'https://push.test/suspended' }, createdAt: '' },
    ]);
    put('push-subscriptions', 'expo-tokens', [
      { playerId: 'p-vc', token: 'ExponentPushToken[vc_device_111111]', platform: 'ios', createdAt: '', updatedAt: '' },
      { playerId: 'p-super', token: 'ExponentPushToken[super_device_2222]', platform: 'android', createdAt: '', updatedAt: '' },
    ]);
  });

  it('resolves role-based groups live at send time and updates immediately when a captain changes', async () => {
    // First send to Tigers — Captain & VC -> Alex (web) + Vikram (expo)
    const first = await send({
      title: 'Tigers Captains',
      body: 'Please submit scorecard.',
      url: '/admin/fixtures',
      groupIds: ['role:team_captains:tigers'],
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      sent: 2,
      total: 2,
      groups: ['Tigers — Captain & VC'],
    });
    expect(webSent.map((w) => w.endpoint)).toEqual(['https://push.test/admin']);
    expect(expoSent.map((e) => e.to)).toEqual(['ExponentPushToken[vc_device_111111]']);

    // Now swap Tigers captain in core roster from Alex to Maya (without touching notification-groups!)
    webSent.length = 0;
    expoSent.length = 0;
    put('core-roster', 'core-roster-season-2026', [
      { id: 'r1', playerId: 'p-member', playerName: 'Maya Member', teamName: 'Tigers', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
      { id: 'r2', playerId: 'p-vc', playerName: 'Vikram VC', teamName: 'Tigers', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isViceCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
      { id: 'r4', playerId: 'p-super', playerName: 'Sam Super', teamName: 'Bulls', seasonId: 'season-2026', seasonName: '2026 Summer', isCore: true, isCaptain: true, createdAt: '', updatedAt: '', updatedBy: '' },
    ]);

    const second = await send({
      title: 'Tigers Captains',
      body: 'Updated captain check.',
      url: '/admin/fixtures',
      groupIds: ['role:team_captains:tigers'],
    });
    expect(second.status).toBe(200);
    expect(webSent.map((w) => w.endpoint)).toEqual(['https://push.test/member']);
    expect(expoSent.map((e) => e.to)).toEqual(['ExponentPushToken[vc_device_111111]']);
  });

  it('excludes inactive, deleted, and unapproved players in custom groups & playerIds and deduplicates overlap with role groups', async () => {
    // Combine custom group (contains inactive, deleted, suspended + p-admin) with live role:admins (p-admin + p-super)
    const res = await send({
      title: 'Admin & Board Update',
      body: 'Meeting tonight.',
      url: '/admin/fixtures',
      groupIds: ['g-board', 'role:admins'],
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    // Only p-admin (deduped) + p-super receive it; p-inactive, p-deleted, p-suspended are excluded!
    expect(data).toMatchObject({
      sent: 2,
      total: 2,
      expired: 0,
      groups: ['Club Board', 'Admins'],
    });
    expect(webSent.map((w) => w.endpoint)).toEqual(['https://push.test/admin']);
    expect(expoSent.map((e) => e.to)).toEqual(['ExponentPushToken[super_device_2222]']);
    expect(auditCalls.some((a) => a.action === 'push_notification_send')).toBe(true);

    // Direct playerIds also filters out inactive/deleted/unapproved players
    webSent.length = 0;
    const directRes = await send({
      title: 'Direct test',
      body: 'Should skip inactive & deleted',
      url: '/feed',
      playerIds: ['p-admin', 'p-inactive', 'p-deleted', 'p-suspended'],
    });
    expect(directRes.status).toBe(200);
    expect(webSent.map((w) => w.endpoint)).toEqual(['https://push.test/admin']);
  });

  it('refuses empty or unknown groupIds with 400 and never falls back to broadcasting to everyone', async () => {
    expect((await send({ title: 'Hi', body: 'Test', groupIds: [] })).status).toBe(400);
    expect((await send({ title: 'Hi', body: 'Test', groupIds: ['nonexistent'] })).status).toBe(400);
    expect((await send({ title: 'Hi', body: 'Test', groupIds: ['role:team_squad:unknown'] })).status).toBe(400);
    expect(webSent).toHaveLength(0);
    expect(expoSent).toHaveLength(0);
  });

  it('rejects unsafe external and backslash-relative URLs with 400', async () => {
    expect((await send({ title: 'Hi', body: 'Test', url: 'https://evil.example', groupIds: ['role:admins'] })).status).toBe(400);
    expect((await send({ title: 'Hi', body: 'Test', url: '/\\evil.com', groupIds: ['role:admins'] })).status).toBe(400);
    expect(webSent).toHaveLength(0);
  });

  it('delivers team_squad notifications to both core and non-core rostered players', async () => {
    const res = await send({
      title: 'Tigers Match',
      body: 'Arrive 30 min early.',
      url: '/myfixtures',
      groupIds: ['role:team_squad:tigers'],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sent: 3,
      total: 3,
      groups: ['Tigers Squad'],
    });
    // Includes p-member (isCore: false), p-admin (isCore: true), and p-vc (isCore: true); excludes p-inactive
    expect(webSent.map((w) => w.endpoint).sort()).toEqual([
      'https://push.test/admin',
      'https://push.test/member',
    ]);
    expect(expoSent.map((e) => e.to)).toEqual(['ExponentPushToken[vc_device_111111]']);
  });

  it('returns 500 instead of 200 "No subscribers found" when players-all or roster read fails', async () => {
    // Prime admin-auth cache so auth succeeds and the failure happens during live roster context load
    const warmup = await invokeV1(listGroups, 'GET', cookieFor('p-admin', 'admin'));
    expect(warmup.statusCode).toBe(200);

    // 1. players-all read error -> 500 on role-group send
    failReads.add(keyOf('players', 'players-all'));
    const playersFailRes = await send({
      title: 'Admins Alert',
      body: 'Test failure handling',
      groupIds: ['role:admins'],
    });
    expect(playersFailRes.status).toBe(500);
    expect(webSent).toHaveLength(0);
    expect(expoSent).toHaveLength(0);

    // Also 500 on notification-groups-list
    const listFailRes = await invokeV1(listGroups, 'GET', cookieFor('p-admin', 'admin'));
    expect(listFailRes.statusCode).toBe(500);

    // 2. core-roster read error -> 500 on team squad send
    failReads.clear();
    failReads.add(keyOf('core-roster', 'core-roster-season-2026'));
    const rosterFailRes = await send({
      title: 'Tigers Alert',
      body: 'Test roster failure handling',
      groupIds: ['role:team_squad:tigers'],
    });
    expect(rosterFailRes.status).toBe(500);
    expect(webSent).toHaveLength(0);
    expect(expoSent).toHaveLength(0);
  });
});

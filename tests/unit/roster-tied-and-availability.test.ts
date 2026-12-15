import { describe, it, expect, vi, beforeEach } from 'vitest';

const blobs: Record<string, Record<string, unknown>> = {};
const blobReadCalls: Array<{ store: string; key: string; consistency?: string }> = [];
vi.mock('@netlify/blobs', () => ({
  getStore: ({ name }: { name: string }) => ({
    get: async (key: string, opts?: { consistency?: string }) => {
      blobReadCalls.push({ store: name, key, consistency: opts?.consistency });
      return blobs[name]?.[key] ?? null;
    },
    setJSON: async (key: string, value: unknown) => {
      if (!blobs[name]) blobs[name] = {};
      blobs[name][key] = JSON.parse(JSON.stringify(value));
    },
  }),
}));

vi.mock('../../src/middleware/auth', () => ({
  sessionFromHeaders: () => ({
    userId: 'p1',
    username: 'admin-user',
    email: 'p1@example.com',
    role: 'admin',
  }),
  isMember: () => true,
}));

vi.mock('../../netlify/functions/_admin-auth', () => ({
  isCurrentMember: async () => true,
  isCurrentAdmin: async () => true,
}));

vi.mock('../../src/utils/auditLog', () => ({
  addAuditLog: async () => undefined,
}));

import { handler as bulkUpdateHandler } from '../../netlify/functions/core-roster-bulk-update';
import { handler as singleUpdateHandler } from '../../netlify/functions/core-roster-update';
import { handler as rosterListHandler } from '../../netlify/functions/core-roster-list';

beforeEach(() => {
  for (const key of Object.keys(blobs)) delete blobs[key];
  blobReadCalls.length = 0;

  blobs.players = {
    'players-all': [
      { id: 'p1', firstName: 'Arjun', lastName: 'Mehta' },
      { id: 'p2', firstName: 'Devansh', lastName: 'Verma' },
    ],
  };
  blobs.seasons = {
    'seasons-list': [
      { id: 's1', name: 'Winter 2026', teams: [{ teamName: 'GSCC Tigers', division: 'D1' }] },
    ],
    'active-season': { id: 's1', name: 'Winter 2026' },
  };
});

describe('core-roster-bulk-update isTied persistence', () => {
  it('persists isTied on new and existing roster assignments to both season and team keys', async () => {
    const res: any = await bulkUpdateHandler(
      {
        httpMethod: 'POST',
        headers: {},
        body: JSON.stringify({
          seasonId: 's1',
          teamName: 'GSCC Tigers',
          updates: [
            { playerId: 'p1', inRoster: true, isCore: true, isTied: true, isCaptain: true, isViceCaptain: false },
            { playerId: 'p2', inRoster: true, isCore: false, isTied: true, isCaptain: false, isViceCaptain: false },
          ],
        }),
      } as any,
      {} as any
    );

    expect(res.statusCode).toBe(200);
    const seasonRoster = blobs['core-roster']['core-roster-s1'] as any[];
    const teamRoster = blobs['core-roster']['core-roster-s1-GSCC Tigers'] as any[];
    expect(seasonRoster).toHaveLength(2);
    expect(teamRoster).toHaveLength(2);
    expect(seasonRoster.find((a) => a.playerId === 'p1').isTied).toBe(true);
    expect(seasonRoster.find((a) => a.playerId === 'p2').isTied).toBe(true);
    expect(seasonRoster.find((a) => a.playerId === 'p2').isCore).toBe(false);
  });

  it('preserves existing isTied when omitted by a legacy caller and enforces strict boolean values', async () => {
    blobs['core-roster'] = {
      'core-roster-s1': [
        {
          id: 'r1',
          playerId: 'p1',
          playerName: 'Arjun Mehta',
          teamName: 'GSCC Tigers',
          seasonId: 's1',
          seasonName: 'Winter 2026',
          isCore: true,
          isTied: true,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          updatedBy: 'admin',
        },
      ],
    };

    // Legacy caller omits isTied
    const res1: any = await bulkUpdateHandler(
      {
        httpMethod: 'POST',
        headers: {},
        body: JSON.stringify({
          seasonId: 's1',
          teamName: 'GSCC Tigers',
          updates: [{ playerId: 'p1', inRoster: true, isCore: false }],
        }),
      } as any,
      {} as any
    );
    expect(res1.statusCode).toBe(200);
    expect((blobs['core-roster']['core-roster-s1'] as any[])[0].isTied).toBe(true);

    // Explicit false clears isTied
    const res2: any = await bulkUpdateHandler(
      {
        httpMethod: 'POST',
        headers: {},
        body: JSON.stringify({
          seasonId: 's1',
          teamName: 'GSCC Tigers',
          updates: [{ playerId: 'p1', inRoster: true, isCore: false, isTied: false }],
        }),
      } as any,
      {} as any
    );
    expect(res2.statusCode).toBe(200);
    expect((blobs['core-roster']['core-roster-s1'] as any[])[0].isTied).toBe(false);

    // Non-boolean string "false" must not coerce to true
    const res3: any = await bulkUpdateHandler(
      {
        httpMethod: 'POST',
        headers: {},
        body: JSON.stringify({
          seasonId: 's1',
          teamName: 'GSCC Tigers',
          updates: [{ playerId: 'p2', inRoster: true, isCore: false, isTied: 'false' }],
        }),
      } as any,
      {} as any
    );
    expect(res3.statusCode).toBe(200);
    expect((blobs['core-roster']['core-roster-s1'] as any[]).find((a) => a.playerId === 'p2').isTied).toBe(false);
  });
});

describe('core-roster-update & core-roster-list isTied support', () => {
  it('persists isTied via single update and reads it back with strong consistency and no-store cache header', async () => {
    const updateRes: any = await singleUpdateHandler(
      {
        httpMethod: 'POST',
        headers: {},
        body: JSON.stringify({
          playerId: 'p2',
          teamName: 'GSCC Tigers',
          seasonId: 's1',
          isCore: false,
          isTied: true,
        }),
      } as any,
      {} as any
    );
    expect(updateRes.statusCode).toBe(200);
    expect(JSON.parse(updateRes.body).data.isTied).toBe(true);

    blobReadCalls.length = 0;
    const listRes: any = await rosterListHandler(
      {
        httpMethod: 'GET',
        headers: {},
        queryStringParameters: { seasonId: 's1', teamName: 'GSCC Tigers' },
      } as any,
      {} as any
    );
    expect(listRes.statusCode).toBe(200);
    expect(listRes.headers['Cache-Control']).toBe('no-store');
    expect(blobReadCalls.find((c) => c.store === 'core-roster')?.consistency).toBe('strong');

    const rows = JSON.parse(listRes.body);
    expect(rows).toHaveLength(1);
    expect(rows[0].playerId).toBe('p2');
    expect(rows[0].isTied).toBe(true);
  });
});

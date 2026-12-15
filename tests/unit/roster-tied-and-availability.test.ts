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

import {
  isCoreOrTied,
  getAvailabilityCategory,
  countCategorizedAvailability,
} from '../../src/utils/rosterCategories';
import { handler as availablePlayersHandler } from '../../netlify/functions/fixture-available-players-get';
import { handler as bulkUpdateHandler } from '../../netlify/functions/core-roster-bulk-update';

beforeEach(() => {
  for (const key of Object.keys(blobs)) delete blobs[key];
  blobReadCalls.length = 0;
});

describe('rosterCategories helpers', () => {
  it('classifies Core or Tied players into coreTied and everyone else into nonCoreTied', () => {
    expect(isCoreOrTied({ isCore: true, isTied: true })).toBe(true);
    expect(isCoreOrTied({ isCore: true, isTied: false })).toBe(true);
    expect(isCoreOrTied({ isCore: true })).toBe(true);
    expect(isCoreOrTied({ isCore: false, isTied: true })).toBe(true);

    expect(isCoreOrTied({ isCore: false, isTied: false })).toBe(false);
    expect(isCoreOrTied({ isCore: false })).toBe(false);
    expect(isCoreOrTied(null)).toBe(false);
    expect(isCoreOrTied(undefined)).toBe(false);

    expect(getAvailabilityCategory({ isCore: false, isTied: true })).toBe('coreTied');
    expect(getAvailabilityCategory({ isCore: false, isTied: false })).toBe('nonCoreTied');
  });

  it('maintains coreTiedAvailable + nonCoreTiedAvailable === available', () => {
    const rosterMap = new Map([
      ['p1', { isCore: true, isTied: true }],
      ['p2', { isCore: false, isTied: true }],
      ['p3', { isCore: false, isTied: false }],
    ]);

    const counts = countCategorizedAvailability(
      [
        { playerId: 'p1', wasAvailable: true },
        { playerId: 'p2', wasAvailable: true },
        { playerId: 'p3', wasAvailable: true },
        { playerId: 'p4', wasAvailable: true }, // unrostered fallback
        { playerId: 'p5', wasAvailable: false },
        { playerId: 'p6' },
      ],
      rosterMap
    );

    expect(counts).toEqual({
      available: 4,
      unavailable: 1,
      noResponse: 1,
      coreTiedAvailable: 2,
      nonCoreTiedAvailable: 2,
    });
    expect(counts.coreTiedAvailable + counts.nonCoreTiedAvailable).toBe(counts.available);
  });
});

describe('fixture-available-players-get', () => {
  it('returns empty categorized arrays when no availability record exists', async () => {
    const res: any = await availablePlayersHandler(
      { httpMethod: 'GET', headers: {}, queryStringParameters: { fixtureId: 'fx-empty' } } as any,
      {} as any
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(JSON.parse(res.body)).toEqual({
      fixtureId: 'fx-empty',
      availablePlayers: [],
      coreTiedPlayers: [],
      nonCoreTiedPlayers: [],
      totalAvailable: 0,
      coreTiedCount: 0,
      nonCoreTiedCount: 0,
    });
  });

  it('categorizes available players using only the fixture team roster and attaches metadata', async () => {
    blobs['fixture-availability'] = {
      'availability-fx1': {
        id: 'a1',
        fixtureId: 'fx1',
        seasonId: 's1',
        team: 'GSCC Tigers',
        playerAvailability: [
          { playerId: 'p1', playerName: 'Arjun Mehta', wasAvailable: true },
          { playerId: 'p2', playerName: 'Devansh Verma', wasAvailable: true },
          { playerId: 'p3', playerName: 'Harshil Shah', wasAvailable: true },
          { playerId: 'p4', playerName: 'Karan Patel', wasAvailable: true },
          { playerId: 'p5', playerName: 'Out Player', wasAvailable: false },
        ],
      },
    };
    blobs.players = {
      'players-all': [
        { id: 'p1', firstName: 'Arjun', lastName: 'Mehta', status: 'active', isListed: true },
        { id: 'p2', firstName: 'Devansh', lastName: 'Verma', status: 'active', isListed: true },
        { id: 'p3', firstName: 'Harshil', lastName: 'Shah', status: 'active', isListed: true },
        { id: 'p4', firstName: 'Karan', lastName: 'Patel', status: 'active', isListed: true },
      ],
    };
    blobs['core-roster'] = {
      'core-roster-s1': [
        { playerId: 'p1', teamName: 'GSCC Tigers', isCore: true, isTied: true, isCaptain: true },
        { playerId: 'p2', teamName: 'GSCC Tigers', isCore: false, isTied: true },
        { playerId: 'p3', teamName: 'GSCC Tigers', isCore: false, isTied: false },
        // Core+Tied on a DIFFERENT team must not leak into GSCC Tigers
        { playerId: 'p4', teamName: 'GSCC Bears', isCore: true, isTied: true },
      ],
    };

    const res: any = await availablePlayersHandler(
      { httpMethod: 'GET', headers: {}, queryStringParameters: { fixtureId: 'fx1' } } as any,
      {} as any
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    expect(body.totalAvailable).toBe(4);
    expect(body.coreTiedCount).toBe(2);
    expect(body.nonCoreTiedCount).toBe(2);

    expect(body.coreTiedPlayers.map((p: any) => p.name)).toEqual(['Arjun Mehta', 'Devansh Verma']);
    expect(body.nonCoreTiedPlayers.map((p: any) => p.name)).toEqual(['Harshil Shah', 'Karan Patel']);

    const arjun = body.coreTiedPlayers[0];
    expect(arjun.isCaptain).toBe(true);
    expect(arjun.isCore).toBe(true);
    expect(arjun.isTied).toBe(true);
    expect(arjun.isMe).toBe(true); // session userId is p1

    const devansh = body.coreTiedPlayers[1];
    expect(devansh.isCore).toBe(false);
    expect(devansh.isTied).toBe(true);
    expect(devansh.isMe).toBe(false);

    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(blobReadCalls.find((c) => c.store === 'fixture-availability')?.consistency).toBe('strong');
    expect(blobReadCalls.find((c) => c.store === 'core-roster')?.consistency).toBe('strong');
  });

  it('handles partial availability records with missing playerAvailability array gracefully', async () => {
    blobs['fixture-availability'] = {
      'availability-fx-partial': { id: 'a2', fixtureId: 'fx-partial', seasonId: 's1', team: 'GSCC Tigers' },
    };

    const res: any = await availablePlayersHandler(
      { httpMethod: 'GET', headers: {}, queryStringParameters: { fixtureId: 'fx-partial' } } as any,
      {} as any
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).totalAvailable).toBe(0);
  });
});

describe('core-roster-bulk-update isTied persistence', () => {
  beforeEach(() => {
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
    };
  });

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

  it('preserves existing isTied when omitted by a legacy caller and updates it when explicitly false', async () => {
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

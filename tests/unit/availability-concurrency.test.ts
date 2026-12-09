/**
 * Unit Tests: availability records survive two saves at once.
 *
 * availability-create is a get-or-create (a second call returns the stored
 * record), and availability-get's roster sync and availability-update's admin
 * save apply their change to the newest stored copy instead of overwriting a
 * member's vote that landed in between.
 *
 * A fake Blobs store with ETags; `beforeNextWrite` runs once just before the
 * next conditional write, to play the part of the other request.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Handler, HandlerResponse } from '@netlify/functions';
import type { FixtureAvailability } from '../../src/types/player';

const blobs = new Map<string, { value: string; version: number }>();
const keyOf = (store: string, key: string) => `${store}/${key}`;
const read = (store: string, key: string) => {
  const e = blobs.get(keyOf(store, key));
  return e ? JSON.parse(e.value) : null;
};
const put = (store: string, key: string, data: unknown) => {
  const prev = blobs.get(keyOf(store, key));
  blobs.set(keyOf(store, key), { value: JSON.stringify(data), version: (prev?.version ?? 0) + 1 });
};
const versionOf = (store: string, key: string) => blobs.get(keyOf(store, key))?.version ?? 0;

let beforeNextWrite: (() => void) | null = null;
const runHook = () => {
  const hook = beforeNextWrite;
  beforeNextWrite = null;
  hook?.();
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
        runHook();
        const e = blobs.get(keyOf(name, key));
        if (opts.onlyIfMatch && opts.onlyIfMatch !== `v${e?.version}`) return { modified: false };
        if (opts.onlyIfNew && e) return { modified: false };
        put(name, key, JSON.parse(value));
        return { modified: true };
      },
      setJSON: async (key: string, data: unknown) => {
        runHook();
        put(name, key, data);
      },
      delete: async (key: string) => void blobs.delete(keyOf(name, key)),
    };
  },
}));

vi.mock('../../netlify/functions/_admin-auth', () => ({
  isCurrentAdmin: async () => true,
  isCurrentMember: async () => true,
}));
vi.mock('../../src/utils/auditLog', () => ({ addAuditLog: async () => {} }));

import { handler as availabilityCreate } from '../../netlify/functions/availability-create';
import { handler as availabilityGet } from '../../netlify/functions/availability-get';
import { handler as availabilityUpdate } from '../../netlify/functions/availability-update';
import { createSession } from '../../src/middleware/auth';

const run = async (fn: Handler, event: Record<string, unknown>) =>
  (await fn(event as any, {} as any, () => {})) as HandlerResponse;

const auth = () => ({ authorization: `Bearer ${createSession('admin1', 'admin@example.com', 'admin')}` });
const create = () =>
  run(availabilityCreate, {
    httpMethod: 'POST',
    headers: auth(),
    body: JSON.stringify({ fixtureId: 'f1', seasonId: 's1' }),
  });
const get = () =>
  run(availabilityGet, { httpMethod: 'GET', headers: auth(), queryStringParameters: { fixtureId: 'f1' } });
const adminSave = (updates: unknown[]) =>
  run(availabilityUpdate, {
    httpMethod: 'POST',
    headers: auth(),
    body: JSON.stringify({ fixtureId: 'f1', updates }),
  });

const record = (): FixtureAvailability => read('fixture-availability', 'availability-f1');
const playerRow = (id: string) => record().playerAvailability.find((p) => p.playerId === id);

/** What a member's vote does to the stored record (as member-availability-update saves it) */
const memberVotes = (playerId: string, available: boolean) => {
  const r = record();
  r.playerAvailability = r.playerAvailability.map((p) =>
    p.playerId === playerId ? { ...p, wasAvailable: available, submittedBy: 'member' } : p
  );
  put('fixture-availability', 'availability-f1', r);
};

beforeEach(() => {
  blobs.clear();
  beforeNextWrite = null;
  put('seasons', 'seasons-list', [{ id: 's1', name: 'Winter', isActive: true }]);
  put('fixtures', 'fixtures-s1', [
    { id: 'f1', gameNumber: '95', date: '2026-12-12', team: 'Bears', opponent: 'Livermore', venue: 'East Avenue' },
  ]);
  put('core-roster', 'core-roster-s1', [
    { playerId: 'p1', playerName: 'Asha Rao', teamName: 'Bears' },
    { playerId: 'p2', playerName: 'Dev Shah', teamName: 'Bears' },
  ]);
  put('players', 'players-all', [
    { id: 'p1', firstName: 'Asha', lastName: 'Rao', isActive: true },
    { id: 'p2', firstName: 'Dev', lastName: 'Shah', isActive: true },
    { id: 'p3', firstName: 'Ravi', lastName: 'Iyer', isActive: true },
  ]);
});

describe('availability-create', () => {
  it('creates once; a second call returns the stored record instead of failing', async () => {
    const first = await create();
    expect(first.statusCode).toBe(201);
    const second = await create();
    expect(second.statusCode).toBe(200);
    const body = JSON.parse(second.body || '{}');
    expect(body.existed).toBe(true);
    expect(body.data.id).toBe(JSON.parse(first.body || '{}').data.id);
    expect(read('fixture-availability', 'availability-index-s1')).toHaveLength(1);
  });

  it("when another request creates it first, keeps theirs (and its votes) and returns it", async () => {
    beforeNextWrite = () =>
      put('fixture-availability', 'availability-f1', {
        id: 'theirs', fixtureId: 'f1', seasonId: 's1', team: 'Bears',
        playerAvailability: [{ playerId: 'p1', playerName: 'Asha Rao', wasAvailable: true, wasSelected: false }],
      });
    const res = await create();
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body || '{}').data.id).toBe('theirs');
    expect(record().id).toBe('theirs');
    expect(playerRow('p1')?.wasAvailable).toBe(true);
  });
});

describe('availability-get roster sync', () => {
  it("doesn't write when the roster hasn't changed", async () => {
    await create();
    const before = versionOf('fixture-availability', 'availability-f1');
    expect((await get()).statusCode).toBe(200);
    expect(versionOf('fixture-availability', 'availability-f1')).toBe(before);
  });

  it('adds a new roster player without losing a vote made while it loaded', async () => {
    await create();
    put('core-roster', 'core-roster-s1', [
      ...read('core-roster', 'core-roster-s1'),
      { playerId: 'p3', playerName: 'Ravi Iyer', teamName: 'Bears' },
    ]);
    beforeNextWrite = () => memberVotes('p1', true);
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(playerRow('p1')?.wasAvailable).toBe(true);
    expect(playerRow('p3')).toBeTruthy();
    const body = JSON.parse(res.body || '{}');
    expect(body.playerAvailability.find((p: any) => p.playerId === 'p1').wasAvailable).toBe(true);
  });
});

describe('availability-update (admin save)', () => {
  it("changes only the players it sends, keeping a member's vote that landed meanwhile", async () => {
    await create();
    beforeNextWrite = () => memberVotes('p2', true);
    const res = await adminSave([{ playerId: 'p1', wasAvailable: true, wasSelected: true }]);
    expect(res.statusCode).toBe(200);
    expect(playerRow('p1')?.wasSelected).toBe(true);
    expect(playerRow('p2')?.wasAvailable).toBe(true);
  });

  it('404s when the record does not exist', async () => {
    expect((await adminSave([{ playerId: 'p1', wasAvailable: true, wasSelected: false }])).statusCode).toBe(404);
  });
});

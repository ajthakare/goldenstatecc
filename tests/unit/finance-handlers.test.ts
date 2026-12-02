/**
 * End-to-End Handler Tests for GSCC Finance V1 & Club Roles Netlify Functions.
 *
 * Exercises the actual HTTP handlers (`finance-season-get`, `finance-season-config`,
 * `finance-budget-save`, `finance-dues-save`, `finance-ledger-save`,
 * `finance-annual-report`, and `admin-users-update-club-roles`) against an
 * in-memory Netlify Blobs mock with ETag compare-and-swap semantics.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSession } from '../../src/middleware/auth';
import type { Fixture, FixtureAvailability, Player, Season } from '../../src/types/player';

// In-memory Netlify Blobs simulator supporting get, getWithMetadata, set, setJSON, list
const blobDb = new Map<string, Map<string, { raw: string; etag: string }>>();
let etagCounter = 1;

function getBucket(name: string) {
  let b = blobDb.get(name);
  if (!b) {
    b = new Map();
    blobDb.set(name, b);
  }
  return b;
}

vi.mock('@netlify/blobs', () => ({
  getStore: (opts: string | { name: string }) => {
    const name = typeof opts === 'string' ? opts : opts.name;
    const bucket = getBucket(name);
    return {
      get: async (key: string, options?: { type?: string }) => {
        const entry = bucket.get(key);
        if (!entry) return null;
        return options?.type === 'json' ? JSON.parse(entry.raw) : entry.raw;
      },
      getWithMetadata: async (key: string, options?: { type?: string }) => {
        const entry = bucket.get(key);
        if (!entry) return null;
        return {
          data: options?.type === 'json' ? JSON.parse(entry.raw) : entry.raw,
          etag: entry.etag,
          metadata: {},
        };
      },
      set: async (
        key: string,
        value: string,
        cond?: { onlyIfMatch?: string; onlyIfNew?: boolean }
      ) => {
        const existing = bucket.get(key);
        if (cond?.onlyIfNew && existing) return { modified: false };
        if (cond?.onlyIfMatch && existing?.etag !== cond.onlyIfMatch) {
          return { modified: false };
        }
        const etag = `etag-${etagCounter++}`;
        bucket.set(key, { raw: value, etag });
        return { modified: true, etag };
      },
      setJSON: async (key: string, value: unknown) => {
        const etag = `etag-${etagCounter++}`;
        bucket.set(key, { raw: JSON.stringify(value), etag });
        return { modified: true, etag };
      },
      list: async () => ({
        blobs: [...bucket.keys()].map((key) => ({ key, etag: bucket.get(key)!.etag })),
      }),
    };
  },
}));

const { _resetAdminAuthCache } = await import('../../netlify/functions/_admin-auth');
const { DELETED_FIELDS } = await import('../../netlify/functions/account-delete');
const { handler: authCheck } = await import('../../netlify/functions/auth-check');
const { handler: playersUpdate } = await import('../../netlify/functions/players-update');
const { handler: deleteAdminUser } = await import('../../netlify/functions/admin-users-delete');
const { handler: promoteAdminUser } = await import('../../netlify/functions/admin-users-promote');
const { handler: updateClubRoles } = await import('../../netlify/functions/admin-users-update-club-roles');
const { handler: seasonGet } = await import('../../netlify/functions/finance-season-get');
const { handler: seasonConfig } = await import('../../netlify/functions/finance-season-config');
const { handler: budgetSave } = await import('../../netlify/functions/finance-budget-save');
const { handler: duesSave } = await import('../../netlify/functions/finance-dues-save');
const { handler: ledgerSave } = await import('../../netlify/functions/finance-ledger-save');
const { handler: annualReport } = await import('../../netlify/functions/finance-annual-report');

const cookie = (userId: string, email: string, role: 'super_admin' | 'admin' | 'member') => ({
  cookie: `bengals_admin_session=${createSession(userId, email, role, email)}`,
});

const callHandler = async (
  fn: any,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
  }
) => {
  const res = await fn(
    {
      httpMethod: opts.method || 'GET',
      headers: opts.headers || {},
      queryStringParameters: opts.query || {},
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      isBase64Encoded: false,
    },
    {}
  );
  return { status: res.statusCode, json: JSON.parse(res.body) };
};

describe('Finance V1 & Club Roles Netlify Handlers (End-to-End)', () => {
  const superHeaders = cookie('u-super', 'super@gscc.org', 'super_admin');
  const adminHeaders = cookie('u-admin', 'captain@gscc.org', 'admin');

  beforeEach(() => {
    blobDb.clear();
    _resetAdminAuthCache();

    const players: Partial<Player>[] = [
      {
        id: 'u-super',
        firstName: 'Super',
        lastName: 'Admin',
        email: 'super@gscc.org',
        role_auth: 'super_admin',
        registrationStatus: 'approved',
        isActive: true,
      },
      {
        id: 'u-admin',
        firstName: 'General',
        lastName: 'Captain',
        email: 'captain@gscc.org',
        role_auth: 'admin',
        registrationStatus: 'approved',
        isActive: true,
        clubRoles: [],
      },
      {
        id: 'p-ft',
        firstName: 'Full',
        lastName: 'Timer',
        email: 'ft@gscc.org',
        role_auth: 'member',
        registrationStatus: 'approved',
        isActive: true,
        isFullTimeMember: true,
      },
      {
        id: 'p-pt',
        firstName: 'Part',
        lastName: 'Timer',
        email: 'pt@gscc.org',
        role_auth: 'member',
        registrationStatus: 'approved',
        isActive: true,
        isFullTimeMember: false,
      },
    ];
    getBucket('players').set('players-all', { raw: JSON.stringify(players), etag: 'e1' });

    const seasons: Season[] = [
      {
        id: 'summer-26',
        name: 'Summer 2026',
        startDate: '2026-04-01',
        endDate: '2026-09-30',
        isActive: false,
        teams: [
          { teamName: 'Tigers', division: 'T20' },
          { teamName: 'Bulls', division: 'T20' },
        ],
        createdAt: '2026-03-01T00:00:00Z',
        createdBy: 'super@gscc.org',
      },
      {
        id: 'winter-26',
        name: 'Winter 2026-27',
        startDate: '2026-10-15',
        endDate: '2027-03-15',
        isActive: true,
        teams: [
          { teamName: 'Tigers', division: 'T20' },
          { teamName: 'Bulls', division: 'T20' },
        ],
        createdAt: '2026-10-01T00:00:00Z',
        createdBy: 'super@gscc.org',
      },
    ];
    getBucket('seasons').set('seasons-list', { raw: JSON.stringify(seasons), etag: 'e2' });
    getBucket('seasons').set('active-season', { raw: JSON.stringify(seasons[1]), etag: 'e3' });

    // Core roster + played fixture for Summer 2026
    getBucket('core-roster').set(
      'core-roster-summer-26',
      {
        raw: JSON.stringify([
          { id: 'cr1', playerId: 'p-ft', playerName: 'Full Timer', teamName: 'Tigers', seasonId: 'summer-26', seasonName: 'Summer 2026', isCore: true },
        ]),
        etag: 'e4',
      }
    );

    const summerFixtures: Partial<Fixture>[] = [
      {
        id: 'fix-1',
        seasonId: 'summer-26',
        gameNumber: 'G1',
        date: '2026-05-10',
        team: 'Tigers',
        opponent: 'Strikers',
        result: 'win',
        paidUmpireFee: true,
        umpireFeePaidBy: 'u-admin',
        umpireFeeAmount: 40,
      },
    ];
    getBucket('fixtures').set('fixtures-summer-26', { raw: JSON.stringify(summerFixtures), etag: 'e5' });

    const avail: Partial<FixtureAvailability> = {
      id: 'av-1',
      fixtureId: 'fix-1',
      seasonId: 'summer-26',
      playerAvailability: [
        { playerId: 'p-pt', playerName: 'Part Timer', wasAvailable: true, wasSelected: true, lastUpdated: '2026-05-10' },
      ],
    };
    getBucket('fixture-availability').set('availability-fix-1', { raw: JSON.stringify(avail), etag: 'e6' });
  });

  it('enforces Club Roles: blocks general admin, then grants Finance access immediately upon Treasurer assignment', async () => {
    // General admin without Treasurer role -> 403
    const denied = await callHandler(seasonGet, { headers: adminHeaders });
    expect(denied.status).toBe(403);

    // Super Admin assigns ['treasurer', 'bod'] to captain@gscc.org
    const assign = await callHandler(updateClubRoles, {
      method: 'POST',
      headers: superHeaders,
      body: { username: 'captain@gscc.org', clubRoles: ['treasurer', 'bod'] },
    });
    expect(assign.status).toBe(200);
    expect(assign.json.isTreasurer).toBe(true);
    expect(assign.json.clubRoles).toEqual(['treasurer', 'bod']);

    // Now the exact same admin session immediately gets 200 on finance-season-get!
    const allowed = await callHandler(seasonGet, { headers: adminHeaders });
    expect(allowed.status).toBe(200);
    expect(allowed.json.selectedSeason.id).toBe('winter-26');
  });

  it('runs the full Finance lifecycle: budget, dues, umpiring sync, close/lock, straggler routing, cascading void, unlock, and 501(c)(3) report', async () => {
    // 1. Set manual opening balance on root season Summer 2026 ($9,800) & defaults ($350 FT, $25 PT)
    await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'update_chain', previousSeasonId: null, openingBalanceOverrideCents: 980000 },
    });
    await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'update_defaults', fullTimeFeeCents: 30000, partTimeGameFeeCents: 2500 },
    });

    // 2. Populate all active players into Summer 2026, then change FT default to $350 and verify propagation!
    const pop = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'populate_roster', mode: 'active' },
    });
    expect(pop.status).toBe(200);
    expect(pop.json.addedCount).toBe(4);

    await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'update_defaults', fullTimeFeeCents: 35000, partTimeGameFeeCents: 2500 },
    });
    const afterDefaults = await callHandler(seasonGet, {
      headers: superHeaders,
      query: { seasonId: 'summer-26' },
    });
    const ftSummary = afterDefaults.json.duesComputed.find((d: any) => d.id === 'p-ft');
    const ptSummary = afterDefaults.json.duesComputed.find((d: any) => d.id === 'p-pt');
    expect(ftSummary.expectedCents).toBe(35000); // Propagated from $300 -> $350!
    expect(ptSummary.billablePtGames).toBe(1);   // Auto-counted from availability-fix-1!
    expect(ptSummary.expectedCents).toBe(2500);

    // 3. Check Pending Umpiring Reimbursement on Summer 2026 ($40 paid by u-admin on fix-1) and settle it!
    expect(afterDefaults.json.pendingUmpiring).toHaveLength(1);
    expect(afterDefaults.json.pendingUmpiring[0].totalAmountCents).toBe(4000);

    const settleUmp = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'create',
        date: '2026-06-01',
        type: 'debit',
        category: 'umpiring_fees',
        team: 'Tigers',
        description: 'Reimburse General Captain',
        counterparty: 'General Captain',
        amountCents: 4000,
        method: 'zelle',
        settledSourceKeys: ['fixture:fix-1'],
      },
    });
    expect(settleUmp.status).toBe(200);

    // Double-settling the same fixture sourceKey must fail with 400!
    const dupUmp = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'create',
        date: '2026-06-02',
        type: 'debit',
        category: 'umpiring_fees',
        team: 'Tigers',
        description: 'Duplicate reimburse',
        amountCents: 4000,
        settledSourceKeys: ['fixture:fix-1'],
      },
    });
    expect(dupUmp.status).toBe(400);

    // 4. Mark p-ft paid ($350) in Summer 2026, save budget, and clone budget to Winter 2026-27
    await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'record_payment',
        duesId: 'p-ft',
        amountCents: 35000,
        date: '2026-04-15',
        method: 'zelle',
      },
    });

    await callHandler(budgetSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'save',
        items: [{ id: 'b1', category: 'balls', description: 'Balls', qty: 12, unitPriceCents: 2700, allocationMode: 'all_teams' }],
        expectedSponsorshipCents: 0,
        carryForwardOffsetCents: 0,
      },
    });
    const cloned = await callHandler(budgetSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'clone', sourceSeasonId: 'summer-26' },
    });
    expect(cloned.status).toBe(200);
    expect(cloned.json.doc.budget.items).toHaveLength(1);

    // 5. Link Winter 2026-27 -> Summer 2026, verify cycle rejection, then Close & Lock Summer 2026!
    await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'update_chain', previousSeasonId: 'summer-26' },
    });
    const badCycle = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'update_chain', previousSeasonId: 'winter-26' },
    });
    expect(badCycle.status).toBe(400);

    // Summer closing = $9,800 + $350 - $40 = $10,110 (1011000 cents)
    const closed = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'close_season' },
    });
    expect(closed.status).toBe(200);
    expect(closed.json.doc.closedClosingBalanceCents).toBe(1011000);

    // 6. Late straggler payment on CLOSED Summer 2026 ($25 PT game fee for p-pt):
    //    Summer closing balance stays $10,110, while Winter 2026-27 gets +$25 cash credit!
    const straggler = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'record_payment',
        duesId: 'p-pt',
        amountCents: 2500,
        kind: 'pt_game_fee',
        date: '2026-11-05',
        method: 'zelle',
      },
    });
    expect(straggler.status).toBe(200);
    expect(straggler.json.routedToSeasonName).toBe('Winter 2026-27');

    const winterView = await callHandler(seasonGet, {
      headers: superHeaders,
      query: { seasonId: 'winter-26' },
    });
    expect(winterView.json.overview.openingBalanceCents).toBe(1011000);
    expect(winterView.json.overview.otherCreditsCents).toBe(2500);
    expect(winterView.json.overview.closingBalanceCents).toBe(1013500);

    // 7. Annual 501(c)(3) cash-basis report for 2026 counts $350 + $25 = $375 inflows and $40 outflows (no double-count!)
    const annual = await callHandler(annualReport, {
      headers: superHeaders,
      query: { year: '2026' },
    });
    expect(annual.status).toBe(200);
    expect(annual.json.report.totalInflowsCents).toBe(37500);
    expect(annual.json.report.totalOutflowsCents).toBe(4000);
    expect(annual.json.report.netCashFlowCents).toBe(33500);

    // 8. Voiding the straggler payment cascades soft-void to Winter's linked ledger entry!
    const latePayId = straggler.json.doc.dues['p-pt'].payments[0].id;
    const voidRes = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'void_payment', duesId: 'p-pt', paymentId: latePayId, reason: 'wrong player' },
    });
    expect(voidRes.status).toBe(200);

    const winterAfterVoid = await callHandler(seasonGet, {
      headers: superHeaders,
      query: { seasonId: 'winter-26' },
    });
    expect(winterAfterVoid.json.overview.otherCreditsCents).toBe(0);
    expect(winterAfterVoid.json.overview.closingBalanceCents).toBe(1011000);

    // 9. Treasurer (non-super-admin) cannot unlock a closed season; Super Admin can!
    await callHandler(updateClubRoles, {
      method: 'POST',
      headers: superHeaders,
      body: { username: 'captain@gscc.org', clubRoles: ['treasurer'] },
    });
    const treasUnlock = await callHandler(seasonConfig, {
      method: 'POST',
      headers: adminHeaders,
      body: { seasonId: 'summer-26', action: 'unlock_season', reason: 'amend' },
    });
    expect(treasUnlock.status).toBe(403);

    const superUnlock = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'unlock_season', reason: 'audit adjustment' },
    });
    expect(superUnlock.status).toBe(200);
    expect(superUnlock.json.doc.status).toBe('open');
  });

  it('prevents club roles from outliving admin revocation, rejects club roles on members, and validates promote roles strictly', async () => {
    expect(DELETED_FIELDS).toContain('clubRoles');

    // Assigning club roles to a regular member is rejected with 400
    const memberRolesRes = await callHandler(updateClubRoles, {
      method: 'POST',
      headers: superHeaders,
      body: { playerId: 'p-ft', clubRoles: ['treasurer'] },
    });
    expect(memberRolesRes.status).toBe(400);

    // Promoting with unknown clubRoles is rejected with 400 (instead of silently dropping)
    const badPromote = await callHandler(promoteAdminUser, {
      method: 'POST',
      headers: superHeaders,
      body: { playerId: 'p-ft', role: 'admin', clubRoles: ['treasurer', 'bogus_role'] },
    });
    expect(badPromote.status).toBe(400);

    // Grant Treasurer to admin captain@gscc.org -> Finance access works
    expect(
      (
        await callHandler(updateClubRoles, {
          method: 'POST',
          headers: superHeaders,
          body: { username: 'captain@gscc.org', clubRoles: ['president', 'treasurer'] },
        })
      ).status
    ).toBe(200);
    expect((await callHandler(seasonGet, { headers: adminHeaders })).status).toBe(200);

    // Revoke admin access -> clears clubRoles too
    const revokeRes = await callHandler(deleteAdminUser, {
      method: 'DELETE',
      headers: superHeaders,
      body: { username: 'captain@gscc.org' },
    });
    expect(revokeRes.status).toBe(200);

    // Re-promote captain@gscc.org WITHOUT clubRoles -> must NOT silently regain Finance access!
    const rePromote = await callHandler(promoteAdminUser, {
      method: 'POST',
      headers: superHeaders,
      body: { playerId: 'u-admin', role: 'admin' },
    });
    expect(rePromote.status).toBe(200);
    expect((await callHandler(seasonGet, { headers: adminHeaders })).status).toBe(403);
  });

  it('blocks restoring a voided umpiring reimbursement when the same sourceKey was reimbursed again', async () => {
    const first = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'create',
        date: '2026-06-01',
        type: 'debit',
        category: 'umpiring_fees',
        team: 'Tigers',
        description: 'Reimburse A',
        amountCents: 6000,
        settledSourceKeys: ['duty:d1:umpire1'],
      },
    });
    expect(first.status).toBe(200);
    const entryAId = first.json.entry.id;

    // Void A, then reimburse again as B
    expect(
      (
        await callHandler(ledgerSave, {
          method: 'POST',
          headers: superHeaders,
          body: { seasonId: 'summer-26', action: 'void', entryId: entryAId, reason: 'wrong amount' },
        })
      ).status
    ).toBe(200);

    const second = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'create',
        date: '2026-06-02',
        type: 'debit',
        category: 'umpiring_fees',
        team: 'Tigers',
        description: 'Reimburse B',
        amountCents: 6000,
        settledSourceKeys: ['duty:d1:umpire1'],
      },
    });
    expect(second.status).toBe(200);
    const entryBId = second.json.entry.id;

    // Attempting to restore A while B is active must fail with 400!
    const restoreWhileActive = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'restore', entryId: entryAId },
    });
    expect(restoreWhileActive.status).toBe(400);

    // Once B is voided, restoring A succeeds
    expect(
      (
        await callHandler(ledgerSave, {
          method: 'POST',
          headers: superHeaders,
          body: { seasonId: 'summer-26', action: 'void', entryId: entryBId, reason: 'use A instead' },
        })
      ).status
    ).toBe(200);
    const restoreAfterVoid = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'restore', entryId: entryAId },
    });
    expect(restoreAfterVoid.status).toBe(200);
  });

  it('auto-voids and restores the linked closed-season DuesPayment when a late-dues ledger credit is voided/restored', async () => {
    await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'populate_roster', mode: 'active' },
    });
    await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'close_season' },
    });

    // Record late straggler payment for p-pt ($25) on closed Summer 2026 -> routes credit into Winter 2026-27
    const straggler = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'record_payment',
        duesId: 'p-pt',
        amountCents: 2500,
        kind: 'pt_game_fee',
        date: '2026-11-05',
        method: 'zelle',
      },
    });
    expect(straggler.status).toBe(200);
    const ledgerId = straggler.json.doc.dues['p-pt'].payments[0].linkedLedgerEntryId;

    let summerView = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'summer-26' } });
    expect(summerView.json.duesComputed.find((d: any) => d.id === 'p-pt').status).toBe('settled_later');

    // Void the auto-posted credit directly in Winter 2026-27 ledger -> Summer 2026 p-pt reverts to unpaid!
    const voidLedger = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'void', entryId: ledgerId, reason: 'bounced transfer' },
    });
    expect(voidLedger.status).toBe(200);

    summerView = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'summer-26' } });
    expect(summerView.json.duesComputed.find((d: any) => d.id === 'p-pt').status).toBe('unpaid');
    expect(summerView.json.duesComputed.find((d: any) => d.id === 'p-pt').balanceDueCents).toBe(2500);

    // Restoring the ledger credit restores the linked payment back to settled_later!
    const restoreLedger = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'restore', entryId: ledgerId },
    });
    expect(restoreLedger.status).toBe(200);

    summerView = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'summer-26' } });
    expect(summerView.json.duesComputed.find((d: any) => d.id === 'p-pt').status).toBe('settled_later');

    // Editing an auto-posted late-dues credit directly in the Ledger must be refused (400)
    const editLinked = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'update', entryId: ledgerId, amountCents: 1000, description: 'Tampered' },
    });
    expect(editLinked.status).toBe(400);

    // Void original credit -> player pays again (credit #2) -> restoring original credit #1 MUST fail with 400 (no double-count!)
    expect(
      (
        await callHandler(ledgerSave, {
          method: 'POST',
          headers: superHeaders,
          body: { seasonId: 'winter-26', action: 'void', entryId: ledgerId, reason: 'retry' },
        })
      ).status
    ).toBe(200);

    const straggler2 = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'record_payment',
        duesId: 'p-pt',
        amountCents: 2500,
        kind: 'pt_game_fee',
        date: '2026-11-06',
        method: 'zelle',
      },
    });
    expect(straggler2.status).toBe(200);

    const doubleRestore = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'restore', entryId: ledgerId },
    });
    expect(doubleRestore.status).toBe(400);

    // Verify Winter only has 1 live credit ($25) and Summer p-pt only shows $25 credited
    const winterAfter = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'winter-26' } });
    expect(winterAfter.json.overview.otherCreditsCents).toBe(2500);
    summerView = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'summer-26' } });
    expect(summerView.json.duesComputed.find((d: any) => d.id === 'p-pt').settledLaterCents).toBe(2500);

    // Close Winter 2026-27 as well -> voiding Summer's straggler payment must now be refused (400) so closed Winter ledger stays immutable
    expect(
      (
        await callHandler(seasonConfig, {
          method: 'POST',
          headers: superHeaders,
          body: { seasonId: 'winter-26', action: 'close_season' },
        })
      ).status
    ).toBe(200);
    const pay2Id = straggler2.json.doc.dues['p-pt'].payments.find((p: any) => !p.voidedAt).id;
    const voidAfterTargetClosed = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'void_payment', duesId: 'p-pt', paymentId: pay2Id, reason: 'too late' },
    });
    expect(voidAfterTargetClosed.status).toBe(400);
  });

  it('blocks clubRoles privilege escalation via players-update, gates suspended admins in auth-check, and rejects bogus previousSeasonId', async () => {
    // Give u-super a second admin who is Treasurer so we can verify plain admin cannot wipe Treasurer roles
    const rawPlayers = JSON.parse(getBucket('players').get('players-all')!.raw);
    rawPlayers.push({
      id: 'u-treas',
      firstName: 'Real',
      lastName: 'Treasurer',
      email: 'treas@gscc.org',
      role_auth: 'admin',
      registrationStatus: 'approved',
      isActive: true,
      clubRoles: ['treasurer'],
    });
    rawPlayers.push({
      id: 'u-susp-treas',
      firstName: 'Suspended',
      lastName: 'Treasurer',
      email: 'susptreas@gscc.org',
      role_auth: 'admin',
      registrationStatus: 'suspended',
      isActive: false,
      clubRoles: ['treasurer'],
    });
    getBucket('players').set('players-all', { raw: JSON.stringify(rawPlayers), etag: 'e-extra' });
    _resetAdminAuthCache();

    // 1. Plain admin tries to grant themselves treasurer via players-update -> stripped, Finance stays 403!
    const selfEsc = await callHandler(playersUpdate, {
      method: 'PUT',
      headers: adminHeaders,
      body: { id: 'u-admin', clubRoles: ['treasurer'] },
    });
    expect(selfEsc.status).toBe(200);
    expect(selfEsc.json.data.clubRoles || []).toEqual([]);
    _resetAdminAuthCache();
    expect((await callHandler(seasonGet, { headers: adminHeaders })).status).toBe(403);

    // 2. Plain admin tries to strip the real Treasurer's clubRoles -> preserved!
    const wipeTreas = await callHandler(playersUpdate, {
      method: 'PUT',
      headers: adminHeaders,
      body: { id: 'u-treas', clubRoles: [] },
    });
    expect(wipeTreas.status).toBe(200);
    expect(wipeTreas.json.data.clubRoles).toEqual(['treasurer']);

    // 3. Plain admin tries to inject bogus clubRoles onto a member -> ignored!
    const memberInject = await callHandler(playersUpdate, {
      method: 'PUT',
      headers: adminHeaders,
      body: { id: 'p-ft', clubRoles: ['treasurer', 'bogus'] },
    });
    expect(memberInject.status).toBe(200);
    expect(memberInject.json.data.clubRoles).toBeUndefined();

    // 4. auth-check returns canAccessFinance: false for a suspended admin holding treasurer role
    const suspCheck = await callHandler(authCheck, {
      method: 'GET',
      headers: cookie('u-susp-treas', 'susptreas@gscc.org', 'admin'),
    });
    expect(suspCheck.status).toBe(200);
    expect(suspCheck.json.user.canAccessFinance).toBe(false);
    expect(suspCheck.json.user.isTreasurer).toBe(false);

    // 5. Bogus previousSeasonId on update_chain is rejected with 400
    const badPrev = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'update_chain', previousSeasonId: 'nonexistent-season' },
    });
    expect(badPrev.status).toBe(400);
  });
});

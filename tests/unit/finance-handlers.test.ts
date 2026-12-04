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

    // 4. auth-check rejects suspended admin with 401 (blocking SSR admin shells) and caps effective role_auth to token role
    const suspCheck = await callHandler(authCheck, {
      method: 'GET',
      headers: cookie('u-susp-treas', 'susptreas@gscc.org', 'admin'),
    });
    expect(suspCheck.status).toBe(401);
    expect(suspCheck.json.authenticated).toBe(false);

    // If u-super holds an older 'admin' session token, auth-check returns effective role_auth = 'admin', not 'super_admin'
    const cappedRoleCheck = await callHandler(authCheck, {
      method: 'GET',
      headers: cookie('u-super', 'super@gscc.org', 'admin'),
    });
    expect(cappedRoleCheck.status).toBe(200);
    expect(cappedRoleCheck.json.user.role_auth).toBe('admin');

    // Plain admin cannot call admin-users-update-club-roles (403)
    const plainClubRoles = await callHandler(updateClubRoles, {
      method: 'POST',
      headers: adminHeaders,
      body: { username: 'captain@gscc.org', clubRoles: ['treasurer'] },
    });
    expect(plainClubRoles.status).toBe(403);

    // 5. Bogus previousSeasonId on update_chain is rejected with 400
    const badPrev = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'update_chain', previousSeasonId: 'nonexistent-season' },
    });
    expect(badPrev.status).toBe(400);
  });

  it('deduplicates bulk_mark_paid IDs, disambiguates unlinked guest slugs, accumulates multi-row CSV partial payments, and prunes orphaned per_team budget keys on clone', async () => {
    // 1. Add two unlinked guests with the exact same name -> disambiguated IDs (no overwrite!)
    const g1 = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'upsert_dues', playerName: 'Alex Kumar', tier: 'full_time', expectedFeeCents: 25000 },
    });
    const g2 = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'upsert_dues', playerName: 'Alex Kumar', tier: 'concession', expectedFeeCents: 15000 },
    });
    expect(g1.status).toBe(200);
    expect(g2.status).toBe(200);
    expect(Object.keys(g2.json.doc.dues)).toEqual(['import-alex-kumar', 'import-alex-kumar-2']);

    // 2. Import Dues CSV with two partial payments for p-ft ($100 + $150) AND two unlinked "Dhruv Patel" rows
    const csvImport = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'import_csv',
        defaultDate: '2026-04-10',
        rows: [
          { playerId: 'p-ft', playerName: 'Full Timer', tier: 'full_time', expectedFeeCents: 25000, amountPaidCents: 10000, method: 'zelle', comments: 'Installment 1' },
          { playerId: 'p-ft', playerName: 'Full Timer', tier: 'full_time', expectedFeeCents: 25000, amountPaidCents: 15000, method: 'zelle', comments: 'Installment 2' },
          { playerId: null, playerName: 'Dhruv Patel', tier: 'full_time', expectedFeeCents: 25000, amountPaidCents: 25000, method: 'zelle' },
          { playerId: null, playerName: 'Dhruv Patel', tier: 'part_time', expectedFeeCents: 0, amountPaidCents: 2500, method: 'cash' },
        ],
      },
    });
    expect(csvImport.status).toBe(200);
    expect(csvImport.json.doc.dues['p-ft'].payments).toHaveLength(2);
    expect(csvImport.json.doc.dues['import-dhruv-patel']).toBeDefined();
    expect(csvImport.json.doc.dues['import-dhruv-patel-2']).toBeDefined();

    // 3. bulk_mark_paid with duplicate IDs on closed season -> charges once and creates exactly 1 linked ledger row per player
    await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'close_season' },
    });
    const bulkClosed = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'bulk_mark_paid',
        duesIds: ['import-alex-kumar', 'import-alex-kumar', 'import-alex-kumar-2'],
        date: '2026-11-10',
        method: 'zelle',
      },
    });
    expect(bulkClosed.status).toBe(200);
    expect(bulkClosed.json.recordedCount).toBe(2);
    expect(bulkClosed.json.doc.dues['import-alex-kumar'].payments).toHaveLength(1);

    const winterView = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'winter-26' } });
    expect(winterView.json.doc.ledger).toHaveLength(2);
    expect(winterView.json.overview.otherCreditsCents).toBe(40000); // $250 + $150, not $650!

    // 4. per_team budget clone prunes orphaned team names from a season with different teams
    const seasonsList: Season[] = JSON.parse(getBucket('seasons').get('seasons-list')!.raw);
    seasonsList.push({
      id: 'spring-27',
      name: 'Spring 2027',
      startDate: '2027-04-01',
      endDate: '2027-06-30',
      isActive: false,
      teams: [{ teamName: 'Tigers', division: 'T20' }], // 'Bulls' was retired!
      createdAt: '2027-03-01T00:00:00Z',
      createdBy: 'super@gscc.org',
    });
    getBucket('seasons').set('seasons-list', { raw: JSON.stringify(seasonsList), etag: 'e-s3' });

    const savePerTeam = await callHandler(budgetSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'winter-26',
        action: 'save',
        items: [
          {
            id: 'pt-item',
            category: 'ground_fees',
            description: 'Ground split',
            qty: 1,
            unitPriceCents: 0,
            allocationMode: 'per_team',
            teamAmountsCents: { Tigers: 120000, Bulls: 80000 },
          },
        ],
        expectedSponsorshipCents: 10000,
        carryForwardOffsetCents: 0,
      },
    });
    expect(savePerTeam.status).toBe(200);

    const cloneSpring = await callHandler(budgetSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'spring-27', action: 'clone', sourceSeasonId: 'winter-26' },
    });
    expect(cloneSpring.status).toBe(200);
    expect(cloneSpring.json.prunedOrphanedTeams).toBe(true);
    expect(cloneSpring.json.doc.budget.items[0].teamAmountsCents).toEqual({ Tigers: 120000 });

    const springView = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'spring-27' } });
    expect(springView.json.budgetComputed.grandTotalCents).toBe(120000); // Zero phantom Bulls $800!
  });

  it('lets the first finance season close when its linked previous season has no finance record', async () => {
    // winter-26 defaults to previousSeasonId summer-26, which has never had finance data
    const credit = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'create', type: 'credit', category: 'sponsorship', description: 'Sponsor', amountCents: 10000, date: '2026-11-01' },
    });
    expect(credit.status).toBe(200);
    expect(credit.json.doc.previousSeasonId).toBe('summer-26');

    const close = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'close_season' },
    });
    expect(close.status).toBe(200);
    expect(close.json.doc.status).toBe('closed');
    expect(close.json.doc.lockedOpeningBalanceCents).toBe(0);
    expect(close.json.doc.closedClosingBalanceCents).toBe(10000);
  });

  it('enforces predecessor-closed invariant on close_season, rolls back cross-season failures, prevents concurrent restore double-credits, and falls back to seasons-index', async () => {
    // Verify BofA checkpoint works (this also gives summer-26 an OPEN finance record)
    const bofaRes = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'verify_bofa', balanceCents: 50000, verifiedDate: '2026-08-01', note: 'Aug stmt' },
    });
    expect(bofaRes.status).toBe(200);
    expect(bofaRes.json.doc.bofaVerified.balanceCents).toBe(50000);

    // 1. Link winter-26 -> summer-26 while summer-26 is still OPEN -> closing winter-26 must fail with 400!
    await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'update_chain', previousSeasonId: 'summer-26' },
    });
    const prematureClose = await callHandler(seasonConfig, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'close_season' },
    });
    expect(prematureClose.status).toBe(400);
    expect(prematureClose.json.error).toMatch(/still open/i);

    // Populate & close summer-26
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

    // 2. Post two voided straggler credits ($25 each) for p-pt ($25 total owed in summer-26),
    //    then fire two CONCURRENT restore requests -> only ONE may succeed; the loser rolls back!
    const p1 = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'record_payment', duesId: 'p-pt', amountCents: 2500, kind: 'pt_game_fee', date: '2026-11-01', method: 'zelle' },
    });
    const l1 = p1.json.doc.dues['p-pt'].payments[0].linkedLedgerEntryId;
    await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'void', entryId: l1, reason: 'void 1' },
    });

    const p2 = await callHandler(duesSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'record_payment', duesId: 'p-pt', amountCents: 2500, kind: 'pt_game_fee', date: '2026-11-02', method: 'zelle' },
    });
    const l2 = p2.json.doc.dues['p-pt'].payments[1].linkedLedgerEntryId;
    await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'void', entryId: l2, reason: 'void 2' },
    });

    const [r1, r2] = await Promise.all([
      callHandler(ledgerSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'winter-26', action: 'restore', entryId: l1 },
      }),
      callHandler(ledgerSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'winter-26', action: 'restore', entryId: l2 },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 400]);

    const winterCheck = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'winter-26' } });
    const activeCredits = winterCheck.json.doc.ledger.filter((e: any) => !e.voidedAt);
    expect(activeCredits).toHaveLength(1);
    expect(winterCheck.json.overview.otherCreditsCents).toBe(2500);

    const summerCheck = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'summer-26' } });
    expect(summerCheck.json.duesComputed.find((d: any) => d.id === 'p-pt').settledLaterCents).toBe(2500);

    // 3. Remove summer-26 from seasons-list (leaving it in finance index) -> voiding the active ledger entry in winter-26
    //    still finds summer-26 via index fallback and cascades the void cleanly!
    const onlyWinter = JSON.parse(getBucket('seasons').get('seasons-list')!.raw).filter((s: Season) => s.id === 'winter-26');
    getBucket('seasons').set('seasons-list', { raw: JSON.stringify(onlyWinter), etag: 'e-only-winter' });

    const activeLedId = activeCredits[0].id;
    const voidWithDeletedSeason = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'winter-26', action: 'void', entryId: activeLedId, reason: 'index fallback test' },
    });
    expect(voidWithDeletedSeason.status).toBe(200);
    const summerDocRaw = JSON.parse(getBucket('finance').get('season-summer-26')!.raw);
    expect(summerDocRaw.dues['p-pt'].payments.every((p: any) => Boolean(p.voidedAt))).toBe(true);
  });

  it('rejects malformed JSON, null array items, Infinity/negative numbers, prototype keys, and cross-type ledger categories with 400', async () => {
    // Malformed JSON -> 400 (never 500) across all 5 POST handlers
    for (const fn of [duesSave, ledgerSave, budgetSave, seasonConfig, updateClubRoles]) {
      const res = await fn(
        {
          httpMethod: 'POST',
          headers: superHeaders,
          queryStringParameters: {},
          body: '{malformed json',
          isBase64Encoded: false,
        } as any,
        {} as any
      );
      expect((res as { statusCode: number }).statusCode).toBe(400);
    }

    // [null] array items and Infinity values -> 400
    expect(
      (await callHandler(budgetSave, { method: 'POST', headers: superHeaders, body: { seasonId: 'summer-26', action: 'save', items: [null] } })).status
    ).toBe(400);
    expect(
      (await callHandler(budgetSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'summer-26', action: 'save', items: [{ description: 'Bad', category: 'balls', qty: 'Infinity', unitPriceCents: 100 }] },
      })).status
    ).toBe(400);
    expect(
      (await callHandler(duesSave, { method: 'POST', headers: superHeaders, body: { seasonId: 'summer-26', action: 'import_csv', rows: [null] } })).status
    ).toBe(400);
    expect(
      (await callHandler(ledgerSave, { method: 'POST', headers: superHeaders, body: { seasonId: 'summer-26', action: 'import_csv', rows: [null] } })).status
    ).toBe(400);

    // Prototype keys ('toString', '__proto__', 'constructor') rejected cleanly with 400
    expect(
      (await callHandler(duesSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'summer-26', action: 'record_payment', duesId: 'toString', amountCents: 5000 },
      })).status
    ).toBe(400);
    expect(
      (await callHandler(duesSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'summer-26', action: 'upsert_dues', id: '__proto__', playerName: 'Proto', tier: 'full_time' },
      })).status
    ).toBe(400);

    // Cross-type category mismatch ('ground_fees' on 'credit') rejected on create, update, and import_csv
    expect(
      (await callHandler(ledgerSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'summer-26', action: 'create', type: 'credit', category: 'ground_fees', description: 'Mismatch', amountCents: 5000 },
      })).status
    ).toBe(400);

    // Valid ledger import_csv + update (with negative unitPriceCents rejected)
    const ledImport = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: {
        seasonId: 'summer-26',
        action: 'import_csv',
        rows: [{ date: '2026-05-01', type: 'debit', category: 'balls', team: 'Tigers', description: 'Match balls', qty: 6, unitPriceCents: 1500, amountCents: 9000, method: 'zelle' }],
      },
    });
    expect(ledImport.status).toBe(200);
    const createdId = ledImport.json.doc.ledger[0].id;

    expect(
      (await callHandler(ledgerSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'summer-26', action: 'update', entryId: createdId, unitPriceCents: -500 },
      })).status
    ).toBe(400);

    // Flipping type from debit -> credit without providing a credit category fails with 400
    expect(
      (await callHandler(ledgerSave, {
        method: 'POST',
        headers: superHeaders,
        body: { seasonId: 'summer-26', action: 'update', entryId: createdId, type: 'credit' },
      })).status
    ).toBe(400);

    // Valid update succeeds and records before/after history
    const validUpdate = await callHandler(ledgerSave, {
      method: 'POST',
      headers: superHeaders,
      body: { seasonId: 'summer-26', action: 'update', entryId: createdId, amountCents: 9500, unitPriceCents: 1583, description: 'Match balls (6-pack)' },
    });
    expect(validUpdate.status).toBe(200);
    expect(validUpdate.json.doc.ledger[0].amountCents).toBe(9500);
    expect(validUpdate.json.doc.ledger[0].history).toHaveLength(2);
  });

  it('rolls back closed-season straggler payment if writing the receiving season ledger fails mid-flight', async () => {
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

    // Simulate winter-26 becoming closed right after the pre-check by intercepting winter-26 after its initial read
    let winterReads = 0;
    const finBucket = getBucket('finance');
    const origGetWithMeta = finBucket.get.bind(finBucket);
    const closedWinterDoc = {
      version: 1,
      seasonId: 'winter-26',
      seasonName: 'Winter 2026-27',
      status: 'closed',
      previousSeasonId: 'summer-26',
      openingBalanceOverrideCents: null,
      lockedOpeningBalanceCents: 0,
      closedClosingBalanceCents: 0,
      bofaVerified: null,
      defaults: { fullTimeFeeCents: 25000, partTimeGameFeeCents: 2500 },
      budget: { items: [], expectedSponsorshipCents: 0, carryForwardOffsetCents: 0 },
      dues: {},
      ledger: [],
      seasonHistory: [],
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
    };
    finBucket.get = ((key: string) => {
      if (key === 'season-winter-26') {
        winterReads++;
        if (winterReads >= 2) {
          return { raw: JSON.stringify(closedWinterDoc), etag: 'etag-closed-race' };
        }
      }
      return origGetWithMeta(key);
    }) as typeof finBucket.get;

    try {
      const racedPay = await callHandler(duesSave, {
        method: 'POST',
        headers: superHeaders,
        body: {
          seasonId: 'summer-26',
          action: 'record_payment',
          duesId: 'p-pt',
          amountCents: 2500,
          kind: 'pt_game_fee',
          date: '2026-11-15',
          method: 'zelle',
        },
      });
      expect(racedPay.status).toBe(400);
    } finally {
      finBucket.get = origGetWithMeta;
    }

    // Verify compensating rollback removed the uncommitted payment from summer-26 so p-pt stays unpaid!
    const summerAfter = await callHandler(seasonGet, { headers: superHeaders, query: { seasonId: 'summer-26' } });
    const ptRec = summerAfter.json.doc.dues['p-pt'];
    expect(ptRec.payments).toHaveLength(0);
    expect(summerAfter.json.duesComputed.find((d: any) => d.id === 'p-pt').status).toBe('unpaid');
  });
});

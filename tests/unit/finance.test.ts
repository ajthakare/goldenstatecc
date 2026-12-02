/**
 * Unit Tests: GSCC Finance V1 pure domain logic + canAccessFinance role gate.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Fixture, Player } from '../../src/types/player';
import type { UmpiringDuty } from '../../src/types/umpiring';
import type { LedgerEntry, PlayerSeasonDues, SeasonFinanceDoc } from '../../src/types/finance';
import {
  buildAnnualCashReport,
  computeBudgetTotals,
  computePendingUmpiring,
  computePlayerDuesSummary,
  computeSeasonOverview,
  createEmptySeasonFinanceDoc,
  exportAnnual501c3Csv,
  exportDuesToCsv,
  exportLedgerToCsv,
  exportSeasonStatementCsv,
  formatCents,
  isValidCategoryForType,
  isValidCreditCategory,
  normalizeFinanceCategory,
  normalizeIsoDate,
  parseDollarsToCents,
  parseDuesCsvPreview,
  parseLedgerCsvPreview,
  resolveOpeningBalance,
  sanitizeCsvCell,
} from '../../src/utils/finance';

// Mock Netlify Blobs for canAccessFinance() checks
let mockPlayers: Partial<Player>[] = [];
let blobReadCount = 0;

vi.mock('@netlify/blobs', () => ({
  getStore: () => ({
    get: async () => {
      blobReadCount++;
      return mockPlayers;
    },
  }),
}));

const { canAccessFinance, _resetAdminAuthCache } = await import('../../netlify/functions/_admin-auth');

describe('Money & date helpers', () => {
  it('parses dollar strings cleanly to integer cents without floating-point drift', () => {
    expect(parseDollarsToCents('250')).toBe(25000);
    expect(parseDollarsToCents('$1,390.50')).toBe(139050);
    expect(parseDollarsToCents(19.99)).toBe(1999);
    expect(parseDollarsToCents('(45.25)')).toBe(-4525);
    expect(parseDollarsToCents('')).toBeNull();
    expect(parseDollarsToCents('abc')).toBeNull();
  });

  it('formats integer cents to USD currency strings', () => {
    expect(formatCents(1905650)).toBe('$19,056.50');
    expect(formatCents(-12500)).toBe('-$125.00');
    expect(formatCents(55800, { signed: true })).toBe('+$558.00');
    expect(formatCents(0, { signed: true })).toBe('$0.00');
  });

  it('normalizes ISO, MM/DD/YYYY, and DD/MM/YYYY dates', () => {
    expect(normalizeIsoDate('2026-10-25')).toBe('2026-10-25');
    expect(normalizeIsoDate('26/10/2026')).toBe('2026-10-26');
    expect(normalizeIsoDate('10/26/2026')).toBe('2026-10-26');
    expect(normalizeIsoDate('', '2026-01-01')).toBe('2026-01-01');
  });
});

describe('Budget matrix & break-even calculator', () => {
  it('computes all_teams equal split, per_team overrides, and FT headcount break-even', () => {
    const teams = ['Tigers', 'Bulls', 'Thunder Cats', 'Bears'];
    const result = computeBudgetTotals(
      {
        items: [
          {
            id: 'reg',
            category: 'league_registration',
            description: 'NCCA Reg',
            qty: 1,
            unitPriceCents: 32500,
            allocationMode: 'all_teams',
          },
          {
            id: 'ground',
            category: 'ground_fees',
            description: 'Grounds',
            qty: 6,
            unitPriceCents: 0,
            allocationMode: 'per_team',
            teamAmountsCents: {
              Tigers: 114000,
              Bulls: 105000,
              'Thunder Cats': 114000,
              Bears: 105000,
            },
          },
        ],
        expectedSponsorshipCents: 100000, // $1,000
        carryForwardOffsetCents: 68000, // $680
      },
      teams,
      [20, 40]
    );

    // Reg: 4 * $325 = $1,300 (130000); Grounds: $4,380 (438000) -> Grand: $5,680 (568000)
    expect(result.grandTotalCents).toBe(568000);
    expect(result.teamTotalsCents.Tigers).toBe(146500);
    expect(result.teamTotalsCents.Bulls).toBe(137500);
    // Net to collect: $5,680 - $1,000 - $680 = $4,000 (400000)
    expect(result.netToCollectCents).toBe(400000);
    expect(result.breakEvenByHeadcount).toEqual([
      { headcount: 20, feePerPlayerCents: 20000 },
      { headcount: 40, feePerPlayerCents: 10000 },
    ]);
  });
});

describe('Player season dues engine', () => {
  const defaults = { fullTimeFeeCents: 25000, partTimeGameFeeCents: 2500 };

  const baseDues = (overrides: Partial<PlayerSeasonDues>): PlayerSeasonDues => ({
    id: 'p1',
    playerId: 'p1',
    playerName: 'Test Player',
    tier: 'full_time',
    expectedFeeCents: 25000,
    rolloverCreditCents: 0,
    ptGameAdjustment: 0,
    payments: [],
    createdAt: '2026-01-01T00:00:00Z',
    createdBy: 'admin',
    updatedAt: '2026-01-01T00:00:00Z',
    updatedBy: 'admin',
    history: [],
    ...overrides,
  });

  it('handles rollover credits + partial payments + voided payments cleanly', () => {
    const rec = baseDues({
      expectedFeeCents: 35000,
      rolloverCreditCents: 25000, // $250 carried over from prior season
      payments: [
        {
          id: 'pay-void',
          amountCents: 10000,
          date: '2026-04-02',
          method: 'zelle',
          kind: 'season_fee',
          voidedAt: '2026-04-03T00:00:00Z',
          voidedBy: 'admin',
          voidReason: 'duplicate',
          createdAt: '2026-04-02T00:00:00Z',
          createdBy: 'admin',
        },
        {
          id: 'pay-real',
          amountCents: 5000,
          date: '2026-04-05',
          method: 'zelle',
          kind: 'season_fee',
          createdAt: '2026-04-05T00:00:00Z',
          createdBy: 'admin',
        },
      ],
    });
    const summary = computePlayerDuesSummary(rec, 0, defaults);
    expect(summary.expectedCents).toBe(35000);
    expect(summary.rolloverCents).toBe(25000);
    expect(summary.cashPaidInSeasonCents).toBe(5000);
    expect(summary.balanceDueCents).toBe(5000);
    expect(summary.status).toBe('partial');
  });

  it('computes Part-Time dues automatically from gamesPlayed + adjustment', () => {
    const rec = baseDues({
      tier: 'part_time',
      expectedFeeCents: 0,
      ptGameAdjustment: -1, // 1 rained-out game waived
    });
    const summary = computePlayerDuesSummary(rec, 5, defaults);
    expect(summary.billablePtGames).toBe(4);
    expect(summary.expectedCents).toBe(10000); // 4 * $25
    expect(summary.balanceDueCents).toBe(10000);
    expect(summary.status).toBe('unpaid');
  });

  it('marks late straggler payments on a closed season as settled_later without altering in-season cash', () => {
    const rec = baseDues({
      expectedFeeCents: 25000,
      payments: [
        {
          id: 'pay-late',
          amountCents: 25000,
          date: '2026-11-15',
          method: 'zelle',
          kind: 'season_fee',
          settledInSeasonId: 'winter-26',
          settledInSeasonName: 'Winter 2026-27',
          linkedLedgerEntryId: 'led-late-1',
          createdAt: '2026-11-15T00:00:00Z',
          createdBy: 'admin',
        },
      ],
    });
    const summary = computePlayerDuesSummary(rec, 0, defaults);
    expect(summary.cashPaidInSeasonCents).toBe(0);
    expect(summary.settledLaterCents).toBe(25000);
    expect(summary.balanceDueCents).toBe(0);
    expect(summary.status).toBe('settled_later');
    expect(summary.settledLaterSeasonNames).toEqual(['Winter 2026-27']);
  });
});

describe('Carry-forward chain, Season P&L, and Event Tag net summaries', () => {
  it('chains carry-forward from closed season snapshot and computes event tag net totals', () => {
    const summer = createEmptySeasonFinanceDoc('s-summer', 'Summer 2026', {
      openingBalanceOverrideCents: 980000,
    });
    summer.status = 'closed';
    summer.lockedOpeningBalanceCents = 980000;
    summer.closedClosingBalanceCents = 1905650; // $19,056.50 frozen

    const winter = createEmptySeasonFinanceDoc('s-winter', 'Winter 2026-27', {
      previousSeasonId: 's-summer',
    });
    winter.dues['p1'] = {
      id: 'p1',
      playerId: 'p1',
      playerName: 'Player One',
      tier: 'full_time',
      expectedFeeCents: 25000,
      rolloverCreditCents: 0,
      ptGameAdjustment: 0,
      payments: [
        {
          id: 'pay1',
          amountCents: 25000,
          date: '2026-10-20',
          method: 'zelle',
          kind: 'season_fee',
          createdAt: '2026-10-20T00:00:00Z',
          createdBy: 'admin',
        },
      ],
      createdAt: '2026-10-20T00:00:00Z',
      createdBy: 'admin',
      updatedAt: '2026-10-20T00:00:00Z',
      updatedBy: 'admin',
      history: [],
    };
    winter.ledger = [
      {
        id: 'l1',
        date: '2026-10-25',
        type: 'debit',
        category: 'anthony_upkeep',
        team: 'All Teams',
        description: 'Anthony upkeep - paid to reza',
        amountCents: 139000,
        method: 'zelle',
        projectTag: 'Anthony Ground',
        createdAt: '2026-10-25T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2026-10-25T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
      {
        id: 'l2',
        date: '2026-10-26',
        type: 'debit',
        category: 'anthony_upkeep',
        team: 'All Teams',
        description: 'Anthony leveling sand',
        amountCents: 105200,
        method: 'zelle',
        projectTag: 'Anthony Ground',
        createdAt: '2026-10-26T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2026-10-26T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
      {
        id: 'l3',
        date: '2026-10-28',
        type: 'credit',
        category: 'ground_sharing',
        team: 'All Teams',
        description: 'Cheetahs 2 teams payment',
        amountCents: 300000,
        method: 'zelle',
        projectTag: 'Anthony Ground',
        createdAt: '2026-10-28T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2026-10-28T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
    ];
    winter.bofaVerified = {
      balanceCents: 1986450, // exact match!
      verifiedDate: '2026-11-28',
      updatedAt: '2026-11-28T00:00:00Z',
      updatedBy: 'admin',
    };

    const allDocs = { 's-summer': summer, 's-winter': winter };
    const overview = computeSeasonOverview(winter, allDocs, ['Tigers', 'Bulls']);
    expect(overview.openingBalanceCents).toBe(1905650);
    expect(overview.openingBalanceSource).toBe('previous_closed');
    expect(overview.seasonDuesCollectedCents).toBe(25000);
    expect(overview.otherCreditsCents).toBe(300000);
    expect(overview.totalExpensesCents).toBe(244200);
    // 19,056.50 + 250 + 3,000 - 2,442 = 19,864.50
    expect(overview.closingBalanceCents).toBe(1986450);
    expect(overview.bofaVarianceCents).toBe(0);

    // Anthony Ground project tag net: +$3,000 - $2,442 = +$558
    expect(overview.projectTags).toEqual([
      {
        tag: 'Anthony Ground',
        creditsCents: 300000,
        debitsCents: 244200,
        netCents: 55800,
        entryCount: 3,
      },
    ]);
  });

  it('guards against circular previousSeasonId links without infinite recursion', () => {
    const a = createEmptySeasonFinanceDoc('a', 'Season A', { previousSeasonId: 'b', openingBalanceOverrideCents: 50000 });
    const b = createEmptySeasonFinanceDoc('b', 'Season B', { previousSeasonId: 'a', openingBalanceOverrideCents: 10000 });
    const res = resolveOpeningBalance(a, { a, b });
    expect(Number.isFinite(res.cents)).toBe(true);
  });
});

describe('Pending umpiring reimbursements (settledSourceKeys)', () => {
  const players = [
    { id: 'u1', firstName: 'Likith', lastName: 'Gowda' },
  ] as Player[];

  const fixtures = [
    {
      id: 'f1',
      seasonId: 's1',
      gameNumber: 'G1',
      date: '2026-05-01',
      team: 'Tigers',
      opponent: 'Royals',
      paidUmpireFee: true,
      umpireFeePaidBy: 'u1',
      umpireFeeAmount: 40,
    },
    {
      id: 'f2',
      seasonId: 's1',
      gameNumber: 'G2',
      date: '2026-05-08',
      team: 'Tigers',
      opponent: 'Kings',
      paidUmpireFee: true,
      umpireFeePaidBy: 'u1',
      umpireFeeAmount: 40,
    },
  ] as Fixture[];

  const duties = [
    {
      id: 'd1',
      seasonId: 's1',
      gameNumber: '101',
      date: '2026-05-10',
      homeTeam: 'Alpha',
      visitorTeam: 'Beta',
      umpiringTeam: 'Bulls',
      umpire1: { externalName: 'External Bob', clubPaid: true, clubPaidAmount: 100 },
    },
  ] as UmpiringDuty[];

  it('groups unsettled fixture match fees and club-paid duties and excludes settledSourceKeys', () => {
    const ledger: LedgerEntry[] = [
      {
        id: 'led-settled',
        date: '2026-05-12',
        type: 'debit',
        category: 'umpiring_fees',
        team: 'Tigers',
        description: 'Reimbursed G1',
        amountCents: 4000,
        method: 'zelle',
        settledSourceKeys: ['fixture:f1'],
        createdAt: '2026-05-12T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2026-05-12T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
      {
        id: 'led-voided',
        date: '2026-05-12',
        type: 'debit',
        category: 'umpiring_fees',
        team: 'Bulls',
        description: 'Voided reimbursement',
        amountCents: 10000,
        method: 'zelle',
        settledSourceKeys: ['duty:d1:umpire1'],
        voidedAt: '2026-05-13T00:00:00Z',
        voidedBy: 'admin',
        voidReason: 'mistake',
        createdAt: '2026-05-12T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2026-05-13T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
    ];

    const pending = computePendingUmpiring(fixtures, duties, ledger, players);
    expect(pending).toHaveLength(2);
    expect(pending[0]).toMatchObject({ payeeName: 'External Bob', totalAmountCents: 10000 });
    expect(pending[1]).toMatchObject({ payeeName: 'Likith Gowda', totalAmountCents: 4000 });
    expect(pending[1].items.map((i) => i.sourceKey)).toEqual(['fixture:f2']);
  });
});

describe('Strict Jan 1 – Dec 31 Cash-Basis 501(c)(3) Annual Report', () => {
  it('excludes rollovers, waivers, voids, other calendar years, and avoids straggler double-counting', () => {
    const summer = createEmptySeasonFinanceDoc('s-summer', 'Summer 2026');
    summer.status = 'closed';
    summer.dues['p1'] = {
      id: 'p1',
      playerId: 'p1',
      playerName: 'Shravan',
      tier: 'full_time',
      expectedFeeCents: 35000,
      rolloverCreditCents: 25000, // Non-cash! Must NOT appear in 2026 cash receipts
      ptGameAdjustment: 0,
      payments: [
        {
          id: 'pay-cash',
          amountCents: 10000,
          date: '2026-05-08',
          method: 'zelle',
          kind: 'season_fee',
          createdAt: '2026-05-08T00:00:00Z',
          createdBy: 'admin',
        },
        {
          id: 'pay-straggler',
          amountCents: 5000,
          date: '2026-11-20',
          method: 'zelle',
          kind: 'season_fee',
          settledInSeasonId: 's-winter', // Cash counted ONLY on winter ledger entry!
          settledInSeasonName: 'Winter 2026-27',
          linkedLedgerEntryId: 'l-strag',
          createdAt: '2026-11-20T00:00:00Z',
          createdBy: 'admin',
        },
      ],
      createdAt: '2026-05-01T00:00:00Z',
      createdBy: 'admin',
      updatedAt: '2026-05-01T00:00:00Z',
      updatedBy: 'admin',
      history: [],
    };

    const winter = createEmptySeasonFinanceDoc('s-winter', 'Winter 2026-27');
    winter.ledger = [
      {
        id: 'l-strag',
        date: '2026-11-20',
        type: 'credit',
        category: 'late_dues_prior_season',
        team: 'All Teams',
        description: 'Late dues settled (Summer 2026) — Shravan',
        amountCents: 5000,
        method: 'zelle',
        createdAt: '2026-11-20T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2026-11-20T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
      {
        id: 'l-2027',
        date: '2027-01-15', // Next calendar year -> excluded from 2026 report
        type: 'debit',
        category: 'ground_fees',
        team: 'Tigers',
        description: 'Jan 2027 ground',
        amountCents: 19000,
        method: 'zelle',
        createdAt: '2027-01-15T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2027-01-15T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
      {
        id: 'l-2026-exp',
        date: '2026-11-24',
        type: 'debit',
        category: 'admin_legal',
        team: 'All Teams',
        description: 'LegalZoom',
        amountCents: 220400,
        method: 'card',
        createdAt: '2026-11-24T00:00:00Z',
        createdBy: 'admin',
        updatedAt: '2026-11-24T00:00:00Z',
        updatedBy: 'admin',
        history: [],
      },
    ];

    const report2026 = buildAnnualCashReport([summer, winter], 2026);
    // Cash inflows in 2026: $100 (pay-cash) + $50 (l-strag) = $150 (NOT $400 or $200)
    expect(report2026.totalInflowsCents).toBe(15000);
    expect(report2026.totalOutflowsCents).toBe(220400);
    expect(report2026.netCashFlowCents).toBe(-205400);
    expect(report2026.transactions).toHaveLength(3);

    const csv = exportAnnual501c3Csv(report2026);
    expect(csv).toContain('LegalZoom');
    expect(csv).not.toContain('Jan 2027 ground');
  });
});

describe('CSV import preview parsers & exporters', () => {
  it('parses Dues CSV with fuzzy player matching, concession & sponsor waivers', () => {
    const players = [
      { id: 'p1', firstName: 'Aarav', lastName: 'Sharma' },
      { id: 'p2', firstName: 'Rohan', lastName: 'Patel' },
    ] as Player[];
    const csv = [
      'Sl. NO,Player Name ,Fees Paid,Amount Collected,Collected By,Full/Part Time,Comments',
      '1,Aarav Sharma ,Yes,150,Zelle,Full Time,Concession limited availability',
      '2,Rohan,Yes,,NA,Full Time,Waived - Sponsor',
      '3,Unmatched Guest,No,,,Part Time,',
      ',,Total,150,,,',
    ].join('\n');

    const { rows } = parseDuesCsvPreview(csv, players, { fullTimeFeeCents: 25000, partTimeGameFeeCents: 2500 });
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ matchedPlayerId: 'p1', tier: 'concession', amountPaidCents: 15000 });
    expect(rows[1]).toMatchObject({ matchedPlayerId: 'p2', tier: 'waived_sponsor', expectedFeeCents: 0 });
    expect(rows[2]).toMatchObject({ matchedPlayerId: null, tier: 'part_time' });
  });

  it('keeps explicit Full Time partial payments as full_time and flags duplicate player names as ambiguous', () => {
    const players = [
      { id: 'r1', firstName: 'Ravi', lastName: 'Kumar' },
      { id: 'd1', firstName: 'Dhruv', lastName: 'Patel' },
      { id: 'd2', firstName: 'Dhruv', lastName: 'Patel' },
    ] as Player[];
    const csv = [
      'Player Name,Full/Part Time,Amount Collected',
      'Ravi Kumar,Full Time,$100',
      'Dhruv Patel,Full Time,$250',
    ].join('\n');

    const { rows, warnings } = parseDuesCsvPreview(csv, players, {
      fullTimeFeeCents: 25000,
      partTimeGameFeeCents: 2500,
    });
    expect(rows).toHaveLength(2);
    // Explicit Full Time + $100 stays full_time with $250 expected (partial), NOT concession
    expect(rows[0]).toMatchObject({
      matchedPlayerId: 'r1',
      matchConfidence: 'exact',
      tier: 'full_time',
      expectedFeeCents: 25000,
      amountPaidCents: 10000,
    });
    // Duplicate Dhruv Patel is flagged ambiguous instead of silently matching the first one
    expect(rows[1]).toMatchObject({
      matchedPlayerId: null,
      matchConfidence: 'ambiguous',
      candidateIds: ['d1', 'd2'],
      tier: 'full_time',
      expectedFeeCents: 25000,
      amountPaidCents: 25000,
    });
    expect(warnings.some((w) => w.includes('Dhruv Patel'))).toBe(true);
  });

  it('parses Ledger CSV with word-boundary category matching and batch DD/MM vs MM/DD detection', () => {
    const csv = [
      'Date,Description of Expense,Category,Team,Qty,Price Per Unit,Debit,Credit,Remarks',
      '26/10/2026,T40 ground fees,t40 ground fees,bears,2,$164.00,$328.00,,2 games',
      '05/10/2026,Zeffy donation receipt,,All Teams,,,,$500.00,',
      '01/11/2026,Sept practice match fees,,All Teams,,,,$180.00,',
      '28/10/2026,Umpire for regular season game,,Tigers,,,$60.00,,',
      '28/10/2026,Partner teams payment,Anthony,All Teams,,, ,$3000.00,250 * 12',
    ].join('\n');

    const res = parseLedgerCsvPreview(csv, ['Tigers', 'Bulls', 'Bears'], '2026-10-01');
    expect(res.rows).toHaveLength(5);
    // Unambiguous 26/10/2026 in the CSV makes 05/10/2026 -> Oct 5 and 01/11/2026 -> Nov 1 consistently!
    expect(res.rows[0]).toMatchObject({ date: '2026-10-26', type: 'debit', category: 'ground_fees', team: 'Bears', amountCents: 32800 });
    expect(res.rows[1]).toMatchObject({ date: '2026-10-05', type: 'credit', category: 'other_credit', amountCents: 50000 });
    expect(res.rows[2]).toMatchObject({ date: '2026-11-01', type: 'credit', category: 'practice_match', amountCents: 18000 });
    expect(res.rows[3]).toMatchObject({ date: '2026-10-28', type: 'debit', category: 'umpiring_fees', amountCents: 6000 });
    expect(res.rows[4]).toMatchObject({ date: '2026-10-28', type: 'credit', category: 'ground_sharing', team: 'All Teams', amountCents: 300000 });
    expect(res.totalDebitsCents).toBe(38800);
    expect(res.totalCreditsCents).toBe(368000);

    // Purely ambiguous dates default to MM/DD/YYYY with a warning, unless dateOrder: 'dmy' is specified
    const ambigCsv = 'Date,Description,Debit\n05/10/2026,Match balls,$50\n01/11/2026,Ground fee,$100';
    const ambigDefault = parseLedgerCsvPreview(ambigCsv, [], '2026-01-01');
    expect(ambigDefault.rows.map((r) => r.date)).toEqual(['2026-05-10', '2026-01-11']);
    expect(ambigDefault.warnings.some((w) => w.includes('MM/DD/YYYY'))).toBe(true);

    const ambigDmy = parseLedgerCsvPreview(ambigCsv, [], '2026-01-01', { dateOrder: 'dmy' });
    expect(ambigDmy.rows.map((r) => r.date)).toEqual(['2026-10-05', '2026-11-01']);

    const doc = createEmptySeasonFinanceDoc('s1', 'Test');
    expect(exportLedgerToCsv(doc, 0)).toBe('');
    expect(exportDuesToCsv(doc, {})).toBe('');
  });

  it('rejects impossible calendar dates in normalizeIsoDate and supports 2-digit slash years', () => {
    expect(normalizeIsoDate('2026-02-31', '2026-01-01')).toBe('2026-01-01');
    expect(normalizeIsoDate('02/31/2026', '2026-01-01')).toBe('2026-01-01');
    expect(normalizeIsoDate('2024-02-29', '2026-01-01')).toBe('2024-02-29'); // leap year valid
    expect(normalizeIsoDate('2026-02-29', '2026-01-01')).toBe('2026-01-01'); // non-leap invalid
    expect(normalizeIsoDate('26/10/26', '2026-01-01')).toBe('2026-10-26');
    expect(normalizeIsoDate('Oct 26, 2026', '2026-01-01')).toBe('2026-10-26');
  });

  it('treats negative Amount rows as debits unless Type=Credit, warns on dual Debit+Credit, and avoids 1-char team false positives', () => {
    const bankCsv = [
      'Date,Description,Type,Team,Amount',
      '2026-10-01,Ground rental,,t,-150.00',
      '2026-10-02,Balls purchase,Debit,Tigers,-85.50',
      '2026-10-03,Sponsor check,Credit,All Teams,500.00',
      '2026-10-04,Sponsor adjustment,Credit,Bulls,-100.00',
    ].join('\n');
    const parsed = parseLedgerCsvPreview(bankCsv, ['Tigers', 'Bulls'], '2026-10-01');
    expect(parsed.rows).toHaveLength(4);
    expect(parsed.rows[0]).toMatchObject({ type: 'debit', amountCents: 15000, team: 't' });
    expect(parsed.rows[1]).toMatchObject({ type: 'debit', amountCents: 8550, team: 'Tigers' });
    expect(parsed.rows[2]).toMatchObject({ type: 'credit', amountCents: 50000, category: 'sponsorship' });
    expect(parsed.rows[3]).toMatchObject({ type: 'credit', amountCents: 10000, category: 'sponsorship' });
    expect(parsed.warnings.some((w) => w.includes('Negative Amount'))).toBe(true);

    const dualCsv = 'Date,Description,Debit,Credit\n2026-10-05,Ambiguous row,$40.00,$90.00';
    const dualParsed = parseLedgerCsvPreview(dualCsv, [], '2026-10-01');
    expect(dualParsed.rows[0]).toMatchObject({ type: 'credit', amountCents: 9000 });
    expect(dualParsed.warnings.some((w) => w.includes('both Credit'))).toBe(true);
  });

  it('sanitizes CSV formula injection across all 4 exporters while preserving negative numbers', () => {
    expect(sanitizeCsvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(sanitizeCsvCell('+cmd|calc')).toBe("'+cmd|calc");
    expect(sanitizeCsvCell('-1+1')).toBe("'-1+1");
    expect(sanitizeCsvCell('@IMPORTXML()')).toBe("'@IMPORTXML()");
    expect(sanitizeCsvCell('-125.00')).toBe('-125.00');
    expect(sanitizeCsvCell('250.00')).toBe('250.00');

    const doc = createEmptySeasonFinanceDoc('s-csv', '=EvilSeason', { openingBalanceOverrideCents: -12500 });
    doc.dues['p1'] = {
      id: 'p1',
      playerName: '=HYPERLINK("http://evil")',
      tier: 'full_time',
      expectedFeeCents: 25000,
      rolloverCreditCents: 0,
      ptGameAdjustment: 0,
      notes: '@evil-note',
      payments: [],
      createdAt: '2026-01-01T00:00:00Z',
      createdBy: 'admin',
      updatedAt: '2026-01-01T00:00:00Z',
      updatedBy: 'admin',
      history: [],
    };
    doc.ledger.push({
      id: 'l1',
      date: '2026-02-01',
      type: 'debit',
      category: 'balls',
      team: '+EvilTeam',
      description: '=1+1',
      counterparty: '-cmd|calc',
      amountCents: 5000,
      method: 'zelle',
      remarks: '\t=evil',
      createdAt: '2026-02-01T00:00:00Z',
      createdBy: 'admin',
      updatedAt: '2026-02-01T00:00:00Z',
      updatedBy: 'admin',
      history: [],
    });

    const ledgerCsv = exportLedgerToCsv(doc, -12500);
    expect(ledgerCsv).toContain("'=1+1");
    expect(ledgerCsv).toContain("'+EvilTeam");
    expect(ledgerCsv).toContain("'-cmd|calc");
    expect(ledgerCsv).toContain(',-175.00,'); // Running BofA balance (-125 - 50 = -175.00) stays numeric!

    const duesCsv = exportDuesToCsv(doc, {});
    expect(duesCsv).toContain("'=HYPERLINK");
    expect(duesCsv).toContain("'@evil-note");

    const overview = computeSeasonOverview(doc, { 's-csv': doc }, ['Tigers']);
    const stmtCsv = exportSeasonStatementCsv(doc, overview);
    expect(stmtCsv).toContain("'=EvilSeason");
    expect(stmtCsv).toContain(',-125.00,');

    const annual = buildAnnualCashReport([doc], 2026);
    const annualCsv = exportAnnual501c3Csv(annual);
    expect(annualCsv).toContain("'=1+1");
    expect(annualCsv).toContain("'=EvilSeason");

    expect(isValidCreditCategory('sponsorship')).toBe(true);
    expect(isValidCreditCategory('ground_fees')).toBe(false);
    expect(isValidCategoryForType('ground_fees', 'credit')).toBe(false);
    expect(normalizeFinanceCategory('ground_fees', 'credit')).toBe('other_credit');
  });
});

describe('canAccessFinance role gate', () => {
  beforeEach(() => {
    _resetAdminAuthCache();
    blobReadCount = 0;
    mockPlayers = [
      { id: 'sa', role_auth: 'super_admin', registrationStatus: 'approved', clubRoles: [] },
      { id: 'tr', role_auth: 'admin', registrationStatus: 'approved', clubRoles: ['treasurer', 'bod'] },
      { id: 'gen', role_auth: 'admin', registrationStatus: 'approved', clubRoles: ['social_media'] },
      { id: 'susp', role_auth: 'admin', registrationStatus: 'suspended', clubRoles: ['treasurer'] },
      { id: 'del', role_auth: 'super_admin', registrationStatus: 'approved', accountDeletedAt: '2026-01-01T00:00:00Z', clubRoles: ['treasurer'] },
    ];
  });

  it('rejects null and member sessions BEFORE touching Netlify Blobs', async () => {
    expect(await canAccessFinance(null)).toBe(false);
    expect(await canAccessFinance({ userId: 'm1', email: 'm@x.com', role: 'member' })).toBe(false);
    expect(blobReadCount).toBe(0);
  });

  it('allows super_admin and active admin with treasurer club role; rejects general, suspended, or deleted admins', async () => {
    expect(await canAccessFinance({ userId: 'sa', email: 'sa@x.com', role: 'super_admin' })).toBe(true);
    expect(await canAccessFinance({ userId: 'tr', email: 'tr@x.com', role: 'admin' })).toBe(true);
    expect(await canAccessFinance({ userId: 'gen', email: 'gen@x.com', role: 'admin' })).toBe(false);
    expect(await canAccessFinance({ userId: 'susp', email: 'susp@x.com', role: 'admin' })).toBe(false);
    expect(await canAccessFinance({ userId: 'del', email: 'del@x.com', role: 'super_admin' })).toBe(false);
  });
});

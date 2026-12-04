/**
 * Pure domain logic for GSCC Finance V1.
 *
 * Zero side effects, zero Blobs I/O — shared by Netlify functions, Astro pages,
 * and Vitest unit tests. All monetary math uses integer cents.
 */
import Papa from 'papaparse';
import type { Fixture, Player } from '../types/player';
import type { UmpiringDuty, UmpireSlot } from '../types/umpiring';
import {
  ALL_FINANCE_CATEGORIES,
  CREDIT_CATEGORIES,
  DEBIT_CATEGORIES,
  FINANCE_CATEGORY_LABELS,
  PAYMENT_METHODS,
  type AnnualCashReport,
  type AnnualCashTransactionRow,
  type BudgetLineItem,
  type CategorySummaryRow,
  type CreditCategory,
  type DebitCategory,
  type DuesTier,
  type FinanceCategory,
  type LedgerEntry,
  type PaymentMethod,
  type PendingUmpiringGroup,
  type PendingUmpiringItem,
  type PlayerDuesComputed,
  type PlayerDuesStatus,
  type PlayerSeasonDues,
  type ProjectTagSummary,
  type SeasonBudget,
  type SeasonFeeDefaults,
  type SeasonFinanceDoc,
  type SeasonOverviewComputed,
  type TeamBudgetActualRow,
} from '../types/finance';

export const FINANCE_STORE = 'finance';
export const FINANCE_INDEX_KEY = 'seasons-index';
export const financeSeasonKey = (seasonId: string) => `season-${seasonId}`;

// ============================================================================
// Money Helpers (Integer Cents)
// ============================================================================

/** Parse user/CSV dollar input (e.g. "$1,390.50", "250", 190.5) to integer cents, or null if invalid/empty. */
export function parseDollarsToCents(input: unknown): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    return Math.round(input * 100);
  }
  const raw = String(input).trim();
  if (!raw) return null;
  // Support accounting parentheses like "(125.00)"
  const negParens = /^\((.+)\)$/.exec(raw);
  const cleaned = (negParens ? `-${negParens[1]}` : raw).replace(/[$,\s]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

/** Format integer cents to USD currency string (e.g. "$1,250.00" or "-$45.50"). */
export function formatCents(cents: number, opts: { signed?: boolean } = {}): string {
  const safe = Number.isFinite(cents) ? Math.round(cents) : 0;
  const abs = Math.abs(safe) / 100;
  const formatted = abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (safe < 0) return `-$${formatted}`;
  if (opts.signed && safe > 0) return `+$${formatted}`;
  return `$${formatted}`;
}

/** Format integer cents as plain numeric dollars string for form inputs / CSV (e.g. "250.00"). */
export function centsToFixedDollars(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.round(cents) : 0;
  return (safe / 100).toFixed(2);
}

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Normalize a date string (YYYY-MM-DD, MM/DD/YYYY, DD/MM/YYYY, MM/DD/YY) to ISO YYYY-MM-DD if valid.
 * Validates real calendar day-of-month (rejecting e.g. 2026-02-31) and avoids local-TZ day drift.
 * Unambiguous slash dates (day > 12) always parse accurately regardless of `dateOrder`.
 * Ambiguous slash dates (both parts <= 12) follow `opts.dateOrder` (defaults to `'mdy'` US order;
 * `parseLedgerCsvPreview` auto-detects `'dmy'` across a CSV when any row contains `DD/MM/YYYY` with DD > 12).
 */
export function normalizeIsoDate(
  input: unknown,
  fallback?: string,
  opts: { dateOrder?: 'mdy' | 'dmy' } = {}
): string {
  const raw = String(input ?? '').trim();
  if (!raw) return fallback || '';

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    return isValidCalendarYmd(y, m, d) ? raw : fallback || '';
  }

  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    const rawYear = Number(slash[3]);
    const y = slash[3].length === 2 ? 2000 + rawYear : rawYear;
    let month: number;
    let day: number;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      month = a;
      day = b;
    } else if (opts.dateOrder === 'dmy') {
      day = a;
      month = b;
    } else {
      month = a;
      day = b;
    }
    if (isValidCalendarYmd(y, month, day)) {
      return `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return fallback || '';
  }

  // Reject malformed numeric-only slash/dash strings so `new Date("2026-02-31")` cannot roll into March
  if (/^[\d/\-.]+$/.test(raw)) {
    return fallback || '';
  }

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const hasExplicitTz = /Z|[+-]\d{2}:?\d{2}$/i.test(raw);
    const y = hasExplicitTz ? parsed.getUTCFullYear() : parsed.getFullYear();
    const m = (hasExplicitTz ? parsed.getUTCMonth() : parsed.getMonth()) + 1;
    const d = hasExplicitTz ? parsed.getUTCDate() : parsed.getDate();
    if (isValidCalendarYmd(y, m, d)) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return fallback || '';
}

// ============================================================================
// Factory & Empty Document Helpers
// ============================================================================

export function createEmptySeasonFinanceDoc(
  seasonId: string,
  seasonName: string,
  opts: {
    previousSeasonId?: string | null;
    openingBalanceOverrideCents?: number | null;
    defaults?: Partial<SeasonFeeDefaults>;
    now?: string;
  } = {}
): SeasonFinanceDoc {
  const now = opts.now || new Date().toISOString();
  return {
    version: 1,
    seasonId,
    seasonName,
    status: 'open',
    previousSeasonId: opts.previousSeasonId ?? null,
    openingBalanceOverrideCents: opts.openingBalanceOverrideCents ?? null,
    lockedOpeningBalanceCents: null,
    closedClosingBalanceCents: null,
    bofaVerified: null,
    defaults: {
      fullTimeFeeCents: opts.defaults?.fullTimeFeeCents ?? 25000,
      partTimeGameFeeCents: opts.defaults?.partTimeGameFeeCents ?? 2500,
    },
    budget: {
      items: [],
      expectedSponsorshipCents: 0,
      carryForwardOffsetCents: 0,
    },
    dues: {},
    ledger: [],
    seasonHistory: [],
    createdAt: now,
    updatedAt: now,
  };
}

// ============================================================================
// Budget Matrix & Break-Even Calculator
// ============================================================================

export interface BudgetComputed {
  itemTotalsCents: Record<string, number>;
  teamTotalsCents: Record<string, number>;
  byCategoryCents: Record<string, number>;
  grandTotalCents: number;
  netToCollectCents: number;
  breakEvenByHeadcount: Array<{ headcount: number; feePerPlayerCents: number }>;
}

export const DEFAULT_BREAKEVEN_HEADCOUNTS = [30, 35, 40, 45, 50] as const;

export function computeBudgetItemTeamAmount(
  item: BudgetLineItem,
  teamName: string
): number {
  if (item.allocationMode === 'per_team') {
    return Math.round(item.teamAmountsCents?.[teamName] || 0);
  }
  return Math.round((item.qty || 0) * (item.unitPriceCents || 0));
}

export function computeBudgetTotals(
  budget: SeasonBudget,
  teams: string[],
  headcounts: readonly number[] = DEFAULT_BREAKEVEN_HEADCOUNTS
): BudgetComputed {
  const teamList = teams.length > 0 ? teams : ['All Teams'];
  const teamTotalsCents: Record<string, number> = {};
  for (const t of teamList) teamTotalsCents[t] = 0;

  const itemTotalsCents: Record<string, number> = {};
  const byCategoryCents: Record<string, number> = {};
  let grandTotalCents = 0;

  for (const item of budget.items || []) {
    let rowTotal = 0;
    for (const t of teamList) {
      const amt = computeBudgetItemTeamAmount(item, t);
      teamTotalsCents[t] = (teamTotalsCents[t] || 0) + amt;
      rowTotal += amt;
    }
    // Include any extra team keys in per_team mode that aren't in teamList (e.g. renamed team)
    if (item.allocationMode === 'per_team' && item.teamAmountsCents) {
      for (const [t, amt] of Object.entries(item.teamAmountsCents)) {
        if (!teamList.includes(t) && amt) {
          const rounded = Math.round(amt);
          teamTotalsCents[t] = (teamTotalsCents[t] || 0) + rounded;
          rowTotal += rounded;
        }
      }
    }
    itemTotalsCents[item.id] = rowTotal;
    byCategoryCents[item.category] = (byCategoryCents[item.category] || 0) + rowTotal;
    grandTotalCents += rowTotal;
  }

  const netToCollectCents = Math.max(
    0,
    grandTotalCents -
      Math.round(budget.expectedSponsorshipCents || 0) -
      Math.round(budget.carryForwardOffsetCents || 0)
  );

  const breakEvenByHeadcount = headcounts.map((headcount) => ({
    headcount,
    feePerPlayerCents: headcount > 0 ? Math.ceil(netToCollectCents / headcount) : 0,
  }));

  return {
    itemTotalsCents,
    teamTotalsCents,
    byCategoryCents,
    grandTotalCents,
    netToCollectCents,
    breakEvenByHeadcount,
  };
}

// ============================================================================
// Player Season Dues Computation
// ============================================================================

export function computePlayerDuesSummary(
  dues: PlayerSeasonDues,
  gamesPlayed: number,
  defaults: SeasonFeeDefaults
): PlayerDuesComputed {
  const activePayments = (dues.payments || []).filter((p) => !p.voidedAt);
  let cashPaidInSeasonCents = 0;
  let settledLaterCents = 0;
  const settledLaterSeasonSet = new Set<string>();

  for (const p of activePayments) {
    const amt = Math.round(p.amountCents || 0);
    if (p.settledInSeasonId) {
      settledLaterCents += amt;
      if (p.settledInSeasonName) settledLaterSeasonSet.add(p.settledInSeasonName);
      else settledLaterSeasonSet.add(p.settledInSeasonId);
    } else {
      cashPaidInSeasonCents += amt;
    }
  }

  const rolloverCents = Math.round(dues.rolloverCreditCents || 0);
  const ptRateCents =
    dues.ptRateOverrideCents !== null && dues.ptRateOverrideCents !== undefined
      ? Math.round(dues.ptRateOverrideCents)
      : Math.round(defaults.partTimeGameFeeCents || 0);
  const billablePtGames = Math.max(0, Math.round((gamesPlayed || 0) + (dues.ptGameAdjustment || 0)));

  let expectedCents = 0;
  if (dues.tier === 'full_time' || dues.tier === 'concession') {
    expectedCents = Math.max(0, Math.round(dues.expectedFeeCents || 0));
  } else if (dues.tier === 'part_time') {
    expectedCents = billablePtGames * ptRateCents;
  } else {
    expectedCents = 0;
  }

  const totalCreditedCents = cashPaidInSeasonCents + settledLaterCents + rolloverCents;
  const balanceDueCents = Math.max(0, expectedCents - totalCreditedCents);

  let status: PlayerDuesStatus;
  if (dues.tier === 'waived_sponsor' || dues.tier === 'waived_student') {
    status = 'waived';
  } else if (dues.tier === 'not_playing') {
    status = 'not_playing';
  } else if (balanceDueCents === 0) {
    status = settledLaterCents > 0 && cashPaidInSeasonCents + rolloverCents < expectedCents
      ? 'settled_later'
      : 'paid';
  } else if (totalCreditedCents > 0) {
    status = 'partial';
  } else {
    status = 'unpaid';
  }

  return {
    id: dues.id,
    playerId: dues.playerId,
    playerName: dues.playerName,
    teamHint: dues.teamHint,
    tier: dues.tier,
    gamesPlayed: gamesPlayed || 0,
    billablePtGames,
    ptRateCents,
    expectedCents,
    rolloverCents,
    cashPaidInSeasonCents,
    settledLaterCents,
    settledLaterSeasonNames: [...settledLaterSeasonSet],
    totalCreditedCents,
    balanceDueCents,
    status,
  };
}

// ============================================================================
// Season P&L, Carry-Forward Chain & Budget vs. Actual
// ============================================================================

/** Compute cash totals directly inside one SeasonFinanceDoc (without opening balance). */
export function computeSeasonCashFlow(doc: SeasonFinanceDoc): {
  seasonDuesCollectedCents: number;
  ptDuesCollectedCents: number;
  otherCreditsCents: number;
  totalExpensesCents: number;
  netFlowCents: number;
} {
  let seasonDuesCollectedCents = 0;
  let ptDuesCollectedCents = 0;

  for (const dues of Object.values(doc.dues || {})) {
    for (const p of dues.payments || []) {
      if (p.voidedAt || p.settledInSeasonId) continue;
      const amt = Math.round(p.amountCents || 0);
      if (p.kind === 'pt_game_fee' || dues.tier === 'part_time') {
        ptDuesCollectedCents += amt;
      } else {
        seasonDuesCollectedCents += amt;
      }
    }
  }

  let otherCreditsCents = 0;
  let totalExpensesCents = 0;
  for (const entry of doc.ledger || []) {
    if (entry.voidedAt) continue;
    const amt = Math.round(entry.amountCents || 0);
    if (entry.type === 'credit') {
      if (entry.category === 'pt_game_dues') {
        ptDuesCollectedCents += amt;
      } else {
        otherCreditsCents += amt;
      }
    } else {
      totalExpensesCents += amt;
    }
  }

  const netFlowCents =
    seasonDuesCollectedCents + ptDuesCollectedCents + otherCreditsCents - totalExpensesCents;

  return {
    seasonDuesCollectedCents,
    ptDuesCollectedCents,
    otherCreditsCents,
    totalExpensesCents,
    netFlowCents,
  };
}

/**
 * Resolve a season's Opening Carry-Forward Balance by walking `previousSeasonId`.
 * Cycle-safe: if a cycle exists, falls back cleanly to override or 0.
 */
export function resolveOpeningBalance(
  doc: SeasonFinanceDoc,
  allDocsById: Record<string, SeasonFinanceDoc>,
  visited: Set<string> = new Set()
): { cents: number; source: SeasonOverviewComputed['openingBalanceSource'] } {
  const prevDoc = doc.previousSeasonId ? allDocsById[doc.previousSeasonId] : undefined;
  if (
    doc.lockedOpeningBalanceCents !== null &&
    doc.lockedOpeningBalanceCents !== undefined &&
    (doc.status === 'closed' || prevDoc?.status === 'closed')
  ) {
    return { cents: Math.round(doc.lockedOpeningBalanceCents), source: 'previous_closed' };
  }

  if (doc.previousSeasonId && !visited.has(doc.previousSeasonId)) {
    const prev = prevDoc;
    if (prev) {
      if (
        prev.status === 'closed' &&
        prev.closedClosingBalanceCents !== null &&
        prev.closedClosingBalanceCents !== undefined
      ) {
        return { cents: Math.round(prev.closedClosingBalanceCents), source: 'previous_closed' };
      }
      const nextVisited = new Set(visited);
      nextVisited.add(doc.seasonId);
      const prevOpening = resolveOpeningBalance(prev, allDocsById, nextVisited);
      const prevFlow = computeSeasonCashFlow(prev);
      return {
        cents: prevOpening.cents + prevFlow.netFlowCents,
        source: 'previous_live',
      };
    }
  }

  if (doc.openingBalanceOverrideCents !== null && doc.openingBalanceOverrideCents !== undefined) {
    return { cents: Math.round(doc.openingBalanceOverrideCents), source: 'override' };
  }

  return { cents: 0, source: 'zero' };
}

/** Full overview computation for Tab 1 (Overview & P&L) and the sticky KPI strip. */
export function computeSeasonOverview(
  doc: SeasonFinanceDoc,
  allDocsById: Record<string, SeasonFinanceDoc>,
  teams: string[],
  gamesPlayedByPlayer: Record<string, number> = {}
): SeasonOverviewComputed {
  const opening = resolveOpeningBalance(doc, allDocsById);
  const flow = computeSeasonCashFlow(doc);
  const budgetComputed = computeBudgetTotals(doc.budget, teams);

  const totalInflowsCents =
    opening.cents +
    flow.seasonDuesCollectedCents +
    flow.ptDuesCollectedCents +
    flow.otherCreditsCents;

  const closingBalanceCents =
    doc.status === 'closed' &&
    doc.closedClosingBalanceCents !== null &&
    doc.closedClosingBalanceCents !== undefined
      ? Math.round(doc.closedClosingBalanceCents)
      : totalInflowsCents - flow.totalExpensesCents;

  // Dues breakdown
  const duesCounts = {
    total: 0,
    fullTime: 0,
    partTime: 0,
    concession: 0,
    waived: 0,
    paid: 0,
    partial: 0,
    unpaid: 0,
    expectedTotalCents: 0,
    outstandingTotalCents: 0,
  };

  for (const d of Object.values(doc.dues || {})) {
    const games = d.playerId ? gamesPlayedByPlayer[d.playerId] || 0 : 0;
    const summary = computePlayerDuesSummary(d, games, doc.defaults);
    if (d.tier === 'not_playing') continue;
    duesCounts.total++;
    if (d.tier === 'full_time') duesCounts.fullTime++;
    else if (d.tier === 'part_time') duesCounts.partTime++;
    else if (d.tier === 'concession') duesCounts.concession++;
    else if (d.tier === 'waived_sponsor' || d.tier === 'waived_student') duesCounts.waived++;

    if (summary.status === 'paid' || summary.status === 'settled_later') duesCounts.paid++;
    else if (summary.status === 'partial') duesCounts.partial++;
    else if (summary.status === 'unpaid') duesCounts.unpaid++;

    duesCounts.expectedTotalCents += summary.expectedCents;
    duesCounts.outstandingTotalCents += summary.balanceDueCents;
  }

  // Category aggregation
  const inflowMap = new Map<FinanceCategory | 'member_dues', { actualCents: number; count: number }>();
  const outflowMap = new Map<FinanceCategory, { actualCents: number; count: number }>();

  const addInflow = (cat: FinanceCategory | 'member_dues', cents: number) => {
    const cur = inflowMap.get(cat) || { actualCents: 0, count: 0 };
    cur.actualCents += cents;
    cur.count++;
    inflowMap.set(cat, cur);
  };
  const addOutflow = (cat: FinanceCategory, cents: number) => {
    const cur = outflowMap.get(cat) || { actualCents: 0, count: 0 };
    cur.actualCents += cents;
    cur.count++;
    outflowMap.set(cat, cur);
  };

  for (const d of Object.values(doc.dues || {})) {
    for (const p of d.payments || []) {
      if (p.voidedAt || p.settledInSeasonId) continue;
      const amt = Math.round(p.amountCents || 0);
      if (p.kind === 'pt_game_fee' || d.tier === 'part_time') addInflow('pt_game_dues', amt);
      else addInflow('member_dues', amt);
    }
  }

  const tagMap = new Map<string, ProjectTagSummary>();
  const teamActualDebits = new Map<string, number>();
  for (const t of teams) teamActualDebits.set(t, 0);

  for (const entry of doc.ledger || []) {
    if (entry.voidedAt) continue;
    const amt = Math.round(entry.amountCents || 0);
    if (entry.type === 'credit') {
      addInflow(entry.category, amt);
    } else {
      addOutflow(entry.category, amt);
      const tKey = entry.team || 'All Teams';
      teamActualDebits.set(tKey, (teamActualDebits.get(tKey) || 0) + amt);
    }

    const tag = (entry.projectTag || '').trim();
    if (tag) {
      const key = tag.toLowerCase();
      const row = tagMap.get(key) || {
        tag,
        creditsCents: 0,
        debitsCents: 0,
        netCents: 0,
        entryCount: 0,
      };
      if (entry.type === 'credit') row.creditsCents += amt;
      else row.debitsCents += amt;
      row.netCents = row.creditsCents - row.debitsCents;
      row.entryCount++;
      tagMap.set(key, row);
    }
  }

  const categories: CategorySummaryRow[] = [];
  for (const [cat, v] of inflowMap.entries()) {
    categories.push({
      category: cat,
      label: FINANCE_CATEGORY_LABELS[cat] || cat,
      type: 'inflow',
      actualCents: v.actualCents,
      budgetedCents: 0,
      count: v.count,
    });
  }

  const seenDebitCats = new Set<string>([
    ...outflowMap.keys(),
    ...Object.keys(budgetComputed.byCategoryCents),
  ]);
  for (const cat of seenDebitCats) {
    const typed = cat as FinanceCategory;
    const actual = outflowMap.get(typed) || { actualCents: 0, count: 0 };
    const budgeted = budgetComputed.byCategoryCents[cat] || 0;
    if (actual.actualCents === 0 && budgeted === 0) continue;
    categories.push({
      category: typed,
      label: FINANCE_CATEGORY_LABELS[typed] || cat,
      type: 'outflow',
      actualCents: actual.actualCents,
      budgetedCents: budgeted,
      count: actual.count,
    });
  }

  categories.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'inflow' ? -1 : 1;
    return b.actualCents - a.actualCents || b.budgetedCents - a.budgetedCents;
  });

  const projectTags = [...tagMap.values()].sort(
    (a, b) => Math.abs(b.netCents) - Math.abs(a.netCents) || a.tag.localeCompare(b.tag)
  );

  const teamOrder = [...new Set([...teams, ...Object.keys(budgetComputed.teamTotalsCents), ...teamActualDebits.keys()])];
  const byTeam: TeamBudgetActualRow[] = teamOrder
    .map((team) => ({
      team,
      budgetedCents: budgetComputed.teamTotalsCents[team] || 0,
      actualDebitsCents: teamActualDebits.get(team) || 0,
    }))
    .filter((r) => r.budgetedCents > 0 || r.actualDebitsCents > 0 || teams.includes(r.team));

  const budgetUtilizedPct =
    budgetComputed.grandTotalCents > 0
      ? Math.round((flow.totalExpensesCents / budgetComputed.grandTotalCents) * 1000) / 10
      : 0;

  const bofaVarianceCents =
    doc.bofaVerified !== null && doc.bofaVerified !== undefined
      ? closingBalanceCents - Math.round(doc.bofaVerified.balanceCents)
      : null;

  return {
    openingBalanceCents: opening.cents,
    openingBalanceSource: opening.source,
    seasonDuesCollectedCents: flow.seasonDuesCollectedCents,
    ptDuesCollectedCents: flow.ptDuesCollectedCents,
    otherCreditsCents: flow.otherCreditsCents,
    totalInflowsCents,
    totalExpensesCents: flow.totalExpensesCents,
    closingBalanceCents,
    totalBudgetedCents: budgetComputed.grandTotalCents,
    budgetUtilizedPct,
    duesCounts,
    categories,
    projectTags,
    byTeam,
    bofaVarianceCents,
  };
}

// ============================================================================
// Pending Umpiring Reimbursements (Read-Only Sync via settledSourceKeys)
// ============================================================================

export function computePendingUmpiring(
  fixtures: Fixture[],
  duties: UmpiringDuty[],
  ledgerEntries: LedgerEntry[],
  players: Player[]
): PendingUmpiringGroup[] {
  const settledKeys = new Set<string>();
  for (const entry of ledgerEntries || []) {
    if (entry.voidedAt) continue;
    for (const k of entry.settledSourceKeys || []) settledKeys.add(k);
  }

  const playerMap = new Map(players.map((p) => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
  const nameOf = (id: string) => playerMap.get(id) || 'Unknown Player';

  const groups = new Map<string, PendingUmpiringGroup>();
  const addToGroup = (
    payeeKey: string,
    payeeName: string,
    payeeKind: 'player' | 'external',
    playerId: string | undefined,
    item: PendingUmpiringItem
  ) => {
    const g = groups.get(payeeKey) || {
      payeeKey,
      payeeName,
      payeeKind,
      playerId,
      teams: [],
      totalAmountCents: 0,
      items: [],
    };
    g.items.push(item);
    g.totalAmountCents += item.amountCents;
    if (item.team && !g.teams.includes(item.team)) g.teams.push(item.team);
    groups.set(payeeKey, g);
  };

  // 1. Captain-paid match umpire fees from /admin/availability (Fixture fields)
  for (const f of fixtures || []) {
    if (!f.paidUmpireFee || !f.umpireFeeAmount || f.umpireFeeAmount <= 0) continue;
    const sourceKey = `fixture:${f.id}`;
    if (settledKeys.has(sourceKey)) continue;
    const amountCents = Math.round(f.umpireFeeAmount * 100);
    const payerId = f.umpireFeePaidBy || undefined;
    const payeeKey = payerId ? `player:${payerId}` : 'external:unassigned-match-payer';
    const payeeName = payerId ? nameOf(payerId) : 'Unassigned Match Payer';
    addToGroup(payeeKey, payeeName, payerId ? 'player' : 'external', payerId, {
      sourceKey,
      kind: 'fixture_match_fee',
      date: f.date || '',
      gameNumber: f.gameNumber || '',
      team: f.team || 'All Teams',
      matchLabel: `${f.team} vs ${f.opponent} (${f.gameNumber || f.date})`,
      amountCents,
    });
  }

  // 2. Club-paid umpiring duty cover from /admin/umpiring (UmpireSlot fields)
  for (const d of duties || []) {
    const slotPairs: Array<['umpire1' | 'umpire2', UmpireSlot | undefined]> = [
      ['umpire1', d.umpire1],
      ['umpire2', d.umpire2],
    ];
    for (const [slotKey, slot] of slotPairs) {
      if (!slot || !slot.clubPaid || !slot.clubPaidAmount || slot.clubPaidAmount <= 0) continue;
      const sourceKey = `duty:${d.id}:${slotKey}`;
      if (settledKeys.has(sourceKey)) continue;
      const amountCents = Math.round(slot.clubPaidAmount * 100);
      const isClubPlayer = !!slot.playerId;
      const payeeName = isClubPlayer
        ? nameOf(slot.playerId!)
        : (slot.externalName || 'External Umpire').trim();
      const payeeKey = isClubPlayer
        ? `player:${slot.playerId}`
        : `external:${payeeName.toLowerCase()}`;
      addToGroup(payeeKey, payeeName, isClubPlayer ? 'player' : 'external', slot.playerId, {
        sourceKey,
        kind: 'duty_club_paid',
        date: d.date || '',
        gameNumber: d.gameNumber || '',
        team: d.umpiringTeam || 'All Teams',
        matchLabel: `Duty #${d.gameNumber || d.date}: ${d.homeTeam} vs ${d.visitorTeam}`,
        amountCents,
        note: slot.paymentNote,
      });
    }
  }

  return [...groups.values()]
    .map((g) => ({
      ...g,
      items: g.items.sort((a, b) => a.date.localeCompare(b.date) || a.gameNumber.localeCompare(b.gameNumber)),
    }))
    .sort((a, b) => b.totalAmountCents - a.totalAmountCents || a.payeeName.localeCompare(b.payeeName));
}

// ============================================================================
// Strict Jan 1 – Dec 31 Cash-Basis 501(c)(3) Annual Report
// ============================================================================

export function buildAnnualCashReport(
  allDocs: SeasonFinanceDoc[],
  calendarYear: number
): AnnualCashReport {
  const yearPrefix = `${calendarYear}-`;
  const transactions: AnnualCashTransactionRow[] = [];
  const seasonMap = new Map<
    string,
    { seasonId: string; seasonName: string; status: SeasonFinanceDoc['status']; inflowsInYearCents: number; outflowsInYearCents: number }
  >();

  const touchSeason = (doc: SeasonFinanceDoc) => {
    let s = seasonMap.get(doc.seasonId);
    if (!s) {
      s = {
        seasonId: doc.seasonId,
        seasonName: doc.seasonName,
        status: doc.status,
        inflowsInYearCents: 0,
        outflowsInYearCents: 0,
      };
      seasonMap.set(doc.seasonId, s);
    }
    return s;
  };

  for (const doc of allDocs || []) {
    // 1. Direct cash payments in Season Dues (excluding rollovers, waivers, voids, and closed-season stragglers
    //    because stragglers already generate a cash LedgerEntry in the active Open season).
    for (const dues of Object.values(doc.dues || {})) {
      for (const p of dues.payments || []) {
        if (p.voidedAt || p.settledInSeasonId) continue;
        if (!p.date || !p.date.startsWith(yearPrefix)) continue;
        const amountCents = Math.round(p.amountCents || 0);
        if (amountCents <= 0) continue;
        const isPt = p.kind === 'pt_game_fee' || dues.tier === 'part_time';
        const category: FinanceCategory | 'member_dues' = isPt ? 'pt_game_dues' : 'member_dues';
        const s = touchSeason(doc);
        s.inflowsInYearCents += amountCents;
        transactions.push({
          date: p.date,
          seasonId: doc.seasonId,
          seasonName: doc.seasonName,
          source: isPt ? 'pt_game_dues' : 'season_dues',
          type: 'credit',
          category,
          categoryLabel: FINANCE_CATEGORY_LABELS[category],
          team: dues.teamHint || 'All Teams',
          description: isPt
            ? `Part-Time Game Dues — ${dues.playerName}`
            : `Season Member Dues — ${dues.playerName}`,
          counterparty: dues.playerName,
          method: p.method || 'zelle',
          amountCents,
          notes: p.note || '',
        });
      }
    }

    // 2. Non-voided Ledger entries dated in calendarYear
    for (const entry of doc.ledger || []) {
      if (entry.voidedAt) continue;
      if (!entry.date || !entry.date.startsWith(yearPrefix)) continue;
      const amountCents = Math.round(entry.amountCents || 0);
      if (amountCents <= 0) continue;
      const s = touchSeason(doc);
      if (entry.type === 'credit') s.inflowsInYearCents += amountCents;
      else s.outflowsInYearCents += amountCents;
      transactions.push({
        date: entry.date,
        seasonId: doc.seasonId,
        seasonName: doc.seasonName,
        source: 'ledger',
        type: entry.type,
        category: entry.category,
        categoryLabel: FINANCE_CATEGORY_LABELS[entry.category] || entry.category,
        team: entry.team || 'All Teams',
        description: entry.description,
        counterparty: entry.counterparty || '',
        method: entry.method || 'zelle',
        amountCents,
        notes: entry.remarks || '',
      });
    }
  }

  transactions.sort((a, b) => a.date.localeCompare(b.date) || a.seasonName.localeCompare(b.seasonName));

  const inflowCats = new Map<string, { category: string; label: string; amountCents: number; count: number }>();
  const outflowCats = new Map<string, { category: string; label: string; amountCents: number; count: number }>();
  let totalInflowsCents = 0;
  let totalOutflowsCents = 0;

  for (const t of transactions) {
    const map = t.type === 'credit' ? inflowCats : outflowCats;
    if (t.type === 'credit') totalInflowsCents += t.amountCents;
    else totalOutflowsCents += t.amountCents;
    const cur = map.get(t.category) || { category: t.category, label: t.categoryLabel, amountCents: 0, count: 0 };
    cur.amountCents += t.amountCents;
    cur.count++;
    map.set(t.category, cur);
  }

  return {
    calendarYear,
    totalInflowsCents,
    totalOutflowsCents,
    netCashFlowCents: totalInflowsCents - totalOutflowsCents,
    inflowsByCategory: [...inflowCats.values()].sort((a, b) => b.amountCents - a.amountCents),
    outflowsByCategory: [...outflowCats.values()].sort((a, b) => b.amountCents - a.amountCents),
    seasonSummaries: [...seasonMap.values()].map((s) => ({
      ...s,
      netInYearCents: s.inflowsInYearCents - s.outflowsInYearCents,
    })),
    transactions,
  };
}

// ============================================================================
// CSV Import Preview Parsers & Exporters
// ============================================================================

const normalizeText = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function normalizePaymentMethod(raw: unknown): PaymentMethod {
  const s = String(raw ?? '').trim().toLowerCase();
  if ((PAYMENT_METHODS as readonly string[]).includes(s)) return s as PaymentMethod;
  if (s.includes('zelle')) return 'zelle';
  if (s.includes('check') || s.includes('cheque')) return 'check';
  if (s.includes('cash')) return 'cash';
  if (s.includes('card') || s.includes('credit') || s.includes('debit')) return 'card';
  if (s.includes('zeffy')) return 'zeffy';
  return 'other';
}

export function normalizeFinanceCategory(raw: unknown, type: 'debit' | 'credit'): FinanceCategory {
  const s = String(raw ?? '').trim().toLowerCase();
  if (isValidCategoryForType(s, type)) return s;

  if (type === 'credit') {
    if (/\bsponsor/.test(s)) return 'sponsorship';
    if (/\b(anthony|cheetah|cheetahs|ground)\b/.test(s)) return 'ground_sharing';
    if (/\b(pt|part[\s-]*time)\b/.test(s)) return 'pt_game_dues';
    if (/\b(jersey|jerseys|merch)\b/.test(s)) return 'jerseys_merch';
    if (/\bpractice\b/.test(s)) return 'practice_match';
    if (/\b(late\s+due|prior\s+season|rollover|carry[\s-]*forward|due|dues|membership\s+fee|season\s+fee|balance)\b/.test(s)) {
      return 'late_dues_prior_season';
    }
    return 'other_credit';
  }

  if (/\bumpir/.test(s)) return 'umpiring_fees';
  if (/\banthony\b/.test(s)) return 'anthony_upkeep';
  if (/\bground\b/.test(s)) return 'ground_fees';
  if (/\bball(s)?\b/.test(s)) return 'balls';
  if (/\bpractice\b/.test(s)) return 'practice_match';
  if (/\b(registration|reg\.?\s*fee|league\s+fee|ncca)\b/.test(s)) return 'league_registration';
  if (/\blunch\b/.test(s)) return 't40_lunch';
  if (/\b(outing|auction|food|dinner|party)\b/.test(s)) return 'team_outing';
  if (/\b(kit|equip)/.test(s)) return 'equipment_kit';
  if (/\b(jersey|jerseys|merch)\b/.test(s)) return 'jerseys_merch';
  if (/\b(legal|banner|non[\s-]*profit|filing|insurance|website|domain|bank\s+fee)\b/.test(s)) return 'admin_legal';
  return 'other_debit';
}

export interface DuesCsvPreviewRow {
  rowNumber: number;
  rawName: string;
  matchedPlayerId: string | null;
  matchedPlayerName: string | null;
  matchConfidence: 'exact' | 'partial' | 'ambiguous' | 'unmatched';
  candidateIds?: string[];
  tier: DuesTier;
  expectedFeeCents: number;
  amountPaidCents: number;
  method: PaymentMethod;
  comments: string;
  paidFlag: boolean;
}

export function matchPlayerByName(
  rawName: string,
  players: Player[]
): {
  player: Player | null;
  confidence: 'exact' | 'partial' | 'ambiguous' | 'unmatched';
  candidateIds?: string[];
} {
  const norm = normalizeText(rawName.replace(/\(.*?\)/g, ''));
  if (!norm) return { player: null, confidence: 'unmatched' };

  // 1. Exact full-name match (must be unique; duplicate names are flagged ambiguous)
  const exactMatches = players.filter(
    (p) => normalizeText(`${p.firstName} ${p.lastName}`) === norm
  );
  if (exactMatches.length === 1) return { player: exactMatches[0], confidence: 'exact' };
  if (exactMatches.length > 1) {
    return {
      player: null,
      confidence: 'ambiguous',
      candidateIds: exactMatches.map((p) => p.id),
    };
  }

  // 2. First-name exact match when unambiguous
  const exactFirst = players.filter((p) => normalizeText(p.firstName) === norm);
  if (exactFirst.length === 1) return { player: exactFirst[0], confidence: 'partial' };
  if (exactFirst.length > 1) {
    return {
      player: null,
      confidence: 'ambiguous',
      candidateIds: exactFirst.map((p) => p.id),
    };
  }

  // 3. Multi-token startsWith + includes match when unambiguous
  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.length >= 2) {
    const partial = players.filter((p) => {
      const full = normalizeText(`${p.firstName} ${p.lastName}`);
      return full.startsWith(tokens[0]) && full.includes(tokens[tokens.length - 1]);
    });
    if (partial.length === 1) return { player: partial[0], confidence: 'partial' };
    if (partial.length > 1) {
      return {
        player: null,
        confidence: 'ambiguous',
        candidateIds: partial.map((p) => p.id),
      };
    }
  }

  return { player: null, confidence: 'unmatched' };
}

export function parseDuesCsvPreview(
  csvText: string,
  players: Player[],
  defaults: SeasonFeeDefaults
): { rows: DuesCsvPreviewRow[]; warnings: string[] } {
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  });

  const warnings: string[] = [];
  const rows: DuesCsvPreviewRow[] = [];

  const pick = (row: Record<string, string>, keys: string[]): string => {
    for (const k of keys) {
      for (const rk of Object.keys(row)) {
        if (rk.toLowerCase().trim() === k.toLowerCase()) {
          return String(row[rk] ?? '').trim();
        }
      }
    }
    return '';
  };

  parsed.data.forEach((raw, idx) => {
    const rawName = pick(raw, ['Player Name', 'Name', 'Player', 'Member']);
    if (!rawName || /^total$/i.test(rawName) || /^ft players$/i.test(rawName)) return;

    const paidRaw = pick(raw, ['Fees Paid', 'Paid', 'Paid Status', 'Status']);
    const amountRaw = pick(raw, ['Amount Collected', 'Amount Paid', 'Amount', 'Fees']);
    const expectedRaw = pick(raw, ['Expected Fee', 'Expected', 'Fee Due']);
    const methodRaw = pick(raw, ['Collected By', 'Method', 'Payment Method']);
    const tierRaw = pick(raw, ['Full/Part Time', 'Tier', 'Type', 'Membership']);
    const comments = pick(raw, ['Comments', 'Notes', 'Remarks']);

    const amountPaidCents = Math.max(0, parseDollarsToCents(amountRaw) ?? 0);
    const explicitExpectedRaw = parseDollarsToCents(expectedRaw);
    const explicitExpectedCents =
      explicitExpectedRaw !== null && explicitExpectedRaw >= 0 ? explicitExpectedRaw : null;
    const paidFlag = /^(yes|paid|true|1)$/i.test(paidRaw) || amountPaidCents > 0;
    const commentLower = comments.toLowerCase();
    const tierLower = tierRaw.toLowerCase().trim();

    let tier: DuesTier = 'full_time';
    let expectedFeeCents = explicitExpectedCents ?? defaults.fullTimeFeeCents;

    const isExplicitPartTime =
      tierLower === 'part_time' || tierLower === 'pt' || tierLower.includes('part');
    const isExplicitFullTime =
      tierLower === 'full_time' || tierLower === 'ft' || tierLower.includes('full');
    const isExplicitConcession = tierLower === 'concession' || tierLower.includes('concession');
    const isExplicitSponsorWaiver =
      tierLower === 'waived_sponsor' || (tierLower.includes('waiv') && tierLower.includes('sponsor'));
    const isExplicitStudentWaiver =
      tierLower === 'waived_student' || (tierLower.includes('waiv') && tierLower.includes('student'));
    const isExplicitNotPlaying = tierLower === 'not_playing' || tierLower.includes('not playing');

    if (
      isExplicitSponsorWaiver ||
      (commentLower.includes('sponsor') && (commentLower.includes('waiv') || amountPaidCents === 0))
    ) {
      tier = 'waived_sponsor';
      expectedFeeCents = 0;
    } else if (
      isExplicitStudentWaiver ||
      (commentLower.includes('student') &&
        (commentLower.includes('waiv') || (amountPaidCents === 0 && !isExplicitPartTime)))
    ) {
      tier = 'waived_student';
      expectedFeeCents = 0;
    } else if (isExplicitNotPlaying) {
      tier = 'not_playing';
      expectedFeeCents = 0;
    } else if (isExplicitPartTime) {
      tier = 'part_time';
      expectedFeeCents = 0;
    } else if (isExplicitConcession || commentLower.includes('concession')) {
      tier = 'concession';
      expectedFeeCents =
        explicitExpectedCents ?? (amountPaidCents > 0 ? amountPaidCents : defaults.fullTimeFeeCents);
    } else if (isExplicitFullTime) {
      // Honor explicit Full Time tier even when amount paid is less than the full-time default (partial payment)
      tier = 'full_time';
      expectedFeeCents = explicitExpectedCents ?? defaults.fullTimeFeeCents;
    } else if (!tierLower && !paidFlag && amountPaidCents === 0) {
      tier = 'part_time';
      expectedFeeCents = 0;
    }

    const match = matchPlayerByName(rawName, players);
    if (match.confidence === 'ambiguous') {
      warnings.push(
        `Row ${idx + 2} ("${rawName}"): matched ${match.candidateIds?.length || 2} players — please choose the right player manually.`
      );
    } else if (match.player && rows.some((prev) => prev.matchedPlayerId === match.player!.id)) {
      warnings.push(
        `Row ${idx + 2} ("${rawName}"): another CSV row also matched ${match.player.firstName} ${match.player.lastName} — verify player mapping or multiple payments.`
      );
    }
    rows.push({
      rowNumber: idx + 2,
      rawName,
      matchedPlayerId: match.player?.id ?? null,
      matchedPlayerName: match.player ? `${match.player.firstName} ${match.player.lastName}`.trim() : null,
      matchConfidence: match.confidence,
      ...(match.candidateIds ? { candidateIds: match.candidateIds } : {}),
      tier,
      expectedFeeCents,
      amountPaidCents,
      method: normalizePaymentMethod(methodRaw),
      comments,
      paidFlag,
    });
  });

  if (parsed.errors.length > 0) {
    warnings.push(...parsed.errors.map((e) => `Row ${(e.row ?? 0) + 1}: ${e.message}`));
  }

  return { rows, warnings };
}

export interface LedgerCsvPreviewRow {
  rowNumber: number;
  date: string;
  type: 'debit' | 'credit';
  category: FinanceCategory;
  team: string;
  description: string;
  counterparty: string;
  qty: number | null;
  unitPriceCents: number | null;
  amountCents: number;
  method: PaymentMethod;
  projectTag: string;
  remarks: string;
}

export function parseLedgerCsvPreview(
  csvText: string,
  seasonTeams: string[],
  defaultDate: string,
  opts: { dateOrder?: 'mdy' | 'dmy' } = {}
): { rows: LedgerCsvPreviewRow[]; warnings: string[]; totalCreditsCents: number; totalDebitsCents: number } {
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  });

  const warnings: string[] = [];
  const rows: LedgerCsvPreviewRow[] = [];
  let totalCreditsCents = 0;
  let totalDebitsCents = 0;

  const pick = (row: Record<string, string>, keys: string[]): string => {
    for (const k of keys) {
      for (const rk of Object.keys(row)) {
        if (rk.toLowerCase().trim() === k.toLowerCase()) {
          return String(row[rk] ?? '').trim();
        }
      }
    }
    return '';
  };

  // Auto-detect DD/MM/YYYY vs MM/DD/YYYY across all rows of the CSV when not explicitly specified
  let inferredDateOrder: 'mdy' | 'dmy' = opts.dateOrder || 'mdy';
  if (!opts.dateOrder) {
    let sawDmy = false;
    let sawMdy = false;
    let sawAmbiguous = false;
    for (const raw of parsed.data) {
      const rawDate = pick(raw, ['Date', 'Date of Expense Report']);
      const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(rawDate);
      if (!slash) continue;
      const a = Number(slash[1]);
      const b = Number(slash[2]);
      if (a > 12 && b <= 12) sawDmy = true;
      else if (b > 12 && a <= 12) sawMdy = true;
      else if (a !== b) sawAmbiguous = true;
    }
    if (sawDmy && !sawMdy) {
      inferredDateOrder = 'dmy';
    } else if (sawMdy && !sawDmy) {
      inferredDateOrder = 'mdy';
    } else if (sawAmbiguous) {
      warnings.push(
        'Ambiguous slash dates (e.g. 05/10/2026) were parsed as MM/DD/YYYY. Review dates below or export as YYYY-MM-DD.'
      );
    }
  }

  const matchTeam = (rawTeam: string): string => {
    const trimmed = rawTeam.trim();
    if (!trimmed || /^all(\s+teams)?$/i.test(trimmed)) return 'All Teams';
    const norm = normalizeText(trimmed);
    const exact = seasonTeams.find((t) => normalizeText(t) === norm);
    if (exact) return exact;
    if (norm.length >= 3) {
      const partial = seasonTeams.find((t) => normalizeText(t).includes(norm));
      if (partial) return partial;
    }
    return trimmed;
  };

  let sawNegativeUntypedAmount = false;

  parsed.data.forEach((raw, idx) => {
    const description = pick(raw, ['Description of Expense', 'Description', 'Item', 'Expense']);
    const rawDebitCents = parseDollarsToCents(pick(raw, ['Debit', 'Expense', 'Outflow'])) ?? 0;
    const rawCreditCents = parseDollarsToCents(pick(raw, ['Credit', 'Inflow'])) ?? 0;
    const debitCents = Math.abs(rawDebitCents);
    const creditCents = Math.abs(rawCreditCents);
    const flatAmountCents = parseDollarsToCents(pick(raw, ['Amount'])) ?? 0;

    let type: 'debit' | 'credit' = 'debit';
    let amountCents = 0;
    if (creditCents > 0 && debitCents > 0) {
      warnings.push(
        `Row ${idx + 2} ("${description || 'Untitled'}"): both Credit (${formatCents(creditCents)}) and Debit (${formatCents(debitCents)}) columns had values; used Credit.`
      );
      type = 'credit';
      amountCents = creditCents;
    } else if (creditCents > 0) {
      type = 'credit';
      amountCents = creditCents;
    } else if (debitCents > 0) {
      type = 'debit';
      amountCents = debitCents;
    } else if (flatAmountCents !== 0) {
      const typeRaw = pick(raw, ['Type']).toLowerCase();
      if (/^(credit|inflow|income|receipt|deposit)s?$/.test(typeRaw)) {
        type = 'credit';
      } else if (/^(debit|expense|outflow|payment|withdrawal)s?$/.test(typeRaw)) {
        type = 'debit';
      } else {
        // Without an explicit Type column, single-column Amount values (including negative bank outflows like -50.00) default to debit
        type = 'debit';
        if (flatAmountCents < 0) sawNegativeUntypedAmount = true;
      }
      amountCents = Math.abs(flatAmountCents);
    }

    if (!description && amountCents === 0) return;
    if (amountCents === 0) {
      warnings.push(`Row ${idx + 2} ("${description}"): skipped because amount is $0.`);
      return;
    }

    const rawCategory = pick(raw, ['Category', 'Expense Type']) || description;
    const category = normalizeFinanceCategory(rawCategory, type);
    const date = normalizeIsoDate(pick(raw, ['Date', 'Date of Expense Report']), defaultDate, {
      dateOrder: inferredDateOrder,
    });
    const team = matchTeam(pick(raw, ['Team']));
    const qtyRaw = pick(raw, ['Qty', 'Quantity']);
    const qtyNum = qtyRaw ? Number(qtyRaw) : NaN;
    const qty = Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : null;
    const unitPriceCents = parseDollarsToCents(pick(raw, ['Price Per Unit', 'Unit Rate', 'Unit Price']));
    const counterparty = pick(raw, ['Counterparty', 'Paid To', 'Received From']);
    const method = normalizePaymentMethod(pick(raw, ['Method', 'Payment Method']) || 'zelle');
    const projectTag = pick(raw, ['Project Tag', 'Tag', 'Event']);
    const remarks = pick(raw, ['Remarks', 'Notes', 'Comments']);

    if (type === 'credit') totalCreditsCents += amountCents;
    else totalDebitsCents += amountCents;

    rows.push({
      rowNumber: idx + 2,
      date,
      type,
      category,
      team,
      description: description || FINANCE_CATEGORY_LABELS[category],
      counterparty,
      qty,
      unitPriceCents,
      amountCents,
      method,
      projectTag,
      remarks,
    });
  });

  if (sawNegativeUntypedAmount) {
    warnings.push(
      'Negative Amount row(s) without a Type column were treated as Debits (outflows). You can change Type per row below if any row is an inflow.'
    );
  }

  if (parsed.errors.length > 0) {
    warnings.push(...parsed.errors.map((e) => `Row ${(e.row ?? 0) + 1}: ${e.message}`));
  }

  return { rows, warnings, totalCreditsCents, totalDebitsCents };
}

// ============================================================================
// CSV Exporters & Formula Injection Sanitization
// ============================================================================

/**
 * Mitigate Spreadsheet Formula Injection (CWE-1236) on text cells while keeping
 * pure numeric dollar strings (including negative values like "-125.00") numeric.
 */
export function sanitizeCsvCell<T extends string | number>(val: T): T {
  if (typeof val !== 'string' || !val) return val;
  if (/^-?\d+(\.\d+)?$/.test(val)) return val;
  if (/^[=+\-@\t\r]/.test(val)) {
    return `'${val}` as T;
  }
  return val;
}

function sanitizeCsvRows<T extends Record<string, string | number>>(rows: T[]): T[] {
  return rows.map((row) => {
    const out: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = sanitizeCsvCell(v);
    }
    return out as T;
  });
}

/** Generate a clean slug for unlinked player dues IDs, avoiding empty/hyphen-only collisions. */
export function buildUnlinkedDuesSlug(playerName: string): string {
  const cleaned = playerName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || Math.random().toString(36).slice(2, 10);
}

/** True if setting `seasonId.previousSeasonId = candidatePrevId` creates a direct or indirect cycle. */
export function wouldCreateSeasonCycle(
  seasonId: string,
  candidatePrevId: string | null,
  allDocsById: Record<string, Pick<SeasonFinanceDoc, 'previousSeasonId'>>
): boolean {
  if (!candidatePrevId) return false;
  if (candidatePrevId === seasonId) return true;
  const seen = new Set<string>([seasonId]);
  let cur: string | null | undefined = candidatePrevId;
  while (cur) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = allDocsById[cur]?.previousSeasonId;
  }
  return false;
}

export function exportLedgerToCsv(doc: SeasonFinanceDoc, openingBalanceCents: number): string {
  const active = (doc.ledger || [])
    .filter((e) => !e.voidedAt)
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));

  // Include direct in-season dues cash so the final running balance reconciles with Live BofA Balance
  let duesCashInSeasonCents = 0;
  for (const d of Object.values(doc.dues || {})) {
    for (const p of d.payments || []) {
      if (!p.voidedAt && !p.settledInSeasonId) {
        duesCashInSeasonCents += Math.round(p.amountCents || 0);
      }
    }
  }

  let running = openingBalanceCents + duesCashInSeasonCents;
  const rows = active.map((e, i) => {
    running += e.type === 'credit' ? e.amountCents : -e.amountCents;
    return {
      'Sl. No': i + 1,
      Date: e.date,
      Type: e.type === 'credit' ? 'Credit' : 'Debit',
      Description: e.description,
      Category: FINANCE_CATEGORY_LABELS[e.category] || e.category,
      Team: e.team,
      Counterparty: e.counterparty || '',
      Qty: e.qty ?? '',
      'Unit Price': e.unitPriceCents != null ? centsToFixedDollars(e.unitPriceCents) : '',
      Debit: e.type === 'debit' ? centsToFixedDollars(e.amountCents) : '',
      Credit: e.type === 'credit' ? centsToFixedDollars(e.amountCents) : '',
      'Running BofA Balance': centsToFixedDollars(running),
      Method: e.method,
      'Project Tag': e.projectTag || '',
      Remarks: e.remarks || '',
    };
  });
  return Papa.unparse(sanitizeCsvRows(rows));
}

export function exportDuesToCsv(
  doc: SeasonFinanceDoc,
  gamesPlayedByPlayer: Record<string, number>
): string {
  const list = Object.values(doc.dues || {}).sort((a, b) =>
    a.playerName.localeCompare(b.playerName)
  );
  const rows = list.map((d, i) => {
    const games = d.playerId ? gamesPlayedByPlayer[d.playerId] || 0 : 0;
    const summary = computePlayerDuesSummary(d, games, doc.defaults);
    return {
      'Sl. No': i + 1,
      'Player Name': d.playerName,
      Tier: d.tier,
      Team: d.teamHint || '',
      'Games Played (PT)': d.tier === 'part_time' ? summary.billablePtGames : '',
      'Expected Fee': centsToFixedDollars(summary.expectedCents),
      'Rollover Credit': centsToFixedDollars(summary.rolloverCents),
      'Cash Paid In Season': centsToFixedDollars(summary.cashPaidInSeasonCents),
      'Settled Later': centsToFixedDollars(summary.settledLaterCents),
      'Balance Due': centsToFixedDollars(summary.balanceDueCents),
      Status: summary.status,
      Comments: d.feeReason || d.notes || '',
    };
  });
  return Papa.unparse(sanitizeCsvRows(rows));
}

export function exportSeasonStatementCsv(
  doc: SeasonFinanceDoc,
  overview: SeasonOverviewComputed
): string {
  const rows: Array<Record<string, string | number>> = [
    { Section: 'Summary', Item: 'Season', Amount: doc.seasonName, Notes: `Status: ${doc.status.toUpperCase()}` },
    { Section: 'Summary', Item: 'Opening Carry-Forward', Amount: centsToFixedDollars(overview.openingBalanceCents), Notes: overview.openingBalanceSource },
    { Section: 'Summary', Item: 'Season Member Dues Collected', Amount: centsToFixedDollars(overview.seasonDuesCollectedCents), Notes: `${overview.duesCounts.paid} paid / ${overview.duesCounts.total} players` },
    { Section: 'Summary', Item: 'Part-Time Game Dues Collected', Amount: centsToFixedDollars(overview.ptDuesCollectedCents), Notes: '' },
    { Section: 'Summary', Item: 'Other Credits', Amount: centsToFixedDollars(overview.otherCreditsCents), Notes: '' },
    { Section: 'Summary', Item: 'Total Inflows (incl. Opening)', Amount: centsToFixedDollars(overview.totalInflowsCents), Notes: '' },
    { Section: 'Summary', Item: 'Total Operating Expenses', Amount: centsToFixedDollars(overview.totalExpensesCents), Notes: '' },
    { Section: 'Summary', Item: 'Closing / Live BofA Balance', Amount: centsToFixedDollars(overview.closingBalanceCents), Notes: '' },
  ];

  for (const c of overview.categories) {
    rows.push({
      Section: c.type === 'inflow' ? 'Inflows by Category' : 'Outflows by Category',
      Item: c.label,
      Amount: centsToFixedDollars(c.actualCents),
      Notes: c.budgetedCents > 0 ? `Budgeted: ${formatCents(c.budgetedCents)}` : `${c.count} entries`,
    });
  }

  return Papa.unparse(sanitizeCsvRows(rows));
}

export function exportAnnual501c3Csv(report: AnnualCashReport): string {
  const rows = report.transactions.map((t) => ({
    Date: t.date,
    Season: t.seasonName,
    Source: t.source,
    Type: t.type === 'credit' ? 'Inflow (Cash Receipt)' : 'Outflow (Cash Disbursement)',
    Category: t.categoryLabel,
    Team: t.team,
    Description: t.description,
    Counterparty: t.counterparty,
    Method: t.method,
    Inflow: t.type === 'credit' ? centsToFixedDollars(t.amountCents) : '',
    Outflow: t.type === 'debit' ? centsToFixedDollars(t.amountCents) : '',
    Notes: t.notes,
  }));
  return Papa.unparse(sanitizeCsvRows(rows));
}

/** Validate a debit category string safely. */
export function isValidDebitCategory(cat: string): cat is DebitCategory {
  return (DEBIT_CATEGORIES as readonly string[]).includes(cat);
}

/** Validate any finance category string safely. */
export function isValidFinanceCategory(cat: string): cat is FinanceCategory {
  return (ALL_FINANCE_CATEGORIES as readonly string[]).includes(cat);
}

/** Validate a credit category string safely. */
export function isValidCreditCategory(cat: string): cat is CreditCategory {
  return (CREDIT_CATEGORIES as readonly string[]).includes(cat);
}

/** Validate that a category belongs to the matching ledger direction ('credit' vs 'debit'). */
export function isValidCategoryForType(
  cat: string,
  type: 'debit' | 'credit'
): cat is FinanceCategory {
  return type === 'credit' ? isValidCreditCategory(cat) : isValidDebitCategory(cat);
}

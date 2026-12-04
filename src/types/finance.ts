/**
 * GSCC Finance V1 — Type Definitions
 *
 * All monetary figures are stored as integer cents (`amountCents`) to eliminate
 * floating-point rounding drift. Soft-voids and immutable edit history live
 * inside the `finance` Netlify Blobs store so they survive 30-day audit-log cleanup.
 */

export type FinanceSeasonStatus = 'open' | 'closed';

export const DUES_TIERS = [
  'full_time',
  'part_time',
  'concession',
  'waived_sponsor',
  'waived_student',
  'not_playing',
] as const;

export type DuesTier = typeof DUES_TIERS[number];

export const DUES_TIER_LABELS: Record<DuesTier, string> = {
  full_time: 'Full-Time',
  part_time: 'Part-Time',
  concession: 'Concession',
  waived_sponsor: 'Waived (Sponsor)',
  waived_student: 'Waived (Student)',
  not_playing: 'Not Playing',
};

export const PAYMENT_METHODS = [
  'zelle',
  'check',
  'cash',
  'card',
  'zeffy',
  'other',
] as const;

export type PaymentMethod = typeof PAYMENT_METHODS[number];

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  zelle: 'Zelle',
  check: 'Check',
  cash: 'Cash',
  card: 'Card',
  zeffy: 'Zeffy',
  other: 'Other',
};

export const CREDIT_CATEGORIES = [
  'sponsorship',
  'ground_sharing',
  'pt_game_dues',
  'jerseys_merch',
  'practice_match',
  'late_dues_prior_season',
  'other_credit',
] as const;

export const DEBIT_CATEGORIES = [
  'ground_fees',
  'anthony_upkeep',
  'league_registration',
  'balls',
  'umpiring_fees',
  't40_lunch',
  'team_outing',
  'practice_match',
  'equipment_kit',
  'jerseys_merch',
  'admin_legal',
  'other_debit',
] as const;

export type CreditCategory = typeof CREDIT_CATEGORIES[number];
export type DebitCategory = typeof DEBIT_CATEGORIES[number];
export type FinanceCategory = CreditCategory | DebitCategory;

export const ALL_FINANCE_CATEGORIES: readonly FinanceCategory[] = [
  ...DEBIT_CATEGORIES,
  ...CREDIT_CATEGORIES.filter((c) => !(DEBIT_CATEGORIES as readonly string[]).includes(c)),
];

export const FINANCE_CATEGORY_LABELS: Record<FinanceCategory | 'member_dues', string> = {
  member_dues: 'Member Dues (Full-Time / Concession)',
  pt_game_dues: 'Part-Time Game Dues',
  sponsorship: 'Sponsorship',
  ground_sharing: 'External Ground Sharing',
  late_dues_prior_season: 'Late Dues (Prior Season)',
  ground_fees: 'Ground Fees',
  anthony_upkeep: 'Anthony Upkeep',
  league_registration: 'League Registration',
  balls: 'Match & Practice Balls',
  umpiring_fees: 'Umpiring Fees',
  t40_lunch: 'T40 Match Lunch',
  team_outing: 'Team Outing / Food',
  practice_match: 'Practice Match',
  equipment_kit: 'Equipment / Kit',
  jerseys_merch: 'Jerseys / Merch',
  admin_legal: 'Admin / Legal / Non-Profit',
  other_credit: 'Other Credit',
  other_debit: 'Other Expense',
};

export interface FinanceHistoryItem {
  at: string;                   // ISO timestamp
  by: string;                   // Actor display name or email
  action: 'created' | 'updated' | 'voided' | 'restored' | 'locked' | 'unlocked' | 'imported' | 'verified';
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface SeasonFeeDefaults {
  fullTimeFeeCents: number;     // e.g. 25000 ($250) or 35000 ($350)
  partTimeGameFeeCents: number; // e.g. 2500 ($25/game)
}

export interface BofaVerification {
  balanceCents: number;
  verifiedDate: string;         // YYYY-MM-DD
  note?: string;
  updatedAt: string;
  updatedBy: string;
}

// ============================================================================
// Tab 2: Pre-Season Budget Planner
// ============================================================================

export interface BudgetLineItem {
  id: string;
  category: DebitCategory;
  description: string;
  qty: number;
  unitPriceCents: number;
  /** 'all_teams' applies qty * unitPriceCents to every season team equally;
   *  'per_team' uses explicit teamAmountsCents (in cents) per team name. */
  allocationMode: 'all_teams' | 'per_team';
  teamAmountsCents?: Record<string, number>;
  notes?: string;
}

export interface SeasonBudget {
  items: BudgetLineItem[];
  expectedSponsorshipCents: number;
  carryForwardOffsetCents: number;
  updatedAt?: string;
  updatedBy?: string;
}

// ============================================================================
// Tab 3: Season Dues (Pre-Season Roster & Collection)
// ============================================================================

export interface DuesPayment {
  id: string;
  amountCents: number;
  date: string;                 // YYYY-MM-DD (cash receipt date for 501(c)(3))
  method: PaymentMethod;
  kind: 'season_fee' | 'pt_game_fee';
  note?: string;
  /** Set when a late straggler payment is collected after this season was closed:
   *  the cash credit is posted to `settledInSeasonId`'s ledger instead of altering
   *  this closed season's frozen balance. */
  settledInSeasonId?: string;
  settledInSeasonName?: string;
  linkedLedgerEntryId?: string;
  voidedAt?: string;
  voidedBy?: string;
  voidReason?: string;
  createdAt: string;
  createdBy: string;
}

export interface PlayerSeasonDues {
  id: string;                   // Usually playerId, or `import-<slug>` if unlinked
  playerId?: string;            // Link to Player.id in players-all
  playerName: string;           // Cached display name
  teamHint?: string;            // Optional team label (e.g. "Tigers" or "T20D1")
  tier: DuesTier;
  /** Expected season fee for full_time / concession (0 for waived / not_playing / part_time). */
  expectedFeeCents: number;
  feeReason?: string;
  /** Non-cash credit rolled over from a prior season (reduces balance due; excluded from 501(c)(3) cash inflows). */
  rolloverCreditCents: number;
  rolloverFromSeasonId?: string;
  rolloverNote?: string;
  /** Optional delta on auto-counted gamesPlayed (e.g. -1 for rained-out game). */
  ptGameAdjustment: number;
  ptRateOverrideCents?: number | null;
  payments: DuesPayment[];
  notes?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  history: FinanceHistoryItem[];
}

export type PlayerDuesStatus =
  | 'paid'
  | 'settled_later'
  | 'partial'
  | 'unpaid'
  | 'waived'
  | 'not_playing';

export interface PlayerDuesComputed {
  id: string;
  playerId?: string;
  playerName: string;
  teamHint?: string;
  tier: DuesTier;
  gamesPlayed: number;
  billablePtGames: number;
  ptRateCents: number;
  expectedCents: number;
  rolloverCents: number;
  cashPaidInSeasonCents: number;
  settledLaterCents: number;
  settledLaterSeasonNames: string[];
  totalCreditedCents: number;
  balanceDueCents: number;
  status: PlayerDuesStatus;
}

// ============================================================================
// Tab 4: Season Ledger (All Non-Dues Credits & Debits)
// ============================================================================

export interface LedgerEntry {
  id: string;
  date: string;                 // YYYY-MM-DD (cash date for 501(c)(3))
  type: 'debit' | 'credit';
  category: FinanceCategory;
  team: string;                 // 'All Teams' or season team name
  description: string;
  counterparty?: string;        // Paid to / Received from
  qty?: number | null;
  unitPriceCents?: number | null;
  amountCents: number;          // Always positive integer cents
  method: PaymentMethod;
  projectTag?: string;          // Optional tag grouping linked credits & debits (e.g. "Anthony Ground")
  remarks?: string;
  /** Source keys settled by this ledger entry (e.g. `fixture:<id>`, `duty:<id>:umpire1`),
   *  preventing double-settlement without mutating `fixtures` or `umpiring-duties`. */
  settledSourceKeys?: string[];
  /** When created automatically from a closed-season straggler payment. */
  sourceClosedSeasonId?: string;
  sourceDuesId?: string;
  sourcePaymentId?: string;
  voidedAt?: string;
  voidedBy?: string;
  voidReason?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  history: FinanceHistoryItem[];
}

// ============================================================================
// Persisted Blobs Documents
// ============================================================================

export interface SeasonFinanceDoc {
  version: 1;
  seasonId: string;
  seasonName: string;
  status: FinanceSeasonStatus;
  previousSeasonId: string | null;
  /** Root-season manual opening balance (used only when previousSeasonId is null). */
  openingBalanceOverrideCents: number | null;
  /** Frozen opening balance snapshot once previousSeason is closed or this season is closed. */
  lockedOpeningBalanceCents: number | null;
  /** Frozen closing balance snapshot when this season is closed. */
  closedClosingBalanceCents: number | null;
  closedAt?: string;
  closedBy?: string;
  bofaVerified: BofaVerification | null;
  defaults: SeasonFeeDefaults;
  budget: SeasonBudget;
  dues: Record<string, PlayerSeasonDues>;
  ledger: LedgerEntry[];
  seasonHistory: FinanceHistoryItem[];
  createdAt: string;
  updatedAt: string;
}

export interface FinanceIndexEntry {
  seasonId: string;
  seasonName: string;
  status: FinanceSeasonStatus;
  previousSeasonId: string | null;
  updatedAt: string;
}

export interface FinanceIndexDoc {
  version: 1;
  seasons: Record<string, FinanceIndexEntry>;
  updatedAt: string;
}

// ============================================================================
// Computed View Models (Overview, Umpiring Sync, Annual 501(c)(3), CSV)
// ============================================================================

export interface CategorySummaryRow {
  category: FinanceCategory | 'member_dues';
  label: string;
  type: 'inflow' | 'outflow';
  actualCents: number;
  budgetedCents: number;
  count: number;
}

export interface ProjectTagSummary {
  tag: string;
  creditsCents: number;
  debitsCents: number;
  netCents: number;
  entryCount: number;
}

export interface TeamBudgetActualRow {
  team: string;
  budgetedCents: number;
  actualDebitsCents: number;
}

export interface SeasonOverviewComputed {
  openingBalanceCents: number;
  openingBalanceSource: 'previous_closed' | 'previous_live' | 'override' | 'zero';
  seasonDuesCollectedCents: number;
  ptDuesCollectedCents: number;
  otherCreditsCents: number;
  totalInflowsCents: number;
  totalExpensesCents: number;
  closingBalanceCents: number;
  totalBudgetedCents: number;
  budgetUtilizedPct: number;
  duesCounts: {
    total: number;
    fullTime: number;
    partTime: number;
    concession: number;
    waived: number;
    paid: number;
    partial: number;
    unpaid: number;
    expectedTotalCents: number;
    outstandingTotalCents: number;
  };
  categories: CategorySummaryRow[];
  projectTags: ProjectTagSummary[];
  byTeam: TeamBudgetActualRow[];
  bofaVarianceCents: number | null;
}

export interface PendingUmpiringItem {
  sourceKey: string;            // `fixture:<id>` or `duty:<id>:umpire1|umpire2`
  kind: 'fixture_match_fee' | 'duty_club_paid';
  date: string;
  gameNumber: string;
  team: string;
  matchLabel: string;
  amountCents: number;
  note?: string;
}

export interface PendingUmpiringGroup {
  payeeKey: string;
  payeeName: string;
  payeeKind: 'player' | 'external';
  playerId?: string;
  teams: string[];
  totalAmountCents: number;
  items: PendingUmpiringItem[];
}

export interface AnnualCashTransactionRow {
  date: string;
  seasonId: string;
  seasonName: string;
  source: 'season_dues' | 'pt_game_dues' | 'ledger';
  type: 'credit' | 'debit';
  category: FinanceCategory | 'member_dues';
  categoryLabel: string;
  team: string;
  description: string;
  counterparty: string;
  method: PaymentMethod;
  amountCents: number;
  notes: string;
}

export interface AnnualCashReport {
  calendarYear: number;
  totalInflowsCents: number;
  totalOutflowsCents: number;
  netCashFlowCents: number;
  inflowsByCategory: Array<{ category: string; label: string; amountCents: number; count: number }>;
  outflowsByCategory: Array<{ category: string; label: string; amountCents: number; count: number }>;
  seasonSummaries: Array<{
    seasonId: string;
    seasonName: string;
    status: FinanceSeasonStatus;
    inflowsInYearCents: number;
    outflowsInYearCents: number;
    netInYearCents: number;
  }>;
  transactions: AnnualCashTransactionRow[];
}

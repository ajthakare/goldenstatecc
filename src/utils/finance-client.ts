/**
 * Client-side controller for /admin/finance.
 * Uses pure helpers from src/utils/finance.ts so browser previews, CSV exports,
 * and budget break-even tables stay 100% consistent with server calculations.
 */
import type { Player } from '../types/player';
import {
  CREDIT_CATEGORIES,
  DEBIT_CATEGORIES,
  DUES_TIERS,
  DUES_TIER_LABELS,
  FINANCE_CATEGORY_LABELS,
  PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  type AnnualCashReport,
  type BudgetLineItem,
  type DebitCategory,
  type DuesTier,
  type FinanceCategory,
  type FinanceHistoryItem,
  type LedgerEntry,
  type PaymentMethod,
  type PendingUmpiringGroup,
  type PlayerDuesComputed,
  type SeasonFinanceDoc,
  type SeasonOverviewComputed,
} from '../types/finance';
import {
  centsToFixedDollars,
  computeBudgetTotals,
  exportAnnual501c3Csv,
  exportDuesToCsv,
  exportLedgerToCsv,
  exportSeasonStatementCsv,
  formatCents,
  normalizeFinanceCategory,
  parseDollarsToCents,
  parseDuesCsvPreview,
  parseLedgerCsvPreview,
  type BudgetComputed,
  type DuesCsvPreviewRow,
  type LedgerCsvPreviewRow,
} from './finance';

interface SeasonOption {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  isActive: boolean;
  teams: string[];
  financeStatus: 'open' | 'closed';
  previousSeasonId: string | null;
  hasFinanceData: boolean;
}

interface RosterPlayerOption {
  id: string;
  firstName: string;
  lastName: string;
  name: string;
  isActive: boolean;
  registrationStatus?: string;
  coreTeams: string[];
}

interface SeasonPayload {
  isSuperAdmin: boolean;
  activeSeasonId: string | null;
  selectedSeason: {
    id: string;
    name: string;
    startDate: string;
    endDate: string;
    isActive: boolean;
    teams: string[];
  } | null;
  seasons: SeasonOption[];
  doc: SeasonFinanceDoc | null;
  overview: SeasonOverviewComputed;
  budgetComputed: BudgetComputed;
  duesComputed: PlayerDuesComputed[];
  pendingUmpiring: PendingUmpiringGroup[];
  rosterPlayers: RosterPlayerOption[];
  gamesPlayedByPlayer: Record<string, number>;
}

const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Club time (Pacific): toISOString() is UTC, which turns into tomorrow after 4 PM in California
const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

function downloadCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }
  return data as T;
}

export function initFinanceApp(): void {
  const root = document.getElementById('finance-app');
  if (!root) return;

  // State
  let payload: SeasonPayload | null = null;
  let currentSeasonId: string | null = null;
  let activeTab: 'overview' | 'budget' | 'dues' | 'ledger' = 'overview';
  let duesFilter = 'all';
  let duesSearch = '';
  const selectedDuesIds = new Set<string>();
  let ledgerTypeFilter = 'all';
  let ledgerCategoryFilter = 'all';
  let ledgerTeamFilter = 'all';
  let ledgerTagFilter = 'all';
  let ledgerSearch = '';
  let showVoidedLedger = false;

  // Local editable copy of budget items
  let budgetDraftItems: BudgetLineItem[] = [];
  let budgetDraftSponsorCents = 0;
  let budgetDraftCarryOffsetCents = 0;
  let budgetDirty = false;

  // CSV preview state & request sequence / in-flight action locks
  let duesCsvRows: DuesCsvPreviewRow[] = [];
  let duesCsvBaseWarnings: string[] = [];
  let ledgerCsvRows: LedgerCsvPreviewRow[] = [];
  let ledgerCsvBaseWarnings: string[] = [];
  let currentAnnualReport: AnnualCashReport | null = null;
  let seasonLoadSeq = 0;
  let annualLoadSeq = 0;
  const inFlightActions = new Set<string>();

  // DOM helpers
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const toastEl = $('fin-toast');
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  async function withActionLock(
    key: string,
    btn: HTMLButtonElement | null | undefined,
    fn: () => Promise<void>,
    opts: { allowWhenClosed?: boolean } = {}
  ): Promise<void> {
    if (inFlightActions.has(key)) return;
    inFlightActions.add(key);
    if (btn) btn.disabled = true;
    try {
      await fn();
    } finally {
      inFlightActions.delete(key);
      if (btn) {
        btn.disabled = opts.allowWhenClosed ? false : payload?.doc?.status === 'closed';
      }
    }
  }

  function showToast(msg: string, kind: 'success' | 'error' = 'success'): void {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = `fin-toast show ${kind}`;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.className = 'fin-toast';
    }, 3800);
  }

  function openModal(id: string): void {
    const m = $(id);
    if (m) m.style.display = 'flex';
  }

  function closeModal(id: string): void {
    const m = $(id);
    if (m) m.style.display = 'none';
  }

  // Wire close buttons + backdrop click
  document.querySelectorAll<HTMLElement>('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-close-modal');
      if (target) closeModal(target);
    });
  });
  document.querySelectorAll<HTMLElement>('.fin-modal').forEach((modal) => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.style.display = 'none';
    });
  });

  // Tab switching
  document.querySelectorAll<HTMLButtonElement>('.fin-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as typeof activeTab;
      if (!tab) return;
      activeTab = tab;
      document.querySelectorAll('.fin-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.fin-tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `fin-panel-${tab}`);
      });
    });
  });

  // ============================================================================
  // Data Loading
  // ============================================================================

  async function loadSeason(
    seasonId?: string | null,
    opts: { preserveBudgetDraft?: boolean } = {}
  ): Promise<void> {
    const seq = ++seasonLoadSeq;
    const loading = $('fin-loading');
    const content = $('fin-content');
    const empty = $('fin-empty');
    if (loading) loading.style.display = 'flex';

    try {
      const qs = seasonId ? `?seasonId=${encodeURIComponent(seasonId)}` : '';
      const data = await apiJson<SeasonPayload>(`/.netlify/functions/finance-season-get${qs}`);
      if (seq !== seasonLoadSeq) return;

      const nextSeasonId = data.selectedSeason?.id || null;
      const switchedSeason = Boolean(currentSeasonId && nextSeasonId && currentSeasonId !== nextSeasonId);

      payload = data;
      currentSeasonId = nextSeasonId;
      selectedDuesIds.clear();

      if (switchedSeason) {
        ledgerTeamFilter = 'all';
        ledgerTagFilter = 'all';
        ledgerCategoryFilter = 'all';
        ledgerTypeFilter = 'all';
        ledgerSearch = '';
        const lType = $<HTMLSelectElement>('fin-ledger-type-filter');
        if (lType) lType.value = 'all';
        const lSearch = $<HTMLInputElement>('fin-ledger-search');
        if (lSearch) lSearch.value = '';
      }

      if (!data.doc || !data.selectedSeason) {
        if (loading) loading.style.display = 'none';
        if (content) content.style.display = 'none';
        if (empty) empty.style.display = 'block';
        return;
      }

      if (!(opts.preserveBudgetDraft && budgetDirty && !switchedSeason)) {
        budgetDraftItems = (data.doc.budget?.items || []).map((i) => ({
          ...i,
          teamAmountsCents: i.teamAmountsCents ? { ...i.teamAmountsCents } : undefined,
        }));
        budgetDraftSponsorCents = data.doc.budget?.expectedSponsorshipCents || 0;
        budgetDraftCarryOffsetCents = data.doc.budget?.carryForwardOffsetCents || 0;
        budgetDirty = false;
      }

      if (loading) loading.style.display = 'none';
      if (empty) empty.style.display = 'none';
      if (content) content.style.display = 'block';

      renderAll();
    } catch (err) {
      if (seq !== seasonLoadSeq) return;
      if (loading) loading.style.display = 'none';
      showToast(err instanceof Error ? err.message : 'Failed to load finance data', 'error');
    }
  }

  function renderAll(): void {
    if (!payload?.doc || !payload.selectedSeason) return;
    renderHeaderAndKpis();
    renderOverviewTab();
    renderBudgetTab();
    renderDuesTab();
    renderLedgerTab();
  }

  // ============================================================================
  // Header & Live KPI Strip
  // ============================================================================

  function renderHeaderAndKpis(): void {
    if (!payload?.doc || !payload.selectedSeason) return;
    const { seasons, selectedSeason, doc, overview } = payload;

    const select = $<HTMLSelectElement>('fin-season-select');
    if (select) {
      // Group seasons by start year
      const byYear = new Map<string, SeasonOption[]>();
      for (const s of seasons) {
        const y = (s.startDate || '').slice(0, 4) || 'Other';
        const arr = byYear.get(y) || [];
        arr.push(s);
        byYear.set(y, arr);
      }
      select.innerHTML = [...byYear.entries()]
        .map(
          ([year, list]) =>
            `<optgroup label="${esc(year)}">${list
              .map(
                (s) =>
                  `<option value="${esc(s.id)}" ${s.id === selectedSeason.id ? 'selected' : ''}>${esc(s.name)} (${s.financeStatus === 'closed' ? 'Closed' : 'Open'}${s.isActive ? ' · Active' : ''})</option>`
              )
              .join('')}</optgroup>`
        )
        .join('');
    }

    const badge = $('fin-status-badge');
    if (badge) {
      badge.textContent = doc.status === 'closed' ? 'Closed & Locked' : 'Open';
      badge.className = `fin-status-pill ${doc.status === 'closed' ? 'is-closed' : 'is-open'}`;
    }

    const closedBanner = $('fin-closed-banner');
    if (closedBanner) {
      if (doc.status === 'closed') {
        closedBanner.style.display = 'flex';
        closedBanner.innerHTML = `
          <span>🔒 <strong>${esc(doc.seasonName)}</strong> is closed &amp; locked (frozen closing balance: <strong>${formatCents(overview.closingBalanceCents)}</strong>). Late dues payments can still be recorded in Season Dues and will auto-route cash to your active Open season.</span>
        `;
      } else {
        closedBanner.style.display = 'none';
      }
    }

    // 6-card KPI strip
    const kpiStrip = $('fin-kpi-strip');
    if (kpiStrip) {
      const sourceLabel: Record<SeasonOverviewComputed['openingBalanceSource'], string> = {
        previous_closed: 'Locked from prior season',
        previous_live: 'Live from prior season',
        override: 'Manual opening balance',
        zero: 'Not set',
      };
      kpiStrip.innerHTML = `
        <div class="fin-kpi">
          <div class="fin-kpi-label">Opening Carry-Forward</div>
          <div class="fin-kpi-value">${formatCents(overview.openingBalanceCents)}</div>
          <div class="fin-kpi-sub">${sourceLabel[overview.openingBalanceSource]}</div>
        </div>
        <div class="fin-kpi">
          <div class="fin-kpi-label">Season Dues</div>
          <div class="fin-kpi-value is-positive">${formatCents(overview.seasonDuesCollectedCents)}</div>
          <div class="fin-kpi-sub">${overview.duesCounts.paid}/${overview.duesCounts.total} paid · ${formatCents(overview.duesCounts.outstandingTotalCents)} due</div>
        </div>
        <div class="fin-kpi">
          <div class="fin-kpi-label">PT Game Dues</div>
          <div class="fin-kpi-value is-positive">${formatCents(overview.ptDuesCollectedCents)}</div>
          <div class="fin-kpi-sub">${overview.duesCounts.partTime} part-time player${overview.duesCounts.partTime === 1 ? '' : 's'}</div>
        </div>
        <div class="fin-kpi">
          <div class="fin-kpi-label">Other Credits</div>
          <div class="fin-kpi-value is-positive">${formatCents(overview.otherCreditsCents)}</div>
          <div class="fin-kpi-sub">Sponsors, ground share, etc.</div>
        </div>
        <div class="fin-kpi">
          <div class="fin-kpi-label">Total Expenses</div>
          <div class="fin-kpi-value is-negative">${formatCents(overview.totalExpensesCents)}</div>
          <div class="fin-kpi-sub">${overview.totalBudgetedCents > 0 ? `${overview.budgetUtilizedPct}% of ${formatCents(overview.totalBudgetedCents)} budget` : 'No budget set yet'}</div>
        </div>
        <div class="fin-kpi is-highlight">
          <div class="fin-kpi-label">${doc.status === 'closed' ? 'Closing BofA Balance' : 'Live BofA Balance'}</div>
          <div class="fin-kpi-value">${formatCents(overview.closingBalanceCents)}</div>
          <div class="fin-kpi-sub">${overview.bofaVarianceCents === null ? 'Not verified against BofA yet' : overview.bofaVarianceCents === 0 ? 'Matches BofA checkpoint' : `BofA diff: ${formatCents(overview.bofaVarianceCents, { signed: true })}`}</div>
        </div>
      `;
    }
  }

  // ============================================================================
  // Tab 1: Overview & P&L
  // ============================================================================

  function renderOverviewTab(): void {
    if (!payload?.doc || !payload.selectedSeason) return;
    const { doc, overview, seasons, isSuperAdmin } = payload;
    const isClosed = doc.status === 'closed';

    // Carry-forward chain controls
    const prevSelect = $<HTMLSelectElement>('fin-prev-season');
    const overrideInput = $<HTMLInputElement>('fin-opening-override');
    const overrideWrap = $('fin-opening-override-wrap');
    const saveChainBtn = $<HTMLButtonElement>('fin-save-chain-btn');

    if (prevSelect) {
      prevSelect.innerHTML =
        `<option value="">— Root Season (Manual Opening Balance) —</option>` +
        seasons
          .filter((s) => s.id !== doc.seasonId)
          .map(
            (s) =>
              `<option value="${esc(s.id)}" ${doc.previousSeasonId === s.id ? 'selected' : ''}>${esc(s.name)} (${s.financeStatus === 'closed' ? 'Closed' : 'Open'})</option>`
          )
          .join('');
      prevSelect.disabled = isClosed;
    }
    if (overrideInput) {
      overrideInput.value =
        doc.openingBalanceOverrideCents != null ? centsToFixedDollars(doc.openingBalanceOverrideCents) : '';
      overrideInput.disabled = isClosed;
    }
    if (overrideWrap) {
      overrideWrap.style.display = doc.previousSeasonId ? 'none' : 'block';
    }
    if (saveChainBtn) saveChainBtn.disabled = isClosed;

    // BofA verification checkpoint
    const bofaStatus = $('fin-bofa-status');
    const bofaAmt = $<HTMLInputElement>('fin-bofa-amount');
    const bofaDate = $<HTMLInputElement>('fin-bofa-date');
    const bofaNote = $<HTMLInputElement>('fin-bofa-note');
    if (bofaStatus) {
      if (doc.bofaVerified) {
        const v = overview.bofaVarianceCents ?? 0;
        bofaStatus.innerHTML = `
          <div class="fin-bofa-stamp ${v === 0 ? 'is-ok' : 'is-warn'}">
            <div><strong>Last Verified:</strong> ${formatCents(doc.bofaVerified.balanceCents)} on ${esc(doc.bofaVerified.verifiedDate)}</div>
            <div>${v === 0 ? '✅ Reconciles to the cent with Live Balance' : `⚠️ Variance vs. Live Balance: <strong>${formatCents(v, { signed: true })}</strong> (e.g. uncashed check or unlogged item)`}</div>
            ${doc.bofaVerified.note ? `<div class="fin-muted">${esc(doc.bofaVerified.note)}</div>` : ''}
          </div>
        `;
      } else {
        bofaStatus.innerHTML = `<p class="fin-muted">No BofA balance check recorded for this season yet.</p>`;
      }
    }
    if (bofaAmt) {
      bofaAmt.value = doc.bofaVerified ? centsToFixedDollars(doc.bofaVerified.balanceCents) : '';
    }
    if (bofaDate) {
      bofaDate.value = doc.bofaVerified?.verifiedDate || todayIso();
    }
    if (bofaNote) {
      bofaNote.value = doc.bofaVerified?.note || '';
    }

    // Lock / Unlock controls
    const lockArea = $('fin-lock-area');
    if (lockArea) {
      if (isClosed) {
        lockArea.innerHTML = `
          <p class="fin-muted" style="margin:0 0 10px;">
            Closed on <strong>${esc((doc.closedAt || '').slice(0, 10))}</strong> by <strong>${esc(doc.closedBy || 'Admin')}</strong>.
            Opening: ${formatCents(overview.openingBalanceCents)} · Closing: ${formatCents(overview.closingBalanceCents)}.
          </p>
          ${isSuperAdmin ? `<button type="button" id="fin-unlock-season-btn" class="btn-secondary">🔓 Unlock Season (Super Admin)</button>` : `<span class="fin-muted">Only a Super Admin can unlock a closed season.</span>`}
        `;
        $('fin-unlock-season-btn')?.addEventListener('click', handleUnlockSeason);
      } else {
        lockArea.innerHTML = `
          <p class="fin-muted" style="margin:0 0 10px;">
            Closing locks this season's P&amp;L and snapshots <strong>${formatCents(overview.closingBalanceCents)}</strong> as the next season's Opening Carry-Forward.
          </p>
          <button type="button" id="fin-close-season-btn" class="btn-primary">🔒 Close &amp; Lock Season</button>
        `;
        $('fin-close-season-btn')?.addEventListener('click', handleCloseSeason);
      }
    }

    // Category P&L + Budget vs. Actual
    const catBody = $('fin-overview-categories');
    if (catBody) {
      if (overview.categories.length === 0) {
        catBody.innerHTML = `<tr><td colspan="5" class="fin-empty-cell">No inflows, expenses, or budget lines recorded for this season yet.</td></tr>`;
      } else {
        catBody.innerHTML = overview.categories
          .map((c) => {
            const pct = c.budgetedCents > 0 ? Math.min(100, Math.round((c.actualCents / c.budgetedCents) * 100)) : 0;
            const over = c.budgetedCents > 0 && c.actualCents > c.budgetedCents;
            const varianceCell =
              c.type === 'inflow'
                ? '—'
                : c.budgetedCents > 0
                  ? `
                    <div class="fin-bar-wrap">
                      <div class="fin-bar"><div class="fin-bar-fill ${over ? 'is-over' : ''}" style="width:${pct}%"></div></div>
                      <span class="fin-bar-label ${over ? 'is-negative' : ''}">${Math.round((c.actualCents / c.budgetedCents) * 100)}%</span>
                    </div>
                  `
                  : '<span class="fin-muted">Unbudgeted</span>';
            return `
              <tr>
                <td><span class="fin-pill ${c.type === 'inflow' ? 'is-credit' : 'is-debit'}">${c.type === 'inflow' ? 'Inflow' : 'Outflow'}</span></td>
                <td><strong>${esc(c.label)}</strong> <span class="fin-muted">(${c.count})</span></td>
                <td class="text-right">${c.budgetedCents > 0 ? formatCents(c.budgetedCents) : '—'}</td>
                <td class="text-right ${c.type === 'inflow' ? 'is-positive' : 'is-negative'}"><strong>${formatCents(c.actualCents)}</strong></td>
                <td>${varianceCell}</td>
              </tr>
            `;
          })
          .join('');
      }
    }

    // Project / Event Tags Net Summary
    const tagsEl = $('fin-overview-tags');
    if (tagsEl) {
      if (overview.projectTags.length === 0) {
        tagsEl.innerHTML = `<p class="fin-muted" style="margin:0;">Tag related credits &amp; debits in the Season Ledger (e.g. <code>Anthony Ground</code>, <code>T10 Jerseys</code>) to see net surplus/cost here.</p>`;
      } else {
        tagsEl.innerHTML = `<div class="fin-tag-grid">${overview.projectTags
          .map(
            (t) => `
            <div class="fin-tag-card">
              <div class="fin-tag-title">${esc(t.tag)} <span class="fin-muted">(${t.entryCount})</span></div>
              <div class="fin-tag-row"><span>Credits</span><span class="is-positive">${formatCents(t.creditsCents, { signed: true })}</span></div>
              <div class="fin-tag-row"><span>Debits</span><span class="is-negative">${formatCents(-t.debitsCents)}</span></div>
              <div class="fin-tag-row fin-tag-net"><span>Net</span><strong class="${t.netCents >= 0 ? 'is-positive' : 'is-negative'}">${formatCents(t.netCents, { signed: true })}</strong></div>
            </div>`
          )
          .join('')}</div>`;
      }
    }

    // Team Budget vs Actual
    const teamBody = $('fin-overview-teams');
    if (teamBody) {
      if (overview.byTeam.length === 0) {
        teamBody.innerHTML = `<tr><td colspan="4" class="fin-empty-cell">No team-allocated budget or spend yet.</td></tr>`;
      } else {
        teamBody.innerHTML = overview.byTeam
          .map((t) => {
            const diff = t.budgetedCents - t.actualDebitsCents;
            return `
              <tr>
                <td><strong>${esc(t.team)}</strong></td>
                <td class="text-right">${formatCents(t.budgetedCents)}</td>
                <td class="text-right">${formatCents(t.actualDebitsCents)}</td>
                <td class="text-right ${diff < 0 ? 'is-negative' : 'is-positive'}">${t.budgetedCents > 0 ? formatCents(diff, { signed: true }) : '—'}</td>
              </tr>
            `;
          })
          .join('');
      }
    }
  }

  // ============================================================================
  // Tab 2: Pre-Season Budget Planner
  // ============================================================================

  function renderBudgetTab(): void {
    if (!payload?.doc || !payload.selectedSeason) return;
    const isClosed = payload.doc.status === 'closed';
    const baseTeams = payload.selectedSeason.teams.length > 0 ? payload.selectedSeason.teams : ['All Teams'];
    const extraTeams: string[] = [];
    for (const item of budgetDraftItems) {
      if (item.allocationMode === 'per_team' && item.teamAmountsCents) {
        for (const [k, v] of Object.entries(item.teamAmountsCents)) {
          if (v && !baseTeams.includes(k) && !extraTeams.includes(k)) {
            extraTeams.push(k);
          }
        }
      }
    }
    const teams = [...baseTeams, ...extraTeams];
    const draftBudget = {
      items: budgetDraftItems,
      expectedSponsorshipCents: budgetDraftSponsorCents,
      carryForwardOffsetCents: budgetDraftCarryOffsetCents,
    };
    const computed = computeBudgetTotals(draftBudget, teams);

    // Clone prior season dropdown
    const cloneSelect = $<HTMLSelectElement>('fin-budget-clone-select');
    const cloneBtn = $<HTMLButtonElement>('fin-budget-clone-btn');
    const addBtn = $<HTMLButtonElement>('fin-budget-add-btn');
    const saveBtn = $<HTMLButtonElement>('fin-budget-save-btn');
    if (cloneSelect) {
      const otherSeasons = payload.seasons.filter((s) => s.id !== payload!.selectedSeason!.id && s.hasFinanceData);
      cloneSelect.innerHTML =
        `<option value="">Clone from season…</option>` +
        otherSeasons.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
      cloneSelect.disabled = isClosed || otherSeasons.length === 0;
    }
    if (cloneBtn) cloneBtn.disabled = isClosed;
    if (addBtn) addBtn.disabled = isClosed;
    if (saveBtn) {
      saveBtn.disabled = isClosed;
      saveBtn.textContent = budgetDirty ? 'Save Budget *' : 'Save Budget';
    }

    // Offsets
    const spInput = $<HTMLInputElement>('fin-budget-sponsor');
    const cfInput = $<HTMLInputElement>('fin-budget-carry-offset');
    if (spInput) {
      spInput.value = centsToFixedDollars(budgetDraftSponsorCents);
      spInput.disabled = isClosed;
    }
    if (cfInput) {
      cfInput.value = centsToFixedDollars(budgetDraftCarryOffsetCents);
      cfInput.disabled = isClosed;
    }

    // Matrix Header
    const thead = $('fin-budget-thead');
    if (thead) {
      thead.innerHTML = `
        <tr>
          <th style="min-width:155px;">Category</th>
          <th style="min-width:200px;">Description</th>
          <th style="width:112px;">Split</th>
          <th style="width:84px;">Qty</th>
          <th style="width:108px;">Unit ($)</th>
          ${teams.map((t) => `<th class="text-right" style="min-width:95px;">${esc(t)}</th>`).join('')}
          <th class="text-right" style="min-width:100px;">Total</th>
          <th style="width:44px;"></th>
        </tr>
      `;
    }

    // Matrix Body
    const tbody = $('fin-budget-tbody');
    if (tbody) {
      if (budgetDraftItems.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${teams.length + 7}" class="fin-empty-cell">No budget line items yet. Click <strong>Add Line Item</strong> or clone a previous season's budget.</td></tr>`;
      } else {
        tbody.innerHTML = budgetDraftItems
          .map((item, idx) => {
            const perTeamCells = teams
              .map((t) => {
                if (item.allocationMode === 'per_team') {
                  const val = centsToFixedDollars(item.teamAmountsCents?.[t] || 0);
                  return `<td class="text-right"><input type="number" step="0.01" min="0" class="fin-cell-input text-right" data-bidx="${idx}" data-bteam="${esc(t)}" value="${val}" ${isClosed ? 'disabled' : ''} /></td>`;
                }
                const calc = Math.round((item.qty || 0) * (item.unitPriceCents || 0));
                return `<td class="text-right fin-muted">${formatCents(calc)}</td>`;
              })
              .join('');

            return `
              <tr>
                <td>
                  <select class="fin-cell-select" data-bidx="${idx}" data-bfield="category" ${isClosed ? 'disabled' : ''}>
                    ${DEBIT_CATEGORIES.map((c) => `<option value="${c}" ${item.category === c ? 'selected' : ''}>${esc(FINANCE_CATEGORY_LABELS[c])}</option>`).join('')}
                  </select>
                </td>
                <td><input type="text" class="fin-cell-input" data-bidx="${idx}" data-bfield="description" value="${esc(item.description)}" placeholder="e.g. NCCA Registration" ${isClosed ? 'disabled' : ''} /></td>
                <td>
                  <select class="fin-cell-select" data-bidx="${idx}" data-bfield="allocationMode" ${isClosed ? 'disabled' : ''}>
                    <option value="all_teams" ${item.allocationMode === 'all_teams' ? 'selected' : ''}>All Teams</option>
                    <option value="per_team" ${item.allocationMode === 'per_team' ? 'selected' : ''}>Per Team</option>
                  </select>
                </td>
                <td><input type="number" step="1" min="0" class="fin-cell-input text-right" data-bidx="${idx}" data-bfield="qty" value="${item.qty}" ${isClosed || item.allocationMode === 'per_team' ? 'disabled' : ''} /></td>
                <td><input type="number" step="0.01" min="0" class="fin-cell-input text-right" data-bidx="${idx}" data-bfield="unitPrice" value="${centsToFixedDollars(item.unitPriceCents)}" ${isClosed || item.allocationMode === 'per_team' ? 'disabled' : ''} /></td>
                ${perTeamCells}
                <td class="text-right"><strong>${formatCents(computed.itemTotalsCents[item.id] || 0)}</strong></td>
                <td class="text-center">
                  ${!isClosed ? `<button type="button" class="fin-icon-btn" data-bdel="${idx}" title="Remove row">✕</button>` : ''}
                </td>
              </tr>
            `;
          })
          .join('');
      }

      // Bind inputs inside matrix
      tbody.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-bfield]').forEach((el) => {
        el.addEventListener('change', () => {
          const idx = Number(el.dataset.bidx);
          const field = el.dataset.bfield;
          const item = budgetDraftItems[idx];
          if (!item) return;
          if (field === 'category') item.category = el.value as DebitCategory;
          else if (field === 'description') item.description = el.value;
          else if (field === 'allocationMode') {
            item.allocationMode = el.value === 'per_team' ? 'per_team' : 'all_teams';
            if (item.allocationMode === 'per_team' && !item.teamAmountsCents) {
              const each = Math.round((item.qty || 0) * (item.unitPriceCents || 0));
              item.teamAmountsCents = Object.fromEntries(teams.map((t) => [t, each]));
            }
          } else if (field === 'qty') item.qty = Math.max(0, Number(el.value) || 0);
          else if (field === 'unitPrice') item.unitPriceCents = Math.max(0, parseDollarsToCents(el.value) ?? 0);
          budgetDirty = true;
          renderBudgetTab();
        });
      });
      tbody.querySelectorAll<HTMLInputElement>('[data-bteam]').forEach((el) => {
        el.addEventListener('change', () => {
          const idx = Number(el.dataset.bidx);
          const tName = el.dataset.bteam || '';
          const item = budgetDraftItems[idx];
          if (!item) return;
          item.teamAmountsCents = item.teamAmountsCents || {};
          item.teamAmountsCents[tName] = Math.max(0, parseDollarsToCents(el.value) ?? 0);
          budgetDirty = true;
          renderBudgetTab();
        });
      });
      tbody.querySelectorAll<HTMLButtonElement>('[data-bdel]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.bdel);
          budgetDraftItems.splice(idx, 1);
          budgetDirty = true;
          renderBudgetTab();
        });
      });
    }

    // Matrix Footer
    const tfoot = $('fin-budget-tfoot');
    if (tfoot) {
      tfoot.innerHTML = `
        <tr class="fin-total-row">
          <td colspan="5"><strong>Anticipated Total</strong></td>
          ${teams.map((t) => `<td class="text-right"><strong>${formatCents(computed.teamTotalsCents[t] || 0)}</strong></td>`).join('')}
          <td class="text-right"><strong>${formatCents(computed.grandTotalCents)}</strong></td>
          <td></td>
        </tr>
      `;
    }

    // Break-Even Table
    const beBody = $('fin-breakeven-tbody');
    const netEl = $('fin-budget-net-collect');
    if (netEl) netEl.textContent = formatCents(computed.netToCollectCents);
    if (beBody) {
      beBody.innerHTML = computed.breakEvenByHeadcount
        .map(
          (row) => `
          <tr>
            <td><strong>${row.headcount} Full-Time Players</strong></td>
            <td class="text-right"><strong>${formatCents(row.feePerPlayerCents)}</strong> / member</td>
          </tr>`
        )
        .join('');
    }
  }

  // ============================================================================
  // Tab 3: Season Dues
  // ============================================================================

  function renderDuesTab(): void {
    if (!payload?.doc) return;
    const { doc, duesComputed } = payload;
    const isClosed = doc.status === 'closed';

    const ftInput = $<HTMLInputElement>('fin-default-ft');
    const ptInput = $<HTMLInputElement>('fin-default-pt');
    const saveDefaultsBtn = $<HTMLButtonElement>('fin-save-defaults-btn');
    if (ftInput) {
      ftInput.value = centsToFixedDollars(doc.defaults.fullTimeFeeCents);
      ftInput.disabled = isClosed;
    }
    if (ptInput) {
      ptInput.value = centsToFixedDollars(doc.defaults.partTimeGameFeeCents);
      ptInput.disabled = isClosed;
    }
    if (saveDefaultsBtn) saveDefaultsBtn.disabled = isClosed;

    ['fin-pop-core-btn', 'fin-pop-active-btn', 'fin-add-dues-btn', 'fin-import-dues-btn'].forEach((id) => {
      const b = $<HTMLButtonElement>(id);
      if (b) b.disabled = isClosed;
    });

    const filtered = duesComputed.filter((d) => {
      if (duesSearch) {
        const q = duesSearch.toLowerCase();
        if (!d.playerName.toLowerCase().includes(q) && !(d.teamHint || '').toLowerCase().includes(q)) return false;
      }
      if (duesFilter === 'unpaid') return d.balanceDueCents > 0;
      if (duesFilter === 'full_time') return d.tier === 'full_time';
      if (duesFilter === 'part_time') return d.tier === 'part_time';
      if (duesFilter === 'waived') return d.tier === 'waived_sponsor' || d.tier === 'waived_student' || d.tier === 'concession';
      if (duesFilter === 'not_playing') return d.tier === 'not_playing';
      return true;
    });

    // Update bulk bar
    const bulkBar = $('fin-bulk-bar');
    const bulkCount = $('fin-bulk-count');
    if (bulkBar && bulkCount) {
      bulkBar.style.display = selectedDuesIds.size > 0 ? 'flex' : 'none';
      bulkCount.textContent = String(selectedDuesIds.size);
    }

    const tbody = $('fin-dues-tbody');
    if (!tbody) return;

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="fin-empty-cell">${duesComputed.length === 0 ? 'No players added to this season yet. Click <strong>Populate Core Roster</strong>, <strong>Add Player</strong>, or <strong>Import CSV</strong>.' : 'No players match the current filter.'}</td></tr>`;
      return;
    }

    const statusBadge = (d: PlayerDuesComputed) => {
      if (d.status === 'paid') return `<span class="fin-pill is-credit">Paid</span>`;
      if (d.status === 'settled_later') {
        return `<span class="fin-pill is-settled" title="Cash posted to active season">Paid (${esc(d.settledLaterSeasonNames.join(', '))})</span>`;
      }
      if (d.status === 'partial') return `<span class="fin-pill is-warn">Partial</span>`;
      if (d.status === 'waived') return `<span class="fin-pill is-neutral">Waived</span>`;
      if (d.status === 'not_playing') return `<span class="fin-pill is-neutral">Not Playing</span>`;
      return `<span class="fin-pill is-debit">Unpaid</span>`;
    };

    tbody.innerHTML = filtered
      .map((d) => {
        const canQuickPay = d.balanceDueCents > 0;
        const expectedSub =
          d.tier === 'part_time'
            ? `<div class="fin-muted" style="font-size:11px;">${d.billablePtGames} game${d.billablePtGames === 1 ? '' : 's'} × ${formatCents(d.ptRateCents)}</div>`
            : '';
        return `
          <tr>
            <td class="text-center">
              ${canQuickPay ? `<input type="checkbox" class="fin-dues-check" data-dues-id="${esc(d.id)}" ${selectedDuesIds.has(d.id) ? 'checked' : ''} />` : ''}
            </td>
            <td>
              <strong>${esc(d.playerName)}</strong>
              ${d.teamHint ? `<div class="fin-muted" style="font-size:11px;">${esc(d.teamHint)}</div>` : ''}
            </td>
            <td><span class="fin-tier-tag">${esc(DUES_TIER_LABELS[d.tier])}</span></td>
            <td class="text-right">${formatCents(d.expectedCents)}${expectedSub}</td>
            <td class="text-right">${d.rolloverCents > 0 ? `<span class="fin-muted">${formatCents(d.rolloverCents)}</span>` : '—'}</td>
            <td class="text-right is-positive"><strong>${formatCents(d.cashPaidInSeasonCents + d.settledLaterCents)}</strong></td>
            <td class="text-right ${d.balanceDueCents > 0 ? 'is-negative' : ''}"><strong>${formatCents(d.balanceDueCents)}</strong></td>
            <td>${statusBadge(d)}</td>
            <td class="fin-actions-cell">
              ${canQuickPay ? `<button type="button" class="fin-btn-quickpay" data-quickpay-id="${esc(d.id)}" data-quickpay-amt="${d.balanceDueCents}" data-quickpay-kind="${d.tier === 'part_time' ? 'pt_game_fee' : 'season_fee'}">Mark Paid (${formatCents(d.balanceDueCents)})</button>` : ''}
              <button type="button" class="fin-btn-sm" data-manage-dues="${esc(d.id)}">Manage</button>
            </td>
          </tr>
        `;
      })
      .join('');

    // Wire checkboxes, quick pay, manage drawer
    tbody.querySelectorAll<HTMLInputElement>('.fin-dues-check').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = cb.dataset.duesId!;
        if (cb.checked) selectedDuesIds.add(id);
        else selectedDuesIds.delete(id);
        renderDuesTab();
      });
    });

    tbody.querySelectorAll<HTMLButtonElement>('[data-quickpay-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const duesId = btn.dataset.quickpayId!;
        const amountCents = Number(btn.dataset.quickpayAmt);
        const kind = btn.dataset.quickpayKind as 'season_fee' | 'pt_game_fee';
        if (isClosed) {
          if (!confirm(`This season is Closed. Recording ${formatCents(amountCents)} will mark the player settled here and post the cash credit into your active Open season's ledger. Continue?`)) {
            return;
          }
        }
        btn.disabled = true;
        try {
          const res = await apiJson<{ routedToSeasonName?: string | null }>('/.netlify/functions/finance-dues-save', {
            method: 'POST',
            body: JSON.stringify({
              seasonId: currentSeasonId,
              action: 'record_payment',
              duesId,
              amountCents,
              kind,
              date: todayIso(),
              method: 'zelle',
            }),
          });
              showToast(
                res.routedToSeasonName
                  ? `Payment recorded & cash routed to ${res.routedToSeasonName}`
                  : `Marked paid (${formatCents(amountCents)})`
              );
              await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Failed to mark paid', 'error');
              btn.disabled = false;
            }
      });
    });

    tbody.querySelectorAll<HTMLButtonElement>('[data-manage-dues]').forEach((btn) => {
      btn.addEventListener('click', () => openDuesModal(btn.dataset.manageDues!));
    });
  }

  // ============================================================================
  // Tab 4: Season Ledger & Pending Umpiring Reimbursements
  // ============================================================================

  function renderLedgerTab(): void {
    if (!payload?.doc || !payload.selectedSeason) return;
    const { doc, overview, pendingUmpiring, selectedSeason } = payload;
    const isClosed = doc.status === 'closed';

    ['fin-add-ledger-btn', 'fin-import-ledger-btn'].forEach((id) => {
      const b = $<HTMLButtonElement>(id);
      if (b) b.disabled = isClosed;
    });

    // Pending Umpiring Reimbursements Banner
    const umpPanel = $('fin-umpiring-pending');
    if (umpPanel) {
      if (pendingUmpiring.length === 0) {
        umpPanel.style.display = 'none';
      } else {
        const totalPending = pendingUmpiring.reduce((s, g) => s + g.totalAmountCents, 0);
        umpPanel.style.display = 'block';
        umpPanel.innerHTML = `
          <details class="fin-ump-details" open>
            <summary class="fin-ump-summary">
              <span>⚖️ <strong>Pending Umpiring Reimbursements</strong> (${pendingUmpiring.length} payee${pendingUmpiring.length === 1 ? '' : 's'} · <strong>${formatCents(totalPending)}</strong> unsettled)</span>
              <span class="fin-muted">Pulled from /admin/availability &amp; /admin/umpiring (read-only)</span>
            </summary>
            <div class="fin-ump-list">
              ${pendingUmpiring
                .map(
                  (g, idx) => `
                  <div class="fin-ump-row">
                    <div>
                      <strong>${esc(g.payeeName)}</strong>
                      <span class="fin-tier-tag">${g.payeeKind === 'player' ? 'GSCC Player' : 'External'}</span>
                      <span class="fin-muted">${esc(g.teams.join(', '))} · ${g.items.length} game${g.items.length === 1 ? '' : 's'}</span>
                      <div class="fin-muted" style="font-size:12px;">${g.items.slice(0, 4).map((i) => `${esc(i.matchLabel)} (${formatCents(i.amountCents)})`).join(' · ')}${g.items.length > 4 ? ` + ${g.items.length - 4} more` : ''}</div>
                    </div>
                    <button type="button" class="btn-primary fin-btn-sm" data-settle-ump="${idx}" ${isClosed ? 'disabled' : ''}>
                      Reimburse &amp; Post (${formatCents(g.totalAmountCents)})
                    </button>
                  </div>`
                )
                .join('')}
            </div>
          </details>
        `;
        umpPanel.querySelectorAll<HTMLButtonElement>('[data-settle-ump]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const g = pendingUmpiring[Number(btn.dataset.settleUmp)];
            if (g) openLedgerModal(null, g);
          });
        });
      }
    }

    // Populate filter dropdowns dynamically (resetting any filter value not present in this season)
    const catFilter = $<HTMLSelectElement>('fin-ledger-cat-filter');
    if (catFilter) {
      const validCats = Object.keys(FINANCE_CATEGORY_LABELS).filter((k) => k !== 'member_dues');
      if (ledgerCategoryFilter !== 'all' && !validCats.includes(ledgerCategoryFilter)) {
        ledgerCategoryFilter = 'all';
      }
      catFilter.innerHTML =
        `<option value="all">All Categories</option>` +
        Object.entries(FINANCE_CATEGORY_LABELS)
          .filter(([k]) => k !== 'member_dues')
          .map(([k, label]) => `<option value="${k}" ${ledgerCategoryFilter === k ? 'selected' : ''}>${esc(label)}</option>`)
          .join('');
    }
    const teamFilter = $<HTMLSelectElement>('fin-ledger-team-filter');
    if (teamFilter) {
      const teamOpts = [
        'All Teams',
        ...new Set([
          ...selectedSeason.teams,
          ...(doc.ledger || []).map((e) => (e.team || '').trim()).filter(Boolean),
        ]),
      ];
      if (ledgerTeamFilter !== 'all' && !teamOpts.includes(ledgerTeamFilter)) {
        ledgerTeamFilter = 'all';
      }
      teamFilter.innerHTML =
        `<option value="all">All Team Filters</option>` +
        teamOpts.map((t) => `<option value="${esc(t)}" ${ledgerTeamFilter === t ? 'selected' : ''}>${esc(t)}</option>`).join('');
    }
    const tagFilter = $<HTMLSelectElement>('fin-ledger-tag-filter');
    if (tagFilter) {
      const tags = [...new Set((doc.ledger || []).map((e) => (e.projectTag || '').trim()).filter(Boolean))].sort();
      if (ledgerTagFilter !== 'all' && !tags.includes(ledgerTagFilter)) {
        ledgerTagFilter = 'all';
      }
      tagFilter.innerHTML =
        `<option value="all">All Event Tags</option>` +
        tags.map((t) => `<option value="${esc(t)}" ${ledgerTagFilter === t ? 'selected' : ''}>${esc(t)}</option>`).join('');
    }

    // Sort chronologically to compute accurate running ledger balance
    const chronological = [...(doc.ledger || [])].sort(
      (a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt)
    );
    let running = overview.openingBalanceCents + overview.seasonDuesCollectedCents;
    // Note: PT dues collected inside Dues tab (not ledger) are also part of BofA opening pool for running balance
    let duesPtCash = 0;
    for (const d of Object.values(doc.dues || {})) {
      for (const p of d.payments || []) {
        if (!p.voidedAt && !p.settledInSeasonId && (p.kind === 'pt_game_fee' || d.tier === 'part_time')) {
          duesPtCash += Math.round(p.amountCents || 0);
        }
      }
    }
    running += duesPtCash;

    const withRunning = chronological.map((entry) => {
      if (!entry.voidedAt) {
        running += entry.type === 'credit' ? entry.amountCents : -entry.amountCents;
      }
      return { entry, runningCents: running };
    });

    const filtered = withRunning.filter(({ entry }) => {
      if (!showVoidedLedger && entry.voidedAt) return false;
      if (ledgerTypeFilter !== 'all' && entry.type !== ledgerTypeFilter) return false;
      if (ledgerCategoryFilter !== 'all' && entry.category !== ledgerCategoryFilter) return false;
      if (ledgerTeamFilter !== 'all' && entry.team !== ledgerTeamFilter) return false;
      if (ledgerTagFilter !== 'all' && (entry.projectTag || '').trim() !== ledgerTagFilter) return false;
      if (ledgerSearch) {
        const q = ledgerSearch.toLowerCase();
        const hay = `${entry.description} ${entry.counterparty || ''} ${entry.remarks || ''} ${entry.projectTag || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const tbody = $('fin-ledger-tbody');
    if (!tbody) return;
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="fin-empty-cell">${chronological.length === 0 ? 'No ledger entries yet. Click <strong>Add Entry</strong> or <strong>Import CSV</strong>.' : 'No ledger entries match your filters.'}</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map(({ entry, runningCents }) => {
        const isVoided = !!entry.voidedAt;
        const badges = [
          entry.projectTag ? `<span class="fin-tag-pill">#${esc(entry.projectTag)}</span>` : '',
          entry.settledSourceKeys?.length ? `<span class="fin-tag-pill is-ump">Umpiring Sync (${entry.settledSourceKeys.length})</span>` : '',
          entry.sourceClosedSeasonId ? `<span class="fin-tag-pill is-settled">Prior Season Straggler</span>` : '',
          isVoided ? `<span class="fin-pill is-neutral">Voided</span>` : '',
        ]
          .filter(Boolean)
          .join(' ');
        const qtyStr =
          entry.qty != null && entry.unitPriceCents != null
            ? `${entry.qty} × ${formatCents(entry.unitPriceCents)}`
            : '—';

        return `
          <tr class="${isVoided ? 'is-voided-row' : ''}">
            <td style="white-space:nowrap;">${esc(entry.date)}</td>
            <td>
              <strong>${esc(entry.description)}</strong> ${badges}
              <div class="fin-muted" style="font-size:12px;">
                ${entry.counterparty ? `${esc(entry.counterparty)} · ` : ''}${esc(PAYMENT_METHOD_LABELS[entry.method] || entry.method)}${entry.remarks ? ` · ${esc(entry.remarks)}` : ''}
                ${isVoided ? `<div><em>Voided by ${esc(entry.voidedBy)}: ${esc(entry.voidReason)}</em></div>` : ''}
              </div>
            </td>
            <td>${esc(FINANCE_CATEGORY_LABELS[entry.category] || entry.category)}</td>
            <td>${esc(entry.team)}</td>
            <td class="text-right fin-muted" style="white-space:nowrap;">${qtyStr}</td>
            <td class="text-right is-negative">${entry.type === 'debit' ? `<strong>${formatCents(entry.amountCents)}</strong>` : '—'}</td>
            <td class="text-right is-positive">${entry.type === 'credit' ? `<strong>${formatCents(entry.amountCents)}</strong>` : '—'}</td>
            <td class="text-right" style="white-space:nowrap;">${isVoided ? '—' : formatCents(runningCents)}</td>
            <td class="fin-actions-cell">
              ${!isClosed && !isVoided && !entry.sourceClosedSeasonId ? `<button type="button" class="fin-btn-sm" data-led-edit="${esc(entry.id)}">Edit</button>` : ''}
              ${!isClosed && !isVoided ? `<button type="button" class="fin-btn-sm is-danger" data-led-void="${esc(entry.id)}">Void</button>` : ''}
              ${!isClosed && isVoided ? `<button type="button" class="fin-btn-sm" data-led-restore="${esc(entry.id)}">Restore</button>` : ''}
              <button type="button" class="fin-btn-sm" data-led-hist="${esc(entry.id)}">Log</button>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll<HTMLButtonElement>('[data-led-edit]').forEach((b) => {
      b.addEventListener('click', () => {
        const entry = doc.ledger.find((e) => e.id === b.dataset.ledEdit);
        if (entry) openLedgerModal(entry);
      });
    });
    tbody.querySelectorAll<HTMLButtonElement>('[data-led-void]').forEach((b) => {
      b.addEventListener('click', () => handleVoidLedger(b.dataset.ledVoid!));
    });
    tbody.querySelectorAll<HTMLButtonElement>('[data-led-restore]').forEach((b) => {
      b.addEventListener('click', () => handleRestoreLedger(b.dataset.ledRestore!));
    });
    tbody.querySelectorAll<HTMLButtonElement>('[data-led-hist]').forEach((b) => {
      b.addEventListener('click', () => {
        const entry = doc.ledger.find((e) => e.id === b.dataset.ledHist);
        if (entry) openHistoryModal(`History — ${entry.description}`, entry.history || []);
      });
    });
  }

  // ============================================================================
  // Modals: Dues Detail, Ledger Entry, History, Annual Report, CSV Import, Push
  // ============================================================================

  function openDuesModal(duesId: string | null): void {
    if (!payload?.doc) return;
    const isClosed = payload.doc.status === 'closed';
    const rec = duesId ? payload.doc.dues[duesId] : null;
    const computed = duesId ? payload.duesComputed.find((d) => d.id === duesId) : null;

    const title = $('fin-dues-modal-title');
    if (title) title.textContent = rec ? `Manage Dues — ${rec.playerName}` : 'Add Player to Season Dues';

    const form = $<HTMLFormElement>('fin-dues-form');
    if (!form) return;

    const playerSelectWrap = $('fin-dues-player-pick-wrap');
    const playerSelect = $<HTMLSelectElement>('fin-dues-player-pick');
    const nameInput = $<HTMLInputElement>('fin-dues-name');

    if (playerSelectWrap && playerSelect) {
      if (rec) {
        playerSelectWrap.style.display = 'none';
      } else {
        playerSelectWrap.style.display = 'block';
        const existingIds = new Set(Object.keys(payload.doc.dues || {}));
        const available = payload.rosterPlayers.filter((p) => !existingIds.has(p.id));
        playerSelect.innerHTML =
          `<option value="">— Pick from GSCC Players (or type custom name below) —</option>` +
          available
            .map(
              (p) =>
                `<option value="${esc(p.id)}" data-name="${esc(p.name)}" data-teams="${esc(p.coreTeams.join(', '))}">${esc(p.name)}${p.coreTeams.length ? ` (${esc(p.coreTeams.join(', '))})` : ''}</option>`
            )
            .join('');
      }
    }

    ($<HTMLInputElement>('fin-dues-id')!).value = rec?.id || '';
    ($<HTMLInputElement>('fin-dues-playerId')!).value = rec?.playerId || '';
    if (nameInput) {
      nameInput.value = rec?.playerName || '';
      nameInput.readOnly = !!rec;
    }
    ($<HTMLInputElement>('fin-dues-team')!).value = rec?.teamHint || '';
    const tierEl = $<HTMLSelectElement>('fin-dues-tier')!;
    tierEl.innerHTML = DUES_TIERS.map((t) => `<option value="${t}" ${(rec?.tier || 'full_time') === t ? 'selected' : ''}>${esc(DUES_TIER_LABELS[t])}</option>`).join('');
    ($<HTMLInputElement>('fin-dues-expected')!).value = centsToFixedDollars(
      rec ? rec.expectedFeeCents : payload.doc.defaults.fullTimeFeeCents
    );
    ($<HTMLInputElement>('fin-dues-reason')!).value = rec?.feeReason || '';
    ($<HTMLInputElement>('fin-dues-rollover')!).value = centsToFixedDollars(rec?.rolloverCreditCents || 0);
    ($<HTMLInputElement>('fin-dues-rollover-note')!).value = rec?.rolloverNote || '';
    ($<HTMLInputElement>('fin-dues-pt-adj')!).value = String(rec?.ptGameAdjustment || 0);
    ($<HTMLInputElement>('fin-dues-notes')!).value = rec?.notes || '';

    const ptInfo = $('fin-dues-pt-info');
    if (ptInfo) {
      ptInfo.textContent = computed
        ? `Auto-counted from /admin/availability: ${computed.gamesPlayed} game(s) played → ${computed.billablePtGames} billable × ${formatCents(computed.ptRateCents)}.`
        : 'For Part-Time players, games played are auto-counted from /admin/availability.';
    }

    const saveDuesBtn = $<HTMLButtonElement>('fin-dues-save-btn');
    if (saveDuesBtn) saveDuesBtn.disabled = isClosed;

    // Payment sub-section (only when editing an existing player dues record)
    const paySection = $('fin-dues-payments-section');
    const payList = $('fin-dues-payments-list');
    const payAmt = $<HTMLInputElement>('fin-pay-amount');
    const payDate = $<HTMLInputElement>('fin-pay-date');
    const payMethod = $<HTMLSelectElement>('fin-pay-method');
    const payKind = $<HTMLSelectElement>('fin-pay-kind');
    const payNote = $<HTMLInputElement>('fin-pay-note');

    if (paySection) paySection.style.display = rec ? 'block' : 'none';
    if (rec && computed) {
      if (payAmt) payAmt.value = computed.balanceDueCents > 0 ? centsToFixedDollars(computed.balanceDueCents) : '';
      if (payDate) payDate.value = todayIso();
      if (payMethod) {
        payMethod.innerHTML = PAYMENT_METHODS.map((m) => `<option value="${m}">${esc(PAYMENT_METHOD_LABELS[m])}</option>`).join('');
      }
      if (payKind) payKind.value = rec.tier === 'part_time' ? 'pt_game_fee' : 'season_fee';
      if (payNote) payNote.value = '';

      if (payList) {
        const payments = rec.payments || [];
        if (payments.length === 0) {
          payList.innerHTML = `<p class="fin-muted" style="margin:6px 0;">No cash payments recorded yet.</p>`;
        } else {
          payList.innerHTML = payments
            .map(
              (p) => `
              <div class="fin-pay-item ${p.voidedAt ? 'is-voided-row' : ''}">
                <div>
                  <strong>${formatCents(p.amountCents)}</strong> · ${esc(p.date)} · ${esc(PAYMENT_METHOD_LABELS[p.method] || p.method)}
                  ${p.settledInSeasonName ? `<span class="fin-pill is-settled">Settled in ${esc(p.settledInSeasonName)}</span>` : ''}
                  ${p.voidedAt ? `<span class="fin-pill is-neutral">Voided: ${esc(p.voidReason)}</span>` : ''}
                  ${p.note ? `<div class="fin-muted" style="font-size:12px;">${esc(p.note)}</div>` : ''}
                </div>
                ${!p.voidedAt && (!isClosed || p.settledInSeasonId) ? `<button type="button" class="fin-btn-sm is-danger" data-void-pay="${esc(p.id)}" data-void-dues="${esc(rec.id)}">Void</button>` : ''}
              </div>`
            )
            .join('');
          payList.querySelectorAll<HTMLButtonElement>('[data-void-pay]').forEach((b) => {
            b.addEventListener('click', () => handleVoidPayment(b.dataset.voidDues!, b.dataset.voidPay!));
          });
        }
      }
    }

    const histBtn = $<HTMLButtonElement>('fin-dues-history-btn');
    if (histBtn) {
      histBtn.style.display = rec ? 'inline-block' : 'none';
      histBtn.onclick = () => rec && openHistoryModal(`Dues History — ${rec.playerName}`, rec.history || []);
    }

    openModal('fin-dues-modal');
  }

  function openLedgerModal(
    entry: LedgerEntry | null,
    umpiringGroup?: PendingUmpiringGroup
  ): void {
    if (!payload?.selectedSeason) return;
    const teams = ['All Teams', ...payload.selectedSeason.teams];
    const title = $('fin-ledger-modal-title');
    if (title) {
      title.textContent = umpiringGroup
        ? `Reimburse Umpiring — ${umpiringGroup.payeeName}`
        : entry
          ? 'Edit Ledger Entry'
          : 'Add Ledger Entry';
    }

    ($<HTMLInputElement>('fin-led-id')!).value = entry?.id || '';
    ($<HTMLInputElement>('fin-led-settled-keys')!).value = umpiringGroup
      ? JSON.stringify(umpiringGroup.items.map((i) => i.sourceKey))
      : '';
    ($<HTMLInputElement>('fin-led-date')!).value = entry?.date || todayIso();

    const typeSel = $<HTMLSelectElement>('fin-led-type')!;
    typeSel.value = umpiringGroup ? 'debit' : entry?.type || 'debit';
    populateLedgerCategorySelect(typeSel.value as 'debit' | 'credit', umpiringGroup ? 'umpiring_fees' : entry?.category);

    const teamSel = $<HTMLSelectElement>('fin-led-team')!;
    const defaultTeam =
      umpiringGroup && umpiringGroup.teams.length === 1
        ? umpiringGroup.teams[0]
        : entry?.team || 'All Teams';
    teamSel.innerHTML = teams
      .map((t) => `<option value="${esc(t)}" ${t === defaultTeam ? 'selected' : ''}>${esc(t)}</option>`)
      .join('');

    ($<HTMLInputElement>('fin-led-desc')!).value = umpiringGroup
      ? `Umpiring reimbursement — ${umpiringGroup.payeeName} (${umpiringGroup.items.length} game${umpiringGroup.items.length === 1 ? '' : 's'})`
      : entry?.description || '';
    ($<HTMLInputElement>('fin-led-counterparty')!).value = umpiringGroup
      ? umpiringGroup.payeeName
      : entry?.counterparty || '';
    ($<HTMLInputElement>('fin-led-qty')!).value = entry?.qty != null ? String(entry.qty) : '';
    ($<HTMLInputElement>('fin-led-unit')!).value =
      entry?.unitPriceCents != null ? centsToFixedDollars(entry.unitPriceCents) : '';
    ($<HTMLInputElement>('fin-led-amount')!).value = umpiringGroup
      ? centsToFixedDollars(umpiringGroup.totalAmountCents)
      : entry
        ? centsToFixedDollars(entry.amountCents)
        : '';

    const methodSel = $<HTMLSelectElement>('fin-led-method')!;
    methodSel.innerHTML = PAYMENT_METHODS.map(
      (m) => `<option value="${m}" ${(entry?.method || 'zelle') === m ? 'selected' : ''}>${esc(PAYMENT_METHOD_LABELS[m])}</option>`
    ).join('');

    ($<HTMLInputElement>('fin-led-tag')!).value = entry?.projectTag || '';
    ($<HTMLInputElement>('fin-led-remarks')!).value = umpiringGroup
      ? umpiringGroup.items.map((i) => `${i.matchLabel}: ${formatCents(i.amountCents)}`).join('; ')
      : entry?.remarks || '';

    const umpNotice = $('fin-led-ump-notice');
    if (umpNotice) {
      if (umpiringGroup) {
        umpNotice.style.display = 'block';
        umpNotice.textContent = `Settling ${umpiringGroup.items.length} umpiring record(s) totaling ${formatCents(umpiringGroup.totalAmountCents)}. You can adjust the final paid amount above before posting.`;
      } else {
        umpNotice.style.display = 'none';
      }
    }

    openModal('fin-ledger-modal');
  }

  function populateLedgerCategorySelect(type: 'debit' | 'credit', selected?: FinanceCategory): void {
    const sel = $<HTMLSelectElement>('fin-led-category');
    if (!sel) return;
    const list = type === 'credit' ? CREDIT_CATEGORIES : DEBIT_CATEGORIES;
    sel.innerHTML = list
      .map((c) => `<option value="${c}" ${selected === c ? 'selected' : ''}>${esc(FINANCE_CATEGORY_LABELS[c])}</option>`)
      .join('');
  }

  function openHistoryModal(title: string, items: FinanceHistoryItem[]): void {
    const t = $('fin-history-title');
    const body = $('fin-history-body');
    if (t) t.textContent = title;
    if (body) {
      if (!items.length) {
        body.innerHTML = `<p class="fin-muted">No history entries recorded.</p>`;
      } else {
        body.innerHTML = [...items]
          .reverse()
          .map(
            (h) => `
            <div class="fin-hist-item">
              <div class="fin-hist-meta"><strong>${esc(h.action.toUpperCase())}</strong> · ${esc(h.by)} · ${esc(h.at.slice(0, 19).replace('T', ' '))}</div>
              <div>${esc(h.summary)}</div>
            </div>`
          )
          .join('');
      }
    }
    openModal('fin-history-modal');
  }

  // ============================================================================
  // Action Handlers
  // ============================================================================

  async function handleCloseSeason(): Promise<void> {
    if (!payload?.doc) return;
    if (!confirm(`Close and lock "${payload.doc.seasonName}"? This freezes its P&L and snapshots ${formatCents(payload.overview.closingBalanceCents)} as the carry-forward for the next season.`)) {
      return;
    }
    const btn = $<HTMLButtonElement>('fin-close-season-btn');
    await withActionLock('close_season', btn, async () => {
      try {
        await apiJson('/.netlify/functions/finance-season-config', {
          method: 'POST',
          body: JSON.stringify({ seasonId: currentSeasonId, action: 'close_season' }),
        });
        showToast('Season closed & locked');
        await loadSeason(currentSeasonId);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to close season', 'error');
      }
    });
  }

  async function handleUnlockSeason(): Promise<void> {
    const reason = prompt('Super Admin Unlock — enter a reason for reopening this closed season (recorded in audit history):');
    if (!reason || !reason.trim()) return;
    const btn = $<HTMLButtonElement>('fin-unlock-season-btn');
    await withActionLock(
      'unlock_season',
      btn,
      async () => {
        try {
          await apiJson('/.netlify/functions/finance-season-config', {
            method: 'POST',
            body: JSON.stringify({ seasonId: currentSeasonId, action: 'unlock_season', reason: reason.trim() }),
          });
          showToast('Season unlocked');
          await loadSeason(currentSeasonId);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to unlock season', 'error');
        }
      },
      { allowWhenClosed: true }
    );
  }

  async function handleVoidPayment(duesId: string, paymentId: string): Promise<void> {
    const reason = prompt('Enter reason for voiding this payment (preserved in permanent history):');
    if (!reason || !reason.trim()) return;
    await withActionLock(
      `void_payment:${paymentId}`,
      null,
      async () => {
        try {
          await apiJson('/.netlify/functions/finance-dues-save', {
            method: 'POST',
            body: JSON.stringify({ seasonId: currentSeasonId, action: 'void_payment', duesId, paymentId, reason: reason.trim() }),
          });
          showToast('Payment voided');
          closeModal('fin-dues-modal');
          await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to void payment', 'error');
        }
      },
      { allowWhenClosed: true }
    );
  }

  async function handleVoidLedger(entryId: string): Promise<void> {
    const reason = prompt('Enter reason for voiding this ledger entry (record stays in history):');
    if (!reason || !reason.trim()) return;
    await withActionLock(`void_ledger:${entryId}`, null, async () => {
      try {
        await apiJson('/.netlify/functions/finance-ledger-save', {
          method: 'POST',
          body: JSON.stringify({ seasonId: currentSeasonId, action: 'void', entryId, reason: reason.trim() }),
        });
        showToast('Ledger entry voided');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to void entry', 'error');
      }
    });
  }

  async function handleRestoreLedger(entryId: string): Promise<void> {
    await withActionLock(`restore_ledger:${entryId}`, null, async () => {
      try {
        await apiJson('/.netlify/functions/finance-ledger-save', {
          method: 'POST',
          body: JSON.stringify({ seasonId: currentSeasonId, action: 'restore', entryId }),
        });
        showToast('Ledger entry restored');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to restore entry', 'error');
      }
    });
  }

  async function loadAnnualReport(year: number): Promise<void> {
    const seq = ++annualLoadSeq;
    const body = $('fin-annual-body');
    if (body) body.innerHTML = `<p class="fin-muted">Loading ${year} cash-basis report…</p>`;
    try {
      const data = await apiJson<{ report: AnnualCashReport; availableYears: number[] }>(
        `/.netlify/functions/finance-annual-report?year=${year}`
      );
      if (seq !== annualLoadSeq) return;
      currentAnnualReport = data.report;
      const yearSel = $<HTMLSelectElement>('fin-annual-year');
      if (yearSel) {
        yearSel.innerHTML = data.availableYears
          .map((y) => `<option value="${y}" ${y === year ? 'selected' : ''}>${y} (Jan 1 – Dec 31)</option>`)
          .join('');
      }
      if (body) {
        const r = data.report;
        body.innerHTML = `
          <div class="fin-annual-kpis">
            <div class="fin-kpi"><div class="fin-kpi-label">Cash Inflows (${r.calendarYear})</div><div class="fin-kpi-value is-positive">${formatCents(r.totalInflowsCents)}</div></div>
            <div class="fin-kpi"><div class="fin-kpi-label">Cash Outflows (${r.calendarYear})</div><div class="fin-kpi-value is-negative">${formatCents(r.totalOutflowsCents)}</div></div>
            <div class="fin-kpi is-highlight"><div class="fin-kpi-label">Net Cash Flow</div><div class="fin-kpi-value">${formatCents(r.netCashFlowCents, { signed: true })}</div></div>
          </div>
          <p class="fin-muted" style="font-size:12px;margin:8px 0 14px;">Strictly cash-basis by transaction date (Jan 1 – Dec 31, ${r.calendarYear}). Rollover credits, waivers, and voided items are excluded for 501(c)(3) compliance.</p>
          <div class="fin-two-col">
            <div>
              <h4 class="fin-subhead">Cash Inflows by Category</h4>
              <table class="fin-table">
                <tbody>${r.inflowsByCategory.length ? r.inflowsByCategory.map((c) => `<tr><td>${esc(c.label)} <span class="fin-muted">(${c.count})</span></td><td class="text-right is-positive"><strong>${formatCents(c.amountCents)}</strong></td></tr>`).join('') : `<tr><td colspan="2" class="fin-muted">No inflows in ${r.calendarYear}</td></tr>`}</tbody>
              </table>
            </div>
            <div>
              <h4 class="fin-subhead">Cash Outflows by Category</h4>
              <table class="fin-table">
                <tbody>${r.outflowsByCategory.length ? r.outflowsByCategory.map((c) => `<tr><td>${esc(c.label)} <span class="fin-muted">(${c.count})</span></td><td class="text-right is-negative"><strong>${formatCents(c.amountCents)}</strong></td></tr>`).join('') : `<tr><td colspan="2" class="fin-muted">No outflows in ${r.calendarYear}</td></tr>`}</tbody>
              </table>
            </div>
          </div>
          ${r.seasonSummaries.length ? `
            <h4 class="fin-subhead" style="margin-top:16px;">Seasons Active in ${r.calendarYear}</h4>
            <table class="fin-table">
              <thead><tr><th>Season</th><th class="text-right">Inflows</th><th class="text-right">Outflows</th><th class="text-right">Net</th></tr></thead>
              <tbody>${r.seasonSummaries.map((s) => `<tr><td><strong>${esc(s.seasonName)}</strong></td><td class="text-right is-positive">${formatCents(s.inflowsInYearCents)}</td><td class="text-right is-negative">${formatCents(s.outflowsInYearCents)}</td><td class="text-right"><strong>${formatCents(s.netInYearCents, { signed: true })}</strong></td></tr>`).join('')}</tbody>
            </table>` : ''}
        `;
      }
    } catch (err) {
      if (seq !== annualLoadSeq) return;
      if (body) body.innerHTML = `<p class="is-negative">${esc(err instanceof Error ? err.message : 'Failed to load annual report')}</p>`;
    }
  }

  // ============================================================================
  // Static Event Listeners
  // ============================================================================

  $<HTMLSelectElement>('fin-season-select')?.addEventListener('change', (e) => {
    const sel = e.target as HTMLSelectElement;
    const val = sel.value;
    if (!val || val === currentSeasonId) return;
    if (budgetDirty && !confirm('You have unsaved Budget Planner changes. Discard them and switch seasons?')) {
      sel.value = currentSeasonId || '';
      return;
    }
    loadSeason(val);
  });

  // Annual 501(c)(3) modal
  $('fin-annual-btn')?.addEventListener('click', () => {
    openModal('fin-annual-modal');
    const year = Number(payload?.selectedSeason?.startDate?.slice(0, 4)) || new Date().getFullYear();
    loadAnnualReport(year);
  });
  $<HTMLSelectElement>('fin-annual-year')?.addEventListener('change', (e) => {
    loadAnnualReport(Number((e.target as HTMLSelectElement).value));
  });
  $('fin-annual-export-btn')?.addEventListener('click', () => {
    if (!currentAnnualReport) return;
    downloadCsv(
      `GSCC-501c3-Cash-Basis-${currentAnnualReport.calendarYear}.csv`,
      exportAnnual501c3Csv(currentAnnualReport)
    );
  });

  // Overview: Carry-Forward Chain
  $<HTMLSelectElement>('fin-prev-season')?.addEventListener('change', (e) => {
    const hasPrev = !!(e.target as HTMLSelectElement).value;
    const wrap = $('fin-opening-override-wrap');
    if (wrap) wrap.style.display = hasPrev ? 'none' : 'block';
  });
  $('fin-save-chain-btn')?.addEventListener('click', async () => {
    const btn = $<HTMLButtonElement>('fin-save-chain-btn');
    const previousSeasonId = $<HTMLSelectElement>('fin-prev-season')?.value || null;
    const rawOverride = $<HTMLInputElement>('fin-opening-override')?.value || '';
    const openingBalanceOverrideCents = previousSeasonId ? null : parseDollarsToCents(rawOverride) ?? 0;
    await withActionLock('save_chain', btn, async () => {
      try {
        await apiJson('/.netlify/functions/finance-season-config', {
          method: 'POST',
          body: JSON.stringify({
            seasonId: currentSeasonId,
            action: 'update_chain',
            previousSeasonId,
            openingBalanceOverrideCents,
          }),
        });
        showToast('Carry-forward chain updated');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update chain', 'error');
      }
    });
  });

  // Overview: BofA Checkpoint
  $('fin-bofa-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const balanceCents = parseDollarsToCents($<HTMLInputElement>('fin-bofa-amount')?.value);
    const verifiedDate = $<HTMLInputElement>('fin-bofa-date')?.value || todayIso();
    const note = $<HTMLInputElement>('fin-bofa-note')?.value || '';
    if (balanceCents === null) {
      showToast('Enter a valid BofA balance amount', 'error');
      return;
    }
    const submitBtn = (e.currentTarget as HTMLFormElement | null)?.querySelector<HTMLButtonElement>('button[type="submit"]');
    await withActionLock(
      'verify_bofa',
      submitBtn,
      async () => {
        try {
          await apiJson('/.netlify/functions/finance-season-config', {
            method: 'POST',
            body: JSON.stringify({ seasonId: currentSeasonId, action: 'verify_bofa', balanceCents, verifiedDate, note }),
          });
          showToast('BofA verification saved');
          await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to save BofA check', 'error');
        }
      },
      { allowWhenClosed: true }
    );
  });

  // Overview Exports & Season Audit History
  $('fin-export-statement-btn')?.addEventListener('click', () => {
    if (!payload?.doc) return;
    downloadCsv(
      `GSCC-Statement-${payload.doc.seasonName.replace(/\s+/g, '-')}.csv`,
      exportSeasonStatementCsv(payload.doc, payload.overview)
    );
  });
  $('fin-export-ledger-overview-btn')?.addEventListener('click', () => {
    if (!payload?.doc) return;
    downloadCsv(
      `GSCC-Ledger-${payload.doc.seasonName.replace(/\s+/g, '-')}.csv`,
      exportLedgerToCsv(payload.doc, payload.overview.openingBalanceCents)
    );
  });
  $('fin-season-history-btn')?.addEventListener('click', () => {
    if (!payload?.doc) return;
    openHistoryModal(`Season Audit History — ${payload.doc.seasonName}`, payload.doc.seasonHistory || []);
  });

  // Budget Planner Controls
  $('fin-budget-add-btn')?.addEventListener('click', () => {
    budgetDraftItems.push({
      id: crypto.randomUUID(),
      category: 'ground_fees',
      description: '',
      qty: 1,
      unitPriceCents: 0,
      allocationMode: 'all_teams',
    });
    budgetDirty = true;
    renderBudgetTab();
  });
  $<HTMLInputElement>('fin-budget-sponsor')?.addEventListener('change', (e) => {
    budgetDraftSponsorCents = Math.max(0, parseDollarsToCents((e.target as HTMLInputElement).value) ?? 0);
    budgetDirty = true;
    renderBudgetTab();
  });
  $<HTMLInputElement>('fin-budget-carry-offset')?.addEventListener('change', (e) => {
    budgetDraftCarryOffsetCents = Math.max(0, parseDollarsToCents((e.target as HTMLInputElement).value) ?? 0);
    budgetDirty = true;
    renderBudgetTab();
  });
  $('fin-budget-save-btn')?.addEventListener('click', async () => {
    const btn = $<HTMLButtonElement>('fin-budget-save-btn');
    await withActionLock('budget_save', btn, async () => {
      try {
        await apiJson('/.netlify/functions/finance-budget-save', {
          method: 'POST',
          body: JSON.stringify({
            seasonId: currentSeasonId,
            action: 'save',
            items: budgetDraftItems,
            expectedSponsorshipCents: budgetDraftSponsorCents,
            carryForwardOffsetCents: budgetDraftCarryOffsetCents,
          }),
        });
        showToast('Budget saved');
        await loadSeason(currentSeasonId);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save budget', 'error');
      }
    });
  });
  $('fin-budget-clone-btn')?.addEventListener('click', async () => {
    const sourceSeasonId = $<HTMLSelectElement>('fin-budget-clone-select')?.value;
    if (!sourceSeasonId) {
      showToast('Pick a season to clone from first', 'error');
      return;
    }
    if (budgetDraftItems.length > 0 && !confirm('Replace current budget items with the cloned season budget?')) return;
    const btn = $<HTMLButtonElement>('fin-budget-clone-btn');
    await withActionLock('budget_clone', btn, async () => {
      try {
        await apiJson('/.netlify/functions/finance-budget-save', {
          method: 'POST',
          body: JSON.stringify({ seasonId: currentSeasonId, action: 'clone', sourceSeasonId }),
        });
        showToast('Budget cloned');
        await loadSeason(currentSeasonId);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to clone budget', 'error');
      }
    });
  });

  // Season Dues Controls
  $('fin-save-defaults-btn')?.addEventListener('click', async () => {
    const ft = parseDollarsToCents($<HTMLInputElement>('fin-default-ft')?.value);
    const pt = parseDollarsToCents($<HTMLInputElement>('fin-default-pt')?.value);
    if (ft === null || pt === null || ft < 0 || pt < 0) {
      showToast('Enter valid non-negative default amounts', 'error');
      return;
    }
    const btn = $<HTMLButtonElement>('fin-save-defaults-btn');
    await withActionLock('save_defaults', btn, async () => {
      try {
        await apiJson('/.netlify/functions/finance-season-config', {
          method: 'POST',
          body: JSON.stringify({
            seasonId: currentSeasonId,
            action: 'update_defaults',
            fullTimeFeeCents: ft,
            partTimeGameFeeCents: pt,
          }),
        });
        showToast('Season fee defaults updated');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save defaults', 'error');
      }
    });
  });

  async function populateRoster(mode: 'core' | 'active'): Promise<void> {
    const btn = $<HTMLButtonElement>(mode === 'core' ? 'fin-pop-core-btn' : 'fin-pop-active-btn');
    await withActionLock(`populate_roster:${mode}`, btn, async () => {
      try {
        const res = await apiJson<{ addedCount: number }>('/.netlify/functions/finance-dues-save', {
          method: 'POST',
          body: JSON.stringify({ seasonId: currentSeasonId, action: 'populate_roster', mode }),
        });
        showToast(res.addedCount > 0 ? `Added ${res.addedCount} player(s)` : 'All players in that pool are already listed');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to populate roster', 'error');
      }
    });
  }
  $('fin-pop-core-btn')?.addEventListener('click', () => populateRoster('core'));
  $('fin-pop-active-btn')?.addEventListener('click', () => populateRoster('active'));
  $('fin-add-dues-btn')?.addEventListener('click', () => openDuesModal(null));
  $('fin-export-dues-btn')?.addEventListener('click', () => {
    if (!payload?.doc) return;
    downloadCsv(
      `GSCC-Dues-${payload.doc.seasonName.replace(/\s+/g, '-')}.csv`,
      exportDuesToCsv(payload.doc, payload.gamesPlayedByPlayer)
    );
  });

  // Dues filter chips + search
  document.querySelectorAll<HTMLButtonElement>('[data-dues-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      duesFilter = chip.dataset.duesFilter || 'all';
      document.querySelectorAll('[data-dues-filter]').forEach((c) => c.classList.toggle('active', c === chip));
      renderDuesTab();
    });
  });
  $<HTMLInputElement>('fin-dues-search')?.addEventListener('input', (e) => {
    duesSearch = (e.target as HTMLInputElement).value.trim();
    renderDuesTab();
  });

  // Bulk mark paid
  $('fin-bulk-pay-btn')?.addEventListener('click', async () => {
    const ids = [...selectedDuesIds];
    if (!ids.length) return;
    const isClosed = payload?.doc?.status === 'closed';
    const msg = isClosed
      ? `Mark ${ids.length} selected player(s) paid on this CLOSED season? Cash credits will auto-post into your active Open season's ledger.`
      : `Mark ${ids.length} selected player(s) paid via Zelle for their full remaining balance today?`;
    if (!confirm(msg)) return;
    const btn = $<HTMLButtonElement>('fin-bulk-pay-btn');
    await withActionLock(
      'bulk_mark_paid',
      btn,
      async () => {
        try {
          const res = await apiJson<{ recordedCount: number; routedToSeasonName?: string | null }>(
            '/.netlify/functions/finance-dues-save',
            {
              method: 'POST',
              body: JSON.stringify({
                seasonId: currentSeasonId,
                action: 'bulk_mark_paid',
                duesIds: ids,
                date: todayIso(),
                method: 'zelle',
              }),
            }
          );
          showToast(
            res.routedToSeasonName
              ? `Settled ${res.recordedCount} player(s) → cash posted to ${res.routedToSeasonName}`
              : `Marked ${res.recordedCount} player(s) paid`
          );
          await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Bulk mark paid failed', 'error');
        }
      },
      { allowWhenClosed: true }
    );
  });

  // Dues Modal: player picker autofill & tier expected-fee autofill
  $<HTMLSelectElement>('fin-dues-player-pick')?.addEventListener('change', (e) => {
    const sel = e.target as HTMLSelectElement;
    const opt = sel.selectedOptions[0];
    if (!opt || !opt.value) {
      if (!($<HTMLInputElement>('fin-dues-id')?.value)) {
        ($<HTMLInputElement>('fin-dues-playerId')!).value = '';
        ($<HTMLInputElement>('fin-dues-name')!).value = '';
        ($<HTMLInputElement>('fin-dues-team')!).value = '';
      }
      return;
    }
    ($<HTMLInputElement>('fin-dues-playerId')!).value = opt.value;
    ($<HTMLInputElement>('fin-dues-name')!).value = opt.dataset.name || '';
    ($<HTMLInputElement>('fin-dues-team')!).value = opt.dataset.teams || '';
  });

  $<HTMLSelectElement>('fin-dues-tier')?.addEventListener('change', (e) => {
    if (!payload?.doc) return;
    const tier = (e.target as HTMLSelectElement).value as DuesTier;
    const expInput = $<HTMLInputElement>('fin-dues-expected');
    if (!expInput) return;
    if (tier === 'full_time') {
      const cur = parseDollarsToCents(expInput.value) ?? 0;
      if (cur === 0) expInput.value = centsToFixedDollars(payload.doc.defaults.fullTimeFeeCents);
    } else if (tier === 'part_time' || tier === 'waived_sponsor' || tier === 'waived_student' || tier === 'not_playing') {
      expInput.value = '0.00';
    }
  });

  // Dues Modal: Save tier/rollover/config
  $('fin-dues-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const saveBtn = $<HTMLButtonElement>('fin-dues-save-btn');
    await withActionLock('upsert_dues', saveBtn, async () => {
      try {
        const tier = ($<HTMLSelectElement>('fin-dues-tier')!).value as DuesTier;
        await apiJson('/.netlify/functions/finance-dues-save', {
          method: 'POST',
          body: JSON.stringify({
            seasonId: currentSeasonId,
            action: 'upsert_dues',
            id: ($<HTMLInputElement>('fin-dues-id')!).value || undefined,
            playerId: ($<HTMLInputElement>('fin-dues-playerId')!).value || undefined,
            playerName: ($<HTMLInputElement>('fin-dues-name')!).value,
            teamHint: ($<HTMLInputElement>('fin-dues-team')!).value,
            tier,
            expectedFeeCents: parseDollarsToCents(($<HTMLInputElement>('fin-dues-expected')!).value) ?? 0,
            feeReason: ($<HTMLInputElement>('fin-dues-reason')!).value,
            rolloverCreditCents: parseDollarsToCents(($<HTMLInputElement>('fin-dues-rollover')!).value) ?? 0,
            rolloverNote: ($<HTMLInputElement>('fin-dues-rollover-note')!).value,
            ptGameAdjustment: Number(($<HTMLInputElement>('fin-dues-pt-adj')!).value) || 0,
            notes: ($<HTMLInputElement>('fin-dues-notes')!).value,
          }),
        });
        showToast('Player dues saved');
        closeModal('fin-dues-modal');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save dues', 'error');
      }
    });
  });

  // Dues Modal: Record custom/partial payment
  $('fin-record-pay-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const duesId = ($<HTMLInputElement>('fin-dues-id')!).value;
    const amountCents = parseDollarsToCents(($<HTMLInputElement>('fin-pay-amount')!).value);
    if (!duesId || !amountCents || amountCents <= 0) {
      showToast('Enter a positive payment amount', 'error');
      return;
    }
    const submitBtn = (e.currentTarget as HTMLFormElement | null)?.querySelector<HTMLButtonElement>('button[type="submit"]');
    await withActionLock(
      'record_payment_modal',
      submitBtn,
      async () => {
        try {
          const res = await apiJson<{ routedToSeasonName?: string | null }>('/.netlify/functions/finance-dues-save', {
            method: 'POST',
            body: JSON.stringify({
              seasonId: currentSeasonId,
              action: 'record_payment',
              duesId,
              amountCents,
              date: ($<HTMLInputElement>('fin-pay-date')!).value || todayIso(),
              method: ($<HTMLSelectElement>('fin-pay-method')!).value as PaymentMethod,
              kind: ($<HTMLSelectElement>('fin-pay-kind')!).value,
              note: ($<HTMLInputElement>('fin-pay-note')!).value,
            }),
          });
          showToast(
            res.routedToSeasonName
              ? `Late payment recorded & cash posted to ${res.routedToSeasonName}`
              : `Recorded ${formatCents(amountCents)}`
          );
          closeModal('fin-dues-modal');
          await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to record payment', 'error');
        }
      },
      { allowWhenClosed: true }
    );
  });

  // Push Remind Unpaid Modal
  $('fin-remind-unpaid-btn')?.addEventListener('click', () => {
    if (!payload?.doc) return;
    const unpaid = payload.duesComputed.filter((d) => d.balanceDueCents > 0 && d.playerId);
    const info = $('fin-push-summary');
    if (info) {
      info.innerHTML =
        unpaid.length === 0
          ? `<span class="is-positive">Everyone linked to a GSCC player account is paid up!</span>`
          : `Will target <strong>${unpaid.length}</strong> player(s) with an unpaid/partial balance in <strong>${esc(payload.doc.seasonName)}</strong>.`;
    }
    ($<HTMLInputElement>('fin-push-title')!).value = `${payload.doc.seasonName} Dues Reminder`;
    ($<HTMLTextAreaElement>('fin-push-body')!).value = `Friendly reminder to settle your ${payload.doc.seasonName} club dues via Zelle. Thank you!`;
    ($<HTMLButtonElement>('fin-push-send-btn')!).disabled = unpaid.length === 0;
    openModal('fin-push-modal');
  });

  $('fin-push-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!payload) return;
    const playerIds = payload.duesComputed
      .filter((d) => d.balanceDueCents > 0 && d.playerId)
      .map((d) => d.playerId!);
    if (!playerIds.length) return;
    const sendBtn = $<HTMLButtonElement>('fin-push-send-btn');
    await withActionLock(
      'push_remind_unpaid',
      sendBtn,
      async () => {
        try {
          const res = await apiJson<{ sent: number; total?: number; message?: string }>('/.netlify/functions/push-send', {
            method: 'POST',
            body: JSON.stringify({
              title: ($<HTMLInputElement>('fin-push-title')!).value.trim(),
              body: ($<HTMLTextAreaElement>('fin-push-body')!).value.trim(),
              url: '/profile',
              playerIds,
            }),
          });
          showToast(res.sent > 0 ? `Sent push reminder to ${res.sent} device(s)` : res.message || 'No subscribed devices found');
          closeModal('fin-push-modal');
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Push failed', 'error');
        }
      },
      { allowWhenClosed: true }
    );
  });

  // Ledger Controls & Modal
  $('fin-add-ledger-btn')?.addEventListener('click', () => openLedgerModal(null));
  $('fin-export-ledger-btn')?.addEventListener('click', () => {
    if (!payload?.doc) return;
    downloadCsv(
      `GSCC-Ledger-${payload.doc.seasonName.replace(/\s+/g, '-')}.csv`,
      exportLedgerToCsv(payload.doc, payload.overview.openingBalanceCents)
    );
  });

  $<HTMLSelectElement>('fin-led-type')?.addEventListener('change', (e) => {
    populateLedgerCategorySelect((e.target as HTMLSelectElement).value as 'debit' | 'credit');
  });
  const recalcLedAmount = () => {
    const qty = Number($<HTMLInputElement>('fin-led-qty')?.value);
    const unit = parseDollarsToCents($<HTMLInputElement>('fin-led-unit')?.value);
    if (Number.isFinite(qty) && qty > 0 && unit !== null && unit > 0) {
      ($<HTMLInputElement>('fin-led-amount')!).value = centsToFixedDollars(Math.round(qty * unit));
    }
  };
  $<HTMLInputElement>('fin-led-qty')?.addEventListener('input', recalcLedAmount);
  $<HTMLInputElement>('fin-led-unit')?.addEventListener('input', recalcLedAmount);

  $('fin-ledger-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const entryId = ($<HTMLInputElement>('fin-led-id')!).value;
    const rawKeys = ($<HTMLInputElement>('fin-led-settled-keys')!).value;
    const settledSourceKeys = rawKeys ? JSON.parse(rawKeys) : undefined;
    const amountCents = parseDollarsToCents(($<HTMLInputElement>('fin-led-amount')!).value);
    if (!amountCents || amountCents <= 0) {
      showToast('Enter a positive dollar amount', 'error');
      return;
    }

    const submitBtn = (e.currentTarget as HTMLFormElement | null)?.querySelector<HTMLButtonElement>('button[type="submit"]');
    await withActionLock('ledger_save', submitBtn, async () => {
      try {
        await apiJson('/.netlify/functions/finance-ledger-save', {
          method: 'POST',
          body: JSON.stringify({
            seasonId: currentSeasonId,
            action: entryId ? 'update' : 'create',
            entryId: entryId || undefined,
            date: ($<HTMLInputElement>('fin-led-date')!).value || todayIso(),
            type: ($<HTMLSelectElement>('fin-led-type')!).value,
            category: ($<HTMLSelectElement>('fin-led-category')!).value,
            team: ($<HTMLSelectElement>('fin-led-team')!).value,
            description: ($<HTMLInputElement>('fin-led-desc')!).value.trim(),
            counterparty: ($<HTMLInputElement>('fin-led-counterparty')!).value.trim(),
            qty: ($<HTMLInputElement>('fin-led-qty')!).value || null,
            unitPriceCents: parseDollarsToCents(($<HTMLInputElement>('fin-led-unit')!).value),
            amountCents,
            method: ($<HTMLSelectElement>('fin-led-method')!).value,
            projectTag: ($<HTMLInputElement>('fin-led-tag')!).value.trim(),
            remarks: ($<HTMLInputElement>('fin-led-remarks')!).value.trim(),
            settledSourceKeys,
          }),
        });
        showToast(entryId ? 'Ledger entry updated' : settledSourceKeys?.length ? 'Umpiring reimbursed & posted' : 'Ledger entry added');
        closeModal('fin-ledger-modal');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save ledger entry', 'error');
      }
    });
  });

  // Ledger filters
  $<HTMLSelectElement>('fin-ledger-type-filter')?.addEventListener('change', (e) => {
    ledgerTypeFilter = (e.target as HTMLSelectElement).value;
    renderLedgerTab();
  });
  $<HTMLSelectElement>('fin-ledger-cat-filter')?.addEventListener('change', (e) => {
    ledgerCategoryFilter = (e.target as HTMLSelectElement).value;
    renderLedgerTab();
  });
  $<HTMLSelectElement>('fin-ledger-team-filter')?.addEventListener('change', (e) => {
    ledgerTeamFilter = (e.target as HTMLSelectElement).value;
    renderLedgerTab();
  });
  $<HTMLSelectElement>('fin-ledger-tag-filter')?.addEventListener('change', (e) => {
    ledgerTagFilter = (e.target as HTMLSelectElement).value;
    renderLedgerTab();
  });
  $<HTMLInputElement>('fin-ledger-search')?.addEventListener('input', (e) => {
    ledgerSearch = (e.target as HTMLInputElement).value.trim();
    renderLedgerTab();
  });
  $<HTMLInputElement>('fin-ledger-show-voided')?.addEventListener('change', (e) => {
    showVoidedLedger = (e.target as HTMLInputElement).checked;
    renderLedgerTab();
  });

  // ============================================================================
  // CSV Import Modals (Dues & Ledger)
  // ============================================================================

  $('fin-import-dues-btn')?.addEventListener('click', () => {
    duesCsvRows = [];
    duesCsvBaseWarnings = [];
    const fi = $<HTMLInputElement>('fin-csv-dues-file');
    if (fi) fi.value = '';
    const prev = $('fin-csv-dues-preview');
    if (prev) prev.innerHTML = '';
    const confirmBtn = $<HTMLButtonElement>('fin-csv-dues-confirm');
    if (confirmBtn) confirmBtn.disabled = true;
    openModal('fin-csv-dues-modal');
  });

  $<HTMLInputElement>('fin-csv-dues-file')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file || !payload?.doc) return;
    const text = await file.text();
    const fakePlayers = payload.rosterPlayers.map(
      (p) => ({ id: p.id, firstName: p.firstName, lastName: p.lastName }) as Player
    );
    const { rows, warnings } = parseDuesCsvPreview(text, fakePlayers, payload.doc.defaults);
    duesCsvRows = rows;
    duesCsvBaseWarnings = warnings.filter((w) => !w.includes('another CSV row also matched'));
    renderDuesCsvPreview();
  });

  function renderDuesCsvPreview(): void {
    const container = $('fin-csv-dues-preview');
    const confirmBtn = $<HTMLButtonElement>('fin-csv-dues-confirm');
    if (!container || !payload) return;
    if (confirmBtn) confirmBtn.disabled = duesCsvRows.length === 0;
    const matched = duesCsvRows.filter((r) => r.matchedPlayerId).length;
    const totalPaid = duesCsvRows.reduce((s, r) => s + r.amountPaidCents, 0);

    // Recompute duplicate player-mapping warnings dynamically when dropdowns change
    const countsByPid = new Map<string, number>();
    for (const r of duesCsvRows) {
      if (r.matchedPlayerId) {
        countsByPid.set(r.matchedPlayerId, (countsByPid.get(r.matchedPlayerId) || 0) + 1);
      }
    }
    const dupWarnings: string[] = [];
    for (const [pid, count] of countsByPid.entries()) {
      if (count > 1) {
        const pName = payload.rosterPlayers.find((p) => p.id === pid)?.name || pid;
        dupWarnings.push(`${count} CSV rows are mapped to ${pName} — both rows' payments will be combined onto that player.`);
      }
    }
    const allWarnings = [...duesCsvBaseWarnings, ...dupWarnings];

    container.innerHTML = `
      <p class="fin-muted" style="margin:8px 0;">
        Found <strong>${duesCsvRows.length}</strong> row(s) · <strong>${matched}</strong> matched to GSCC players · Total paid: <strong>${formatCents(totalPaid)}</strong>
      </p>
      ${allWarnings.length ? `<div class="fin-warn-box">${allWarnings.map((w) => `<div>${esc(w)}</div>`).join('')}</div>` : ''}
      <div class="fin-table-wrap" style="max-height:320px;overflow:auto;">
        <table class="fin-table">
          <thead><tr><th>CSV Name</th><th>Match GSCC Player</th><th>Tier</th><th class="text-right">Paid</th><th>Comments</th></tr></thead>
          <tbody>
            ${duesCsvRows
              .map(
                (r, idx) => `
              <tr>
                <td>
                  <strong>${esc(r.rawName)}</strong>
                  ${r.matchConfidence === 'ambiguous' ? '<span class="fin-badge fin-badge-amber" style="margin-left:6px;">Ambiguous</span>' : ''}
                </td>
                <td>
                  <select class="fin-cell-select" data-csv-dmatch="${idx}">
                    <option value="">${r.matchConfidence === 'ambiguous' ? `— Select matching player (${r.candidateIds?.length || 2} found) —` : `— Keep unlinked (${esc(r.rawName)}) —`}</option>
                    ${payload!.rosterPlayers.map((p) => `<option value="${esc(p.id)}" ${r.matchedPlayerId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                  </select>
                </td>
                <td>${esc(DUES_TIER_LABELS[r.tier])}</td>
                <td class="text-right">${formatCents(r.amountPaidCents)}</td>
                <td class="fin-muted">${esc(r.comments)}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
    container.querySelectorAll<HTMLSelectElement>('[data-csv-dmatch]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const idx = Number(sel.dataset.csvDmatch);
        const pid = sel.value || null;
        duesCsvRows[idx].matchedPlayerId = pid;
        duesCsvRows[idx].matchedPlayerName = pid
          ? payload!.rosterPlayers.find((p) => p.id === pid)?.name || null
          : null;
        renderDuesCsvPreview();
      });
    });
  }

  $('fin-csv-dues-confirm')?.addEventListener('click', async () => {
    if (!duesCsvRows.length) return;
    const confirmBtn = $<HTMLButtonElement>('fin-csv-dues-confirm');
    await withActionLock('import_dues_csv', confirmBtn, async () => {
      try {
        const res = await apiJson<{ importedCount: number }>('/.netlify/functions/finance-dues-save', {
          method: 'POST',
          body: JSON.stringify({
            seasonId: currentSeasonId,
            action: 'import_csv',
            defaultDate: todayIso(),
            rows: duesCsvRows.map((r) => ({
              playerId: r.matchedPlayerId,
              playerName: r.matchedPlayerName || r.rawName,
              tier: r.tier,
              expectedFeeCents: r.expectedFeeCents,
              amountPaidCents: r.amountPaidCents,
              method: r.method,
              comments: r.comments,
            })),
          }),
        });
        showToast(`Imported ${res.importedCount} dues record(s)`);
        closeModal('fin-csv-dues-modal');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Dues CSV import failed', 'error');
      }
    });
  });

  $('fin-import-ledger-btn')?.addEventListener('click', () => {
    ledgerCsvRows = [];
    ledgerCsvBaseWarnings = [];
    const fi = $<HTMLInputElement>('fin-csv-ledger-file');
    if (fi) fi.value = '';
    const prev = $('fin-csv-ledger-preview');
    if (prev) prev.innerHTML = '';
    const confirmBtn = $<HTMLButtonElement>('fin-csv-ledger-confirm');
    if (confirmBtn) confirmBtn.disabled = true;
    openModal('fin-csv-ledger-modal');
  });

  $<HTMLInputElement>('fin-csv-ledger-file')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file || !payload?.selectedSeason) return;
    const text = await file.text();
    const res = parseLedgerCsvPreview(text, payload.selectedSeason.teams, todayIso());
    ledgerCsvRows = res.rows;
    ledgerCsvBaseWarnings = res.warnings;
    renderLedgerCsvPreview();
  });

  function renderLedgerCsvPreview(): void {
    const container = $('fin-csv-ledger-preview');
    const confirmBtn = $<HTMLButtonElement>('fin-csv-ledger-confirm');
    if (!container) return;
    if (confirmBtn) confirmBtn.disabled = ledgerCsvRows.length === 0;

    let creditsCents = 0;
    let debitsCents = 0;
    for (const r of ledgerCsvRows) {
      if (r.type === 'credit') creditsCents += r.amountCents;
      else debitsCents += r.amountCents;
    }

    container.innerHTML = `
      <p class="fin-muted" style="margin:8px 0;">
        Found <strong>${ledgerCsvRows.length}</strong> row(s) · Credits: <strong class="is-positive">${formatCents(creditsCents)}</strong> · Debits: <strong class="is-negative">${formatCents(debitsCents)}</strong> · Net: <strong>${formatCents(creditsCents - debitsCents, { signed: true })}</strong>
      </p>
      ${ledgerCsvBaseWarnings.length ? `<div class="fin-warn-box">${ledgerCsvBaseWarnings.map((w) => `<div>${esc(w)}</div>`).join('')}</div>` : ''}
      <div class="fin-table-wrap" style="max-height:320px;overflow:auto;">
        <table class="fin-table">
          <thead><tr><th>Date</th><th>Description</th><th>Type</th><th>Category</th><th>Team</th><th class="text-right">Amount</th></tr></thead>
          <tbody>
            ${ledgerCsvRows
              .map((r, idx) => {
                const cats = r.type === 'credit' ? CREDIT_CATEGORIES : DEBIT_CATEGORIES;
                return `
                  <tr>
                    <td style="white-space:nowrap;">${esc(r.date)}</td>
                    <td>${esc(r.description)}</td>
                    <td>
                      <select class="fin-cell-select" data-csv-ltype="${idx}">
                        <option value="debit" ${r.type === 'debit' ? 'selected' : ''}>Debit</option>
                        <option value="credit" ${r.type === 'credit' ? 'selected' : ''}>Credit</option>
                      </select>
                    </td>
                    <td>
                      <select class="fin-cell-select" data-csv-lcat="${idx}">
                        ${cats.map((c) => `<option value="${c}" ${r.category === c ? 'selected' : ''}>${esc(FINANCE_CATEGORY_LABELS[c])}</option>`).join('')}
                      </select>
                    </td>
                    <td>${esc(r.team)}</td>
                    <td class="text-right ${r.type === 'credit' ? 'is-positive' : 'is-negative'}"><strong>${r.type === 'credit' ? '+' : '-'}${formatCents(r.amountCents)}</strong></td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
    container.querySelectorAll<HTMLSelectElement>('[data-csv-ltype]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const idx = Number(sel.dataset.csvLtype);
        const nextType = sel.value === 'credit' ? 'credit' : 'debit';
        ledgerCsvRows[idx].type = nextType;
        ledgerCsvRows[idx].category = normalizeFinanceCategory(ledgerCsvRows[idx].description, nextType);
        renderLedgerCsvPreview();
      });
    });
    container.querySelectorAll<HTMLSelectElement>('[data-csv-lcat]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const idx = Number(sel.dataset.csvLcat);
        ledgerCsvRows[idx].category = sel.value as FinanceCategory;
      });
    });
  }

  $('fin-csv-ledger-confirm')?.addEventListener('click', async () => {
    if (!ledgerCsvRows.length) return;
    const confirmBtn = $<HTMLButtonElement>('fin-csv-ledger-confirm');
    await withActionLock('import_ledger_csv', confirmBtn, async () => {
      try {
        const res = await apiJson<{ importedCount: number }>('/.netlify/functions/finance-ledger-save', {
          method: 'POST',
          body: JSON.stringify({
            seasonId: currentSeasonId,
            action: 'import_csv',
            rows: ledgerCsvRows,
          }),
        });
        showToast(`Imported ${res.importedCount} ledger entry(ies)`);
        closeModal('fin-csv-ledger-modal');
        await loadSeason(currentSeasonId, { preserveBudgetDraft: true });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Ledger CSV import failed', 'error');
      }
    });
  });

  // Initial load
  loadSeason(null);
}

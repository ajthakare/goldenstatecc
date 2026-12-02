import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import {
  DUES_TIERS,
  type DuesPayment,
  type DuesTier,
  type LedgerEntry,
  type PlayerSeasonDues,
} from '../../src/types/finance';
import { addAuditLog } from '../../src/utils/auditLog';
import {
  computePlayerDuesSummary,
  formatCents,
  normalizeIsoDate,
  normalizePaymentMethod,
} from '../../src/utils/finance';
import { canAccessFinance } from './_admin-auth';
import {
  inferPreviousSeasonId,
  jsonResponse,
  loadSeasonClubContext,
  loadSeasonFinanceDoc,
  loadSeasonsList,
  updateSeasonFinanceDoc,
} from './_finance';

const validTierSet = new Set<string>(DUES_TIERS);
const sanitizeTier = (t: unknown): DuesTier =>
  typeof t === 'string' && validTierSet.has(t) ? (t as DuesTier) : 'full_time';

/**
 * Manage Season Dues: populate roster, upsert player dues, record single/bulk payments
 * (including closed-season straggler cash routing), soft-void payments, and CSV import.
 * POST /.netlify/functions/finance-dues-save
 */
export const handler: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) return jsonResponse(401, { error: 'Unauthorized' });
  if (!(await canAccessFinance(session))) {
    return jsonResponse(403, { error: 'Forbidden: Finance access required' });
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const { seasonId, action } = body;
    if (!seasonId || typeof seasonId !== 'string') {
      return jsonResponse(400, { error: 'seasonId is required' });
    }

    const { seasons, activeSeason } = await loadSeasonsList();
    const season = seasons.find((s) => s.id === seasonId);
    if (!season) return jsonResponse(404, { error: 'Season not found' });

    const actor = session.username || session.email || 'admin';
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const defaultPrev = inferPreviousSeasonId(seasons, seasonId);

    // ------------------------------------------------------------------------
    // 1. Populate Roster (core roster or all active players)
    // ------------------------------------------------------------------------
    if (action === 'populate_roster') {
      const mode: 'core' | 'active' = body.mode === 'active' ? 'active' : 'core';
      const { players, coreRoster } = await loadSeasonClubContext(seasonId);
      const coreByPlayer = new Map<string, string[]>();
      for (const r of coreRoster) {
        if (!r.isCore) continue;
        const list = coreByPlayer.get(r.playerId) || [];
        if (!list.includes(r.teamName)) list.push(r.teamName);
        coreByPlayer.set(r.playerId, list);
      }

      const candidates = players.filter((p) => {
        if (p.accountDeletedAt) return false;
        if (mode === 'core') return coreByPlayer.has(p.id);
        return p.isActive || coreByPlayer.has(p.id);
      });

      let addedCount = 0;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before populating roster.');
          const nextDues = { ...doc.dues };
          for (const p of candidates) {
            if (nextDues[p.id]) continue;
            const teams = coreByPlayer.get(p.id) || [];
            const isCore = teams.length > 0;
            const tier: DuesTier = isCore || p.isFullTimeMember ? 'full_time' : 'part_time';
            nextDues[p.id] = {
              id: p.id,
              playerId: p.id,
              playerName: `${p.firstName} ${p.lastName}`.trim(),
              teamHint: teams.join(', ') || undefined,
              tier,
              expectedFeeCents: tier === 'full_time' ? doc.defaults.fullTimeFeeCents : 0,
              rolloverCreditCents: 0,
              ptGameAdjustment: 0,
              payments: [],
              createdAt: now,
              createdBy: actor,
              updatedAt: now,
              updatedBy: actor,
              history: [
                {
                  at: now,
                  by: actor,
                  action: 'created',
                  summary: `Added via Populate Roster (${mode}) as ${tier}`,
                },
              ],
            };
            addedCount++;
          }
          if (addedCount === 0) return doc;
          return {
            ...doc,
            dues: nextDues,
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'updated',
                summary: `Populated ${addedCount} player(s) from ${mode === 'core' ? 'Core Roster' : 'Active Players'}`,
              },
            ],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_dues_populate', `Populated ${addedCount} players into ${season.name} dues`, seasonId);
      return jsonResponse(200, { success: true, addedCount, doc: saved });
    }

    // ------------------------------------------------------------------------
    // 2. Upsert single player's dues configuration (tier, concession, rollover, PT adj)
    // ------------------------------------------------------------------------
    if (action === 'upsert_dues') {
      const playerName = String(body.playerName || '').trim();
      const playerId = body.playerId ? String(body.playerId).trim() : undefined;
      const duesId =
        (typeof body.id === 'string' && body.id.trim()) ||
        playerId ||
        `import-${playerName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || crypto.randomUUID().slice(0, 8)}`;

      if (!playerName) {
        return jsonResponse(400, { error: 'playerName is required' });
      }

      const tier = sanitizeTier(body.tier);
      const rawRollover = Number(body.rolloverCreditCents ?? 0);
      const rawPtAdj = Number(body.ptGameAdjustment ?? 0);
      if (!Number.isFinite(rawRollover) || !Number.isFinite(rawPtAdj)) {
        return jsonResponse(400, { error: 'Invalid numeric dues adjustment' });
      }
      const rolloverCreditCents = Math.max(0, Math.round(rawRollover));
      const ptGameAdjustment = Math.round(rawPtAdj);
      const ptRateOverrideCents =
        body.ptRateOverrideCents === null || body.ptRateOverrideCents === undefined || body.ptRateOverrideCents === ''
          ? null
          : Number.isFinite(Number(body.ptRateOverrideCents))
            ? Math.max(0, Math.round(Number(body.ptRateOverrideCents)))
            : null;
      if (
        body.expectedFeeCents !== undefined &&
        body.expectedFeeCents !== null &&
        !Number.isFinite(Number(body.expectedFeeCents))
      ) {
        return jsonResponse(400, { error: 'Invalid expectedFeeCents' });
      }

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Use Record Payment for late straggler payments, or unlock season.');
          const existing = doc.dues[duesId];
          const expectedFeeCents =
            tier === 'full_time' || tier === 'concession'
              ? Math.max(
                  0,
                  body.expectedFeeCents !== undefined && body.expectedFeeCents !== null
                    ? Math.round(Number(body.expectedFeeCents))
                    : doc.defaults.fullTimeFeeCents
                )
              : 0;

          const nextRec: PlayerSeasonDues = {
            id: duesId,
            playerId: playerId ?? existing?.playerId,
            playerName,
            teamHint: typeof body.teamHint === 'string' ? body.teamHint.trim() || undefined : existing?.teamHint,
            tier,
            expectedFeeCents,
            feeReason: typeof body.feeReason === 'string' ? body.feeReason.trim() || undefined : existing?.feeReason,
            rolloverCreditCents,
            rolloverFromSeasonId: typeof body.rolloverFromSeasonId === 'string' ? body.rolloverFromSeasonId.trim() || undefined : existing?.rolloverFromSeasonId,
            rolloverNote: typeof body.rolloverNote === 'string' ? body.rolloverNote.trim() || undefined : existing?.rolloverNote,
            ptGameAdjustment,
            ptRateOverrideCents,
            payments: existing?.payments || [],
            notes: typeof body.notes === 'string' ? body.notes.trim() || undefined : existing?.notes,
            createdAt: existing?.createdAt || now,
            createdBy: existing?.createdBy || actor,
            updatedAt: now,
            updatedBy: actor,
            history: [
              ...(existing?.history || []),
              {
                at: now,
                by: actor,
                action: existing ? 'updated' : 'created',
                summary: `${existing ? 'Updated' : 'Added'} dues: tier=${tier}, expected=${formatCents(expectedFeeCents)}, rollover=${formatCents(rolloverCreditCents)}`,
                before: existing
                  ? {
                      tier: existing.tier,
                      expectedFeeCents: existing.expectedFeeCents,
                      rolloverCreditCents: existing.rolloverCreditCents,
                      ptGameAdjustment: existing.ptGameAdjustment,
                    }
                  : undefined,
                after: { tier, expectedFeeCents, rolloverCreditCents, ptGameAdjustment },
              },
            ],
          };

          return {
            ...doc,
            dues: { ...doc.dues, [duesId]: nextRec },
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_dues_upsert', `Updated dues for ${playerName} (${season.name})`, duesId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    // ------------------------------------------------------------------------
    // 3. Record Single Payment OR Bulk Mark Paid (handles Open & Closed stragglers)
    // ------------------------------------------------------------------------
    if (action === 'record_payment' || action === 'bulk_mark_paid') {
      const currentDoc = await loadSeasonFinanceDoc(seasonId, { strong: true });
      const isClosedSeason = currentDoc?.status === 'closed';

      // If season is closed, straggler cash goes to the active Open season's ledger
      let stragglerTargetSeason: { id: string; name: string } | null = null;
      if (isClosedSeason) {
        const requestedTarget = body.targetActiveSeasonId ? String(body.targetActiveSeasonId) : activeSeason?.id;
        const targetObj = seasons.find((s) => s.id === requestedTarget && s.id !== seasonId);
        if (!targetObj) {
          return jsonResponse(400, {
            error: 'Cannot settle a late payment on a closed season because no other open season exists to receive the cash credit.',
          });
        }
        const targetDoc = await loadSeasonFinanceDoc(targetObj.id, { strong: true });
        if (targetDoc && targetDoc.status === 'closed') {
          return jsonResponse(400, {
            error: `Target active season "${targetObj.name}" is also closed. Open a current season first.`,
          });
        }
        stragglerTargetSeason = { id: targetObj.id, name: targetObj.name };
      }

      const clubCtx = action === 'bulk_mark_paid' ? await loadSeasonClubContext(seasonId) : null;
      const date = normalizeIsoDate(body.date, today);
      const method = normalizePaymentMethod(body.method || 'zelle');
      const note = typeof body.note === 'string' ? body.note.trim() || undefined : undefined;

      interface PaySpec {
        duesId: string;
        amountCents: number;
        kind: 'season_fee' | 'pt_game_fee';
      }

      const specs: PaySpec[] = [];
      if (action === 'record_payment') {
        const duesId = String(body.duesId || '').trim();
        const amountCents = Math.round(Number(body.amountCents));
        if (!duesId || !Number.isFinite(amountCents) || amountCents <= 0) {
          return jsonResponse(400, { error: 'duesId and positive amountCents are required' });
        }
        if (!currentDoc?.dues[duesId]) {
          return jsonResponse(404, { error: 'Player dues record not found' });
        }
        specs.push({
          duesId,
          amountCents,
          kind: body.kind === 'pt_game_fee' ? 'pt_game_fee' : 'season_fee',
        });
      } else {
        const duesIds: string[] = Array.isArray(body.duesIds) ? body.duesIds.map(String) : [];
        if (duesIds.length === 0) {
          return jsonResponse(400, { error: 'duesIds must be a non-empty array' });
        }
        for (const duesId of duesIds) {
          const rec = currentDoc?.dues[duesId];
          if (!rec) continue;
          const games = rec.playerId ? clubCtx?.gamesPlayedByPlayer[rec.playerId] || 0 : 0;
          const summary = computePlayerDuesSummary(rec, games, currentDoc!.defaults);
          if (summary.balanceDueCents <= 0) continue;
          specs.push({
            duesId,
            amountCents: summary.balanceDueCents,
            kind: rec.tier === 'part_time' ? 'pt_game_fee' : 'season_fee',
          });
        }
        if (specs.length === 0) {
          return jsonResponse(400, { error: 'None of the selected players have a remaining balance due' });
        }
      }

      // Prepare linked ledger entries first if settling stragglers into the active Open season
      const linkedLedgerMap = new Map<string, { paymentId: string; ledgerId: string }>();
      if (isClosedSeason && stragglerTargetSeason) {
        const pendingEntries: LedgerEntry[] = [];
        for (const s of specs) {
          const rec = currentDoc?.dues[s.duesId];
          if (!rec) continue;
          const paymentId = crypto.randomUUID();
          const ledgerId = crypto.randomUUID();
          linkedLedgerMap.set(s.duesId, { paymentId, ledgerId });
          pendingEntries.push({
            id: ledgerId,
            date,
            type: 'credit',
            category: 'late_dues_prior_season',
            team: rec.teamHint || 'All Teams',
            description: `Late dues settled (${season.name}) — ${rec.playerName}`,
            counterparty: rec.playerName,
            amountCents: s.amountCents,
            method,
            remarks: note || `Auto-posted from closed season ${season.name}`,
            sourceClosedSeasonId: seasonId,
            sourceDuesId: s.duesId,
            sourcePaymentId: paymentId,
            createdAt: now,
            createdBy: actor,
            updatedAt: now,
            updatedBy: actor,
            history: [
              {
                at: now,
                by: actor,
                action: 'created',
                summary: `Auto-posted late cash payment ${formatCents(s.amountCents)} from closed season ${season.name}`,
              },
            ],
          });
        }

        await updateSeasonFinanceDoc(
          stragglerTargetSeason.id,
          stragglerTargetSeason.name,
          (targetDoc) => ({
            ...targetDoc,
            ledger: [...targetDoc.ledger, ...pendingEntries],
          }),
          inferPreviousSeasonId(seasons, stragglerTargetSeason.id)
        );
      }

      let recordedCount = 0;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          const nextDues = { ...doc.dues };
          for (const s of specs) {
            const rec = nextDues[s.duesId];
            if (!rec) continue;
            const link = linkedLedgerMap.get(s.duesId);
            const payment: DuesPayment = {
              id: link?.paymentId || crypto.randomUUID(),
              amountCents: s.amountCents,
              date,
              method,
              kind: s.kind,
              note,
              ...(stragglerTargetSeason
                ? {
                    settledInSeasonId: stragglerTargetSeason.id,
                    settledInSeasonName: stragglerTargetSeason.name,
                    linkedLedgerEntryId: link?.ledgerId,
                  }
                : {}),
              createdAt: now,
              createdBy: actor,
            };
            nextDues[s.duesId] = {
              ...rec,
              payments: [...(rec.payments || []), payment],
              updatedAt: now,
              updatedBy: actor,
              history: [
                ...(rec.history || []),
                {
                  at: now,
                  by: actor,
                  action: 'created',
                  summary: stragglerTargetSeason
                    ? `Late payment ${formatCents(s.amountCents)} (${method}) settled in ${stragglerTargetSeason.name}`
                    : `Recorded payment ${formatCents(s.amountCents)} (${method}) on ${date}`,
                },
              ],
            };
            recordedCount++;
          }
          return { ...doc, dues: nextDues };
        },
        defaultPrev
      );

      await addAuditLog(
        actor,
        'finance_dues_payment',
        `Recorded ${recordedCount} dues payment(s) in ${season.name}${stragglerTargetSeason ? ` (cash routed to ${stragglerTargetSeason.name})` : ''}`,
        seasonId
      );

      return jsonResponse(200, {
        success: true,
        recordedCount,
        routedToSeasonName: stragglerTargetSeason?.name || null,
        doc: saved,
      });
    }

    // ------------------------------------------------------------------------
    // 4. Soft-Void Payment (preserves immutable history)
    // ------------------------------------------------------------------------
    if (action === 'void_payment') {
      const duesId = String(body.duesId || '').trim();
      const paymentId = String(body.paymentId || '').trim();
      const reason = String(body.reason || '').trim();
      if (!duesId || !paymentId || !reason) {
        return jsonResponse(400, { error: 'duesId, paymentId, and reason are required' });
      }

      // Pre-check: if this is a closed-season straggler payment whose receiving season is now ALSO closed,
      // refuse voiding so we never mutate a locked successor season's ledger.
      const preDoc = await loadSeasonFinanceDoc(seasonId, { strong: true });
      const prePay = preDoc?.dues[duesId]?.payments.find((p) => p.id === paymentId);
      if (prePay?.settledInSeasonId) {
        const targetDoc = await loadSeasonFinanceDoc(prePay.settledInSeasonId, { strong: true });
        if (targetDoc?.status === 'closed') {
          return jsonResponse(400, {
            error: `Cannot void late payment: receiving season "${targetDoc.seasonName}" is closed. Unlock it first.`,
          });
        }
      }

      let linkedToVoid: { seasonId: string; ledgerId: string } | null = null;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          const rec = doc.dues[duesId];
          if (!rec) throw new Error('Player dues record not found');
          const payment = rec.payments.find((p) => p.id === paymentId);
          if (!payment) throw new Error('Payment not found');
          if (payment.voidedAt) throw new Error('Payment is already voided');
          if (doc.status === 'closed' && !payment.settledInSeasonId) {
            throw new Error('Cannot void a payment inside a closed season. Unlock the season first.');
          }
          if (payment.settledInSeasonId && payment.linkedLedgerEntryId) {
            linkedToVoid = {
              seasonId: payment.settledInSeasonId,
              ledgerId: payment.linkedLedgerEntryId,
            };
          }

          const nextPayments = rec.payments.map((p) =>
            p.id === paymentId
              ? { ...p, voidedAt: now, voidedBy: actor, voidReason: reason }
              : p
          );
          return {
            ...doc,
            dues: {
              ...doc.dues,
              [duesId]: {
                ...rec,
                payments: nextPayments,
                updatedAt: now,
                updatedBy: actor,
                history: [
                  ...(rec.history || []),
                  {
                    at: now,
                    by: actor,
                    action: 'voided',
                    summary: `Voided payment ${formatCents(payment.amountCents)}: ${reason}`,
                  },
                ],
              },
            },
          };
        },
        defaultPrev
      );

      // If this was a closed-season straggler payment, also soft-void its linked credit in the active season
      if (linkedToVoid) {
        const target = linkedToVoid as { seasonId: string; ledgerId: string };
        const targetSeason = seasons.find((s) => s.id === target.seasonId);
        if (targetSeason) {
          await updateSeasonFinanceDoc(targetSeason.id, targetSeason.name, (tDoc) => ({
            ...tDoc,
            ledger: tDoc.ledger.map((e) =>
              e.id === target.ledgerId && !e.voidedAt
                ? {
                    ...e,
                    voidedAt: now,
                    voidedBy: actor,
                    voidReason: `Linked closed-season payment voided: ${reason}`,
                    updatedAt: now,
                    updatedBy: actor,
                    history: [
                      ...(e.history || []),
                      {
                        at: now,
                        by: actor,
                        action: 'voided',
                        summary: `Auto-voided because source payment in ${season.name} was voided: ${reason}`,
                      },
                    ],
                  }
                : e
            ),
          }));
        }
      }

      await addAuditLog(actor, 'finance_dues_void_payment', `Voided payment ${paymentId} in ${season.name}: ${reason}`, duesId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    // ------------------------------------------------------------------------
    // 5. Batch Import Previewed CSV Rows
    // ------------------------------------------------------------------------
    if (action === 'import_csv') {
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (rows.length === 0) return jsonResponse(400, { error: 'rows must be a non-empty array' });
      const paymentDate = normalizeIsoDate(body.defaultDate, today);

      let importedCount = 0;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before importing CSV.');
          const nextDues = { ...doc.dues };
          for (const r of rows) {
            const playerName = String(r.playerName || r.rawName || '').trim();
            if (!playerName) continue;
            const playerId = r.playerId ? String(r.playerId).trim() : undefined;
            const duesId =
              playerId ||
              `import-${playerName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
            const tier = sanitizeTier(r.tier);
            const expectedFeeCents =
              tier === 'full_time' || tier === 'concession'
                ? Math.max(0, Math.round(Number(r.expectedFeeCents) || 0))
                : 0;
            const amountPaidCents = Math.max(0, Math.round(Number(r.amountPaidCents) || 0));
            const method = normalizePaymentMethod(r.method || 'zelle');
            const comments = typeof r.comments === 'string' ? r.comments.trim() || undefined : undefined;

            const existing = nextDues[duesId];
            const payments = [...(existing?.payments || [])];
            if (amountPaidCents > 0 && payments.filter((p) => !p.voidedAt).length === 0) {
              payments.push({
                id: crypto.randomUUID(),
                amountCents: amountPaidCents,
                date: paymentDate,
                method,
                kind: tier === 'part_time' ? 'pt_game_fee' : 'season_fee',
                note: comments ? `CSV import: ${comments}` : 'CSV import',
                createdAt: now,
                createdBy: actor,
              });
            }

            nextDues[duesId] = {
              id: duesId,
              playerId: playerId ?? existing?.playerId,
              playerName,
              teamHint: existing?.teamHint,
              tier,
              expectedFeeCents,
              feeReason: comments || existing?.feeReason,
              rolloverCreditCents: existing?.rolloverCreditCents || 0,
              ptGameAdjustment: existing?.ptGameAdjustment || 0,
              payments,
              notes: comments || existing?.notes,
              createdAt: existing?.createdAt || now,
              createdBy: existing?.createdBy || actor,
              updatedAt: now,
              updatedBy: actor,
              history: [
                ...(existing?.history || []),
                {
                  at: now,
                  by: actor,
                  action: 'imported',
                  summary: `Imported from CSV: tier=${tier}, paid=${formatCents(amountPaidCents)}`,
                },
              ],
            };
            importedCount++;
          }

          return {
            ...doc,
            dues: nextDues,
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'imported',
                summary: `Imported ${importedCount} player dues row(s) via CSV`,
              },
            ],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_dues_import', `Imported ${importedCount} dues rows into ${season.name}`, seasonId);
      return jsonResponse(200, { success: true, importedCount, doc: saved });
    }

    return jsonResponse(400, { error: `Unknown action: ${String(action)}` });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to save dues';
    return jsonResponse(/closed|not found|already|required/i.test(msg) ? 400 : 500, { error: msg });
  }
};

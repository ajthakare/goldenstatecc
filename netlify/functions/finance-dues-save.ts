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
  buildUnlinkedDuesSlug,
  computePlayerDuesSummary,
  formatCents,
  normalizeIsoDate,
  normalizePaymentMethod,
} from '../../src/utils/finance';
import { canAccessFinance } from './_admin-auth';
import {
  getOwnEntry,
  inferPreviousSeasonId,
  isSafeRecordKey,
  jsonResponse,
  loadSeasonClubContext,
  loadSeasonFinanceDoc,
  loadSeasonsList,
  parseJsonBody,
  resolveSeasonMeta,
  updateSeasonFinanceDoc,
} from './_finance';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

const validTierSet = new Set<string>(DUES_TIERS);
const sanitizeTier = (t: unknown): DuesTier =>
  typeof t === 'string' && validTierSet.has(t) ? (t as DuesTier) : 'full_time';

/**
 * Manage Season Dues: populate roster, upsert player dues, record single/bulk payments
 * (including closed-season straggler cash routing), soft-void payments, and CSV import.
 * POST /.netlify/functions/finance-dues-save
 */
const handle: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) return jsonResponse(401, { error: 'Unauthorized' });
  if (!(await canAccessFinance(session))) {
    return jsonResponse(403, { error: 'Forbidden: Finance access required' });
  }

  const body = parseJsonBody(event.body);
  if (!body) {
    return jsonResponse(400, { error: 'Invalid JSON request body' });
  }

  try {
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
        if (p.accountDeletedAt || !isSafeRecordKey(p.id)) return false;
        if (mode === 'core') return coreByPlayer.has(p.id);
        return p.isActive || coreByPlayer.has(p.id);
      });

      let addedCount = 0;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before populating roster.');
          addedCount = 0;
          const nextDues = { ...doc.dues };
          for (const p of candidates) {
            if (getOwnEntry(nextDues, p.id)) continue;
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
      if (!playerName) {
        return jsonResponse(400, { error: 'playerName is required' });
      }

      const explicitId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined;
      const playerId = body.playerId ? String(body.playerId).trim() : undefined;
      if (explicitId !== undefined && !isSafeRecordKey(explicitId)) {
        return jsonResponse(400, { error: 'Invalid dues record id' });
      }
      if (playerId !== undefined && !isSafeRecordKey(playerId)) {
        return jsonResponse(400, { error: 'Invalid playerId' });
      }

      const tier = sanitizeTier(body.tier);
      const rawRollover = Number(body.rolloverCreditCents ?? 0);
      const rawPtAdj = Number(body.ptGameAdjustment ?? 0);
      if (!Number.isFinite(rawRollover) || rawRollover < 0 || !Number.isFinite(rawPtAdj)) {
        return jsonResponse(400, { error: 'Invalid numeric dues adjustment' });
      }
      const rolloverCreditCents = Math.max(0, Math.round(rawRollover));
      const ptGameAdjustment = Math.round(rawPtAdj);

      let ptRateOverrideCents: number | null = null;
      if (body.ptRateOverrideCents !== null && body.ptRateOverrideCents !== undefined && body.ptRateOverrideCents !== '') {
        const rawRate = Number(body.ptRateOverrideCents);
        if (!Number.isFinite(rawRate) || rawRate < 0) {
          return jsonResponse(400, { error: 'Invalid ptRateOverrideCents' });
        }
        ptRateOverrideCents = Math.round(rawRate);
      }

      if (
        body.expectedFeeCents !== undefined &&
        body.expectedFeeCents !== null &&
        (!Number.isFinite(Number(body.expectedFeeCents)) || Number(body.expectedFeeCents) < 0)
      ) {
        return jsonResponse(400, { error: 'Invalid expectedFeeCents' });
      }

      let resolvedDuesId = explicitId || playerId || `import-${buildUnlinkedDuesSlug(playerName)}`;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') {
            throw new Error('Season is closed. Use Record Payment for late straggler payments, or unlock season.');
          }
          // Disambiguate colliding unlinked slugs when creating a brand-new guest record
          let targetId = explicitId || playerId || `import-${buildUnlinkedDuesSlug(playerName)}`;
          if (!explicitId && !playerId) {
            const base = targetId;
            let suffix = 2;
            while (getOwnEntry(doc.dues, targetId)) {
              targetId = `${base}-${suffix++}`;
            }
          }
          resolvedDuesId = targetId;

          const existing = getOwnEntry(doc.dues, targetId);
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
            id: targetId,
            playerId: playerId ?? existing?.playerId,
            playerName,
            teamHint: typeof body.teamHint === 'string' ? body.teamHint.trim() || undefined : existing?.teamHint,
            tier,
            expectedFeeCents,
            feeReason: typeof body.feeReason === 'string' ? body.feeReason.trim() || undefined : existing?.feeReason,
            rolloverCreditCents,
            rolloverFromSeasonId:
              typeof body.rolloverFromSeasonId === 'string'
                ? body.rolloverFromSeasonId.trim() || undefined
                : existing?.rolloverFromSeasonId,
            rolloverNote:
              typeof body.rolloverNote === 'string' ? body.rolloverNote.trim() || undefined : existing?.rolloverNote,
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
            dues: { ...doc.dues, [targetId]: nextRec },
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_dues_upsert', `Updated dues for ${playerName} (${season.name})`, resolvedDuesId);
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
            error:
              'Cannot settle a late payment on a closed season because no other open season exists to receive the cash credit.',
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
        if (!isSafeRecordKey(duesId) || !Number.isFinite(amountCents) || amountCents <= 0) {
          return jsonResponse(400, { error: 'Valid duesId and positive amountCents are required' });
        }
        if (!getOwnEntry(currentDoc?.dues, duesId)) {
          return jsonResponse(404, { error: 'Player dues record not found' });
        }
        specs.push({
          duesId,
          amountCents,
          kind: body.kind === 'pt_game_fee' ? 'pt_game_fee' : 'season_fee',
        });
      } else {
        const rawDuesIds: unknown[] = Array.isArray(body.duesIds) ? body.duesIds : [];
        const trimmedIds = rawDuesIds.map((x) => String(x ?? '').trim()).filter(Boolean);
        if (trimmedIds.length === 0) {
          return jsonResponse(400, { error: 'duesIds must be a non-empty array' });
        }
        if (trimmedIds.some((id) => !isSafeRecordKey(id))) {
          return jsonResponse(400, { error: 'Invalid duesId in duesIds' });
        }
        // Deduplicate duesIds so duplicate IDs can never double-charge or orphan ledger entries
        const uniqueDuesIds = [...new Set(trimmedIds)];
        for (const duesId of uniqueDuesIds) {
          const rec = getOwnEntry(currentDoc?.dues, duesId);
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

      let recordedCount = 0;
      let pendingLedgerEntries: LedgerEntry[] = [];
      let committedPaymentIds: string[] = [];

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          // Enforce closed/open consistency inside CAS so concurrent close/unlock cannot cause cash drift
          if (isClosedSeason && doc.status !== 'closed') {
            throw new Error('Season was unlocked concurrently. Refresh and retry.');
          }
          if (!isClosedSeason && doc.status === 'closed') {
            throw new Error(
              'Season was closed concurrently. Refresh and retry to route payment to the active open season.'
            );
          }

          recordedCount = 0;
          pendingLedgerEntries = [];
          committedPaymentIds = [];

          const nextDues = { ...doc.dues };
          for (const s of specs) {
            const rec = getOwnEntry(nextDues, s.duesId);
            if (!rec) {
              if (action === 'record_payment') throw new Error('Player dues record not found');
              continue;
            }

            let amountCents = s.amountCents;
            if (action === 'bulk_mark_paid') {
              const games = rec.playerId ? clubCtx?.gamesPlayedByPlayer[rec.playerId] || 0 : 0;
              const liveSummary = computePlayerDuesSummary(rec, games, doc.defaults);
              if (liveSummary.balanceDueCents <= 0) continue;
              amountCents = liveSummary.balanceDueCents;
            }

            const paymentId = crypto.randomUUID();
            const ledgerId = stragglerTargetSeason ? crypto.randomUUID() : undefined;

            const payment: DuesPayment = {
              id: paymentId,
              amountCents,
              date,
              method,
              kind: s.kind,
              note,
              ...(stragglerTargetSeason
                ? {
                    settledInSeasonId: stragglerTargetSeason.id,
                    settledInSeasonName: stragglerTargetSeason.name,
                    linkedLedgerEntryId: ledgerId,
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
                    ? `Late payment ${formatCents(amountCents)} (${method}) settled in ${stragglerTargetSeason.name}`
                    : `Recorded payment ${formatCents(amountCents)} (${method}) on ${date}`,
                },
              ],
            };

            committedPaymentIds.push(paymentId);
            if (stragglerTargetSeason && ledgerId) {
              pendingLedgerEntries.push({
                id: ledgerId,
                date,
                type: 'credit',
                category: 'late_dues_prior_season',
                team: rec.teamHint || 'All Teams',
                description: `Late dues settled (${season.name}) — ${rec.playerName}`,
                counterparty: rec.playerName,
                amountCents,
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
                    summary: `Auto-posted late cash payment ${formatCents(amountCents)} from closed season ${season.name}`,
                  },
                ],
              });
            }

            recordedCount++;
          }

          if (recordedCount === 0) {
            throw new Error('None of the selected players have a remaining balance due');
          }

          return { ...doc, dues: nextDues };
        },
        defaultPrev
      );

      // Second phase for closed-season stragglers: write linked credits to open target season,
      // with compensating rollback on seasonId if target season fails or was closed concurrently.
      if (isClosedSeason && stragglerTargetSeason && pendingLedgerEntries.length > 0) {
        const entriesToPost = [...pendingLedgerEntries];
        const paymentIdSet = new Set(committedPaymentIds);
        try {
          await updateSeasonFinanceDoc(
            stragglerTargetSeason.id,
            stragglerTargetSeason.name,
            (targetDoc) => {
              if (targetDoc.status === 'closed') {
                throw new Error(
                  `Target active season "${targetDoc.seasonName}" is closed. Open a current season first.`
                );
              }
              const existingIds = new Set(targetDoc.ledger.map((e) => e.id));
              const fresh = entriesToPost.filter((e) => !existingIds.has(e.id));
              return {
                ...targetDoc,
                ledger: [...targetDoc.ledger, ...fresh],
              };
            },
            inferPreviousSeasonId(seasons, stragglerTargetSeason.id)
          );
        } catch (targetErr) {
          try {
            await updateSeasonFinanceDoc(
              seasonId,
              season.name,
              (rollbackDoc) => {
                const revertedDues = { ...rollbackDoc.dues };
                for (const s of specs) {
                  const r = getOwnEntry(revertedDues, s.duesId);
                  if (!r) continue;
                  const hadCommitted = r.payments.some((p) => paymentIdSet.has(p.id));
                  if (!hadCommitted) continue;
                  revertedDues[s.duesId] = {
                    ...r,
                    payments: r.payments.filter((p) => !paymentIdSet.has(p.id)),
                    history: (r.history || []).slice(0, -1),
                  };
                }
                return { ...rollbackDoc, dues: revertedDues };
              },
              defaultPrev
            );
          } catch (rbErr) {
            console.error('Failed to roll back straggler dues payment after target ledger failure:', rbErr);
          }
          throw targetErr;
        }
      }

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
      if (!isSafeRecordKey(duesId) || !paymentId || !reason) {
        return jsonResponse(400, { error: 'Valid duesId, paymentId, and reason are required' });
      }

      // Pre-check: if this is a closed-season straggler payment whose receiving season is now ALSO closed,
      // refuse voiding before mutating anything.
      const preDoc = await loadSeasonFinanceDoc(seasonId, { strong: true });
      const preRec = getOwnEntry(preDoc?.dues, duesId);
      const prePay = preRec?.payments.find((p) => p.id === paymentId);
      if (prePay?.settledInSeasonId) {
        const targetDoc = await loadSeasonFinanceDoc(prePay.settledInSeasonId, { strong: true });
        if (targetDoc?.status === 'closed') {
          return jsonResponse(400, {
            error: `Cannot void late payment: receiving season "${targetDoc.seasonName}" is closed. Unlock it first.`,
          });
        }
      }

      let linkedToVoid: { seasonId: string; ledgerId: string } | null = null;
      let prevPaymentSnapshot: DuesPayment | null = null;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          linkedToVoid = null;
          prevPaymentSnapshot = null;
          const rec = getOwnEntry(doc.dues, duesId);
          if (!rec) throw new Error('Player dues record not found');
          const payment = rec.payments.find((p) => p.id === paymentId);
          if (!payment) throw new Error('Payment not found');
          if (payment.voidedAt) throw new Error('Payment is already voided');
          if (doc.status === 'closed' && !payment.settledInSeasonId) {
            throw new Error('Cannot void a payment inside a closed season. Unlock the season first.');
          }
          prevPaymentSnapshot = { ...payment };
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

      // If this was a closed-season straggler payment, also soft-void its linked credit in the receiving season
      // (with in-CAS closed check, index fallback, and compensating rollback if Doc 2 fails).
      if (linkedToVoid) {
        const target = linkedToVoid as { seasonId: string; ledgerId: string };
        const restoreSnap = prevPaymentSnapshot ? { ...(prevPaymentSnapshot as DuesPayment) } : null;
        try {
          const targetSeason = await resolveSeasonMeta(target.seasonId, seasons);
          if (!targetSeason) {
            throw new Error('Cannot void late payment: receiving season finance record not found.');
          }
          await updateSeasonFinanceDoc(
            targetSeason.id,
            targetSeason.name,
            (tDoc) => {
              if (tDoc.status === 'closed') {
                throw new Error(
                  `Cannot void late payment: receiving season "${tDoc.seasonName}" is closed. Unlock it first.`
                );
              }
              return {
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
              };
            },
            inferPreviousSeasonId(seasons, targetSeason.id)
          );
        } catch (doc2Err) {
          if (restoreSnap) {
            try {
              await updateSeasonFinanceDoc(
                seasonId,
                season.name,
                (rbDoc) => {
                  const r = getOwnEntry(rbDoc.dues, duesId);
                  if (!r) return rbDoc;
                  return {
                    ...rbDoc,
                    dues: {
                      ...rbDoc.dues,
                      [duesId]: {
                        ...r,
                        payments: r.payments.map((p) => (p.id === paymentId ? restoreSnap : p)),
                        history: (r.history || []).slice(0, -1),
                      },
                    },
                  };
                },
                defaultPrev
              );
            } catch (rbErr) {
              console.error('Failed to roll back void_payment after target ledger void failure:', rbErr);
            }
          }
          throw doc2Err;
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

      for (const r of rows) {
        if (!r || typeof r !== 'object') {
          return jsonResponse(400, { error: 'Each CSV row must be an object' });
        }
        if (r.playerId !== undefined && r.playerId !== null && r.playerId !== '' && !isSafeRecordKey(String(r.playerId))) {
          return jsonResponse(400, { error: 'Invalid playerId in CSV row' });
        }
        if (r.expectedFeeCents !== undefined && r.expectedFeeCents !== null && r.expectedFeeCents !== '') {
          const expNum = Number(r.expectedFeeCents);
          if (!Number.isFinite(expNum) || expNum < 0) {
            return jsonResponse(400, { error: 'Invalid expectedFeeCents in CSV row' });
          }
        }
        if (r.amountPaidCents !== undefined && r.amountPaidCents !== null && r.amountPaidCents !== '') {
          const paidNum = Number(r.amountPaidCents);
          if (!Number.isFinite(paidNum) || paidNum < 0) {
            return jsonResponse(400, { error: 'Invalid amountPaidCents in CSV row' });
          }
        }
      }

      const paymentDate = normalizeIsoDate(body.defaultDate, today);

      let importedCount = 0;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before importing CSV.');
          importedCount = 0;
          const nextDues = { ...doc.dues };
          // Remember which playerIds already had active payments BEFORE this import batch so multiple
          // partial-payment rows for the same player within one CSV import both get recorded cleanly.
          const preExistingPaidIds = new Set(
            Object.entries(doc.dues)
              .filter(([k, rec]) => isSafeRecordKey(k) && (rec.payments || []).some((p) => !p.voidedAt))
              .map(([k]) => k)
          );
          const batchAssignedIds = new Set<string>();

          for (const r of rows) {
            const playerName = String(r.playerName || r.rawName || '').trim();
            if (!playerName) continue;
            const playerId = r.playerId ? String(r.playerId).trim() : undefined;

            let duesId: string;
            if (playerId) {
              duesId = playerId;
            } else {
              const base = `import-${buildUnlinkedDuesSlug(playerName)}`;
              duesId = base;
              let suffix = 2;
              while (
                batchAssignedIds.has(duesId) ||
                (getOwnEntry(nextDues, duesId) &&
                  getOwnEntry(nextDues, duesId)!.playerName.toLowerCase() !== playerName.toLowerCase())
              ) {
                duesId = `${base}-${suffix++}`;
              }
            }
            const seenInThisBatch = batchAssignedIds.has(duesId);
            batchAssignedIds.add(duesId);

            const tier = sanitizeTier(r.tier);
            const expectedFeeCents =
              tier === 'full_time' || tier === 'concession'
                ? Math.max(0, Math.round(Number(r.expectedFeeCents) || 0))
                : 0;
            const amountPaidCents = Math.max(0, Math.round(Number(r.amountPaidCents) || 0));
            const method = normalizePaymentMethod(r.method || 'zelle');
            const comments = typeof r.comments === 'string' ? r.comments.trim() || undefined : undefined;

            const existing = getOwnEntry(nextDues, duesId);
            const payments = [...(existing?.payments || [])];
            if (amountPaidCents > 0 && !preExistingPaidIds.has(duesId)) {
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

            const mergedNotes =
              seenInThisBatch && existing?.notes && comments && existing.notes !== comments
                ? `${existing.notes}; ${comments}`
                : comments || existing?.notes;

            nextDues[duesId] = {
              id: duesId,
              playerId: playerId ?? existing?.playerId,
              playerName: seenInThisBatch && existing ? existing.playerName : playerName,
              teamHint: existing?.teamHint,
              tier: seenInThisBatch && existing ? existing.tier : tier,
              expectedFeeCents: seenInThisBatch && existing ? existing.expectedFeeCents : expectedFeeCents,
              feeReason: seenInThisBatch && existing?.feeReason ? existing.feeReason : comments || existing?.feeReason,
              rolloverCreditCents: existing?.rolloverCreditCents || 0,
              ptGameAdjustment: existing?.ptGameAdjustment || 0,
              payments,
              notes: mergedNotes,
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
    return jsonResponse(/closed|unlocked|not found|already|required|remaining balance|cannot/i.test(msg) ? 400 : 500, {
      error: msg,
    });
  }
};

export const handler = withTelemetry('finance-dues-save', handle);

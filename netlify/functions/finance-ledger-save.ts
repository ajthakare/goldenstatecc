import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import type { LedgerEntry } from '../../src/types/finance';
import { addAuditLog } from '../../src/utils/auditLog';
import {
  computePlayerDuesSummary,
  formatCents,
  isValidFinanceCategory,
  normalizeFinanceCategory,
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

/**
 * Manage Season Ledger entries (Credits & Debits, Umpiring Settlement via settledSourceKeys,
 * Soft-Void / Restore with permanent history, and CSV batch import).
 * POST /.netlify/functions/finance-ledger-save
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

    const { seasons } = await loadSeasonsList();
    const season = seasons.find((s) => s.id === seasonId);
    if (!season) return jsonResponse(404, { error: 'Season not found' });

    const actor = session.username || session.email || 'admin';
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const defaultPrev = inferPreviousSeasonId(seasons, seasonId);

    // ------------------------------------------------------------------------
    // 1. Create Ledger Entry (also used by 1-click Umpiring Reimbursement Sync)
    // ------------------------------------------------------------------------
    if (action === 'create') {
      const type: 'debit' | 'credit' = body.type === 'credit' ? 'credit' : 'debit';
      const amountCents = Math.round(Number(body.amountCents));
      const description = String(body.description || '').trim();
      if (!description || !Number.isFinite(amountCents) || amountCents <= 0) {
        return jsonResponse(400, { error: 'description and positive amountCents are required' });
      }

      const category = isValidFinanceCategory(String(body.category || ''))
        ? body.category
        : normalizeFinanceCategory(body.category || description, type);
      const date = normalizeIsoDate(body.date, today);
      const team = String(body.team || 'All Teams').trim() || 'All Teams';
      const method = normalizePaymentMethod(body.method || 'zelle');
      const qtyNum = body.qty !== null && body.qty !== undefined && body.qty !== '' ? Number(body.qty) : null;
      const qty = qtyNum !== null && Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : null;
      const unitNum =
        body.unitPriceCents !== null && body.unitPriceCents !== undefined && body.unitPriceCents !== ''
          ? Math.round(Number(body.unitPriceCents))
          : null;
      const unitPriceCents = unitNum !== null && Number.isFinite(unitNum) && unitNum >= 0 ? unitNum : null;
      const settledSourceKeys: string[] | undefined = Array.isArray(body.settledSourceKeys)
        ? [...new Set<string>(body.settledSourceKeys.map((k: unknown) => String(k).trim()).filter(Boolean))]
        : undefined;

      const entry: LedgerEntry = {
        id: crypto.randomUUID(),
        date,
        type,
        category,
        team,
        description,
        counterparty: typeof body.counterparty === 'string' && body.counterparty.trim() ? body.counterparty.trim() : undefined,
        qty,
        unitPriceCents,
        amountCents,
        method,
        projectTag: typeof body.projectTag === 'string' && body.projectTag.trim() ? body.projectTag.trim() : undefined,
        remarks: typeof body.remarks === 'string' && body.remarks.trim() ? body.remarks.trim() : undefined,
        settledSourceKeys: settledSourceKeys?.length ? settledSourceKeys : undefined,
        createdAt: now,
        createdBy: actor,
        updatedAt: now,
        updatedBy: actor,
        history: [
          {
            at: now,
            by: actor,
            action: 'created',
            summary: `Created ${type} ${formatCents(amountCents)} — ${description}${settledSourceKeys?.length ? ` (settled ${settledSourceKeys.length} umpiring record(s))` : ''}`,
          },
        ],
      };

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before adding ledger entries.');
          // Guard against double-settling the same umpiring source keys
          if (entry.settledSourceKeys?.length) {
            const alreadySettled = new Set(
              doc.ledger.filter((e) => !e.voidedAt).flatMap((e) => e.settledSourceKeys || [])
            );
            const dup = entry.settledSourceKeys.find((k) => alreadySettled.has(k));
            if (dup) {
              throw new Error('One or more of these umpiring records have already been reimbursed.');
            }
          }
          return {
            ...doc,
            ledger: [...doc.ledger, entry],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_ledger_create', `${type.toUpperCase()} ${formatCents(amountCents)}: ${description} (${season.name})`, entry.id);
      return jsonResponse(200, { success: true, entry, doc: saved });
    }

    // ------------------------------------------------------------------------
    // 2. Update Ledger Entry (records before/after history)
    // ------------------------------------------------------------------------
    if (action === 'update') {
      const entryId = String(body.entryId || '').trim();
      if (!entryId) return jsonResponse(400, { error: 'entryId is required' });

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before editing ledger entries.');
          const idx = doc.ledger.findIndex((e) => e.id === entryId);
          if (idx === -1) throw new Error('Ledger entry not found');
          const prev = doc.ledger[idx];
          if (prev.voidedAt) throw new Error('Cannot edit a voided entry. Restore it first if needed.');
          if (prev.sourceClosedSeasonId && prev.sourceDuesId && prev.sourcePaymentId) {
            throw new Error(
              'Auto-posted late-dues credits cannot be edited directly. Void it and record a new payment from the source season instead.'
            );
          }

          const type: 'debit' | 'credit' = body.type === 'credit' ? 'credit' : body.type === 'debit' ? 'debit' : prev.type;
          const amountCents =
            body.amountCents !== undefined ? Math.round(Number(body.amountCents)) : prev.amountCents;
          const description =
            body.description !== undefined ? String(body.description).trim() : prev.description;
          if (!description || !Number.isFinite(amountCents) || amountCents <= 0) {
            throw new Error('Valid description and positive amountCents are required');
          }

          const category =
            body.category !== undefined && isValidFinanceCategory(String(body.category))
              ? body.category
              : prev.category;
          const date = body.date !== undefined ? normalizeIsoDate(body.date, prev.date) : prev.date;
          const team = body.team !== undefined ? String(body.team).trim() || 'All Teams' : prev.team;
          const method = body.method !== undefined ? normalizePaymentMethod(body.method) : prev.method;
          const qty =
            body.qty !== undefined
              ? body.qty === null || body.qty === ''
                ? null
                : Number(body.qty) > 0
                  ? Number(body.qty)
                  : null
              : prev.qty;
          const unitPriceCents =
            body.unitPriceCents !== undefined
              ? body.unitPriceCents === null || body.unitPriceCents === ''
                ? null
                : Math.round(Number(body.unitPriceCents))
              : prev.unitPriceCents;

          const updated: LedgerEntry = {
            ...prev,
            date,
            type,
            category,
            team,
            description,
            counterparty:
              body.counterparty !== undefined
                ? String(body.counterparty).trim() || undefined
                : prev.counterparty,
            qty,
            unitPriceCents,
            amountCents,
            method,
            projectTag:
              body.projectTag !== undefined
                ? String(body.projectTag).trim() || undefined
                : prev.projectTag,
            remarks:
              body.remarks !== undefined
                ? String(body.remarks).trim() || undefined
                : prev.remarks,
            updatedAt: now,
            updatedBy: actor,
            history: [
              ...(prev.history || []),
              {
                at: now,
                by: actor,
                action: 'updated',
                summary: `Updated ${type} ${formatCents(amountCents)} — ${description}`,
                before: {
                  date: prev.date,
                  type: prev.type,
                  category: prev.category,
                  team: prev.team,
                  description: prev.description,
                  amountCents: prev.amountCents,
                },
                after: { date, type, category, team, description, amountCents },
              },
            ],
          };

          const nextLedger = [...doc.ledger];
          nextLedger[idx] = updated;
          return { ...doc, ledger: nextLedger };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_ledger_update', `Updated ledger entry ${entryId} (${season.name})`, entryId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    // ------------------------------------------------------------------------
    // 3. Soft-Void or Restore Ledger Entry
    // ------------------------------------------------------------------------
    if (action === 'void' || action === 'restore') {
      const entryId = String(body.entryId || '').trim();
      const reason = String(body.reason || '').trim();
      if (!entryId) return jsonResponse(400, { error: 'entryId is required' });
      if (action === 'void' && !reason) {
        return jsonResponse(400, { error: 'A void reason is required' });
      }

      // Pre-check on restore: if this is an auto-posted late-dues credit from a closed season,
      // refuse restoring when the linked player has since paid (or no longer owes this amount)
      // so restoring an older voided credit can never double-count cash or over-credit dues.
      if (action === 'restore') {
        const preDoc = await loadSeasonFinanceDoc(seasonId, { strong: true });
        const preEntry = preDoc?.ledger.find((e) => e.id === entryId);
        if (
          preEntry?.voidedAt &&
          preEntry.sourceClosedSeasonId &&
          preEntry.sourceDuesId &&
          preEntry.sourcePaymentId
        ) {
          const sourceDoc = await loadSeasonFinanceDoc(preEntry.sourceClosedSeasonId, { strong: true });
          const sourceRec = sourceDoc?.dues[preEntry.sourceDuesId];
          const sourcePay = sourceRec?.payments.find((p) => p.id === preEntry.sourcePaymentId);
          if (!sourceDoc || !sourceRec || !sourcePay) {
            return jsonResponse(400, {
              error: 'Cannot restore late-dues credit: linked source dues record no longer exists.',
            });
          }
          if (!sourcePay.voidedAt) {
            return jsonResponse(400, {
              error: 'Cannot restore late-dues credit: linked source payment is already active.',
            });
          }
          const games =
            sourceRec.tier === 'part_time' && sourceRec.playerId
              ? (await loadSeasonClubContext(preEntry.sourceClosedSeasonId)).gamesPlayedByPlayer[
                  sourceRec.playerId
                ] || 0
              : 0;
          const summary = computePlayerDuesSummary(sourceRec, games, sourceDoc.defaults);
          if (summary.balanceDueCents < preEntry.amountCents) {
            return jsonResponse(400, {
              error: `Cannot restore late-dues credit (${formatCents(preEntry.amountCents)}): ${sourceRec.playerName} only has ${formatCents(summary.balanceDueCents)} remaining due in ${sourceDoc.seasonName} (another payment already covers this balance).`,
            });
          }
        }
      }

      let linkedLateDues: {
        seasonId: string;
        duesId: string;
        paymentId: string;
        amountCents: number;
      } | null = null;

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before modifying ledger entries.');
          const idx = doc.ledger.findIndex((e) => e.id === entryId);
          if (idx === -1) throw new Error('Ledger entry not found');
          const prev = doc.ledger[idx];

          if (action === 'void' && prev.voidedAt) {
            throw new Error('Ledger entry is already voided');
          }
          if (action === 'restore') {
            if (!prev.voidedAt) {
              throw new Error('Ledger entry is not voided');
            }
            // Enforce the same umpiring double-settle guard on restore as on create
            if (prev.settledSourceKeys?.length) {
              const alreadySettled = new Set(
                doc.ledger
                  .filter((e) => !e.voidedAt && e.id !== entryId)
                  .flatMap((e) => e.settledSourceKeys || [])
              );
              const dup = prev.settledSourceKeys.find((k) => alreadySettled.has(k));
              if (dup) {
                throw new Error(
                  'Cannot restore: one or more of these umpiring records have already been reimbursed in another entry.'
                );
              }
            }
          }

          if (prev.sourceClosedSeasonId && prev.sourceDuesId && prev.sourcePaymentId) {
            linkedLateDues = {
              seasonId: prev.sourceClosedSeasonId,
              duesId: prev.sourceDuesId,
              paymentId: prev.sourcePaymentId,
              amountCents: prev.amountCents,
            };
          } else {
            linkedLateDues = null;
          }

          const nextEntry: LedgerEntry =
            action === 'void'
              ? {
                  ...prev,
                  voidedAt: now,
                  voidedBy: actor,
                  voidReason: reason,
                  updatedAt: now,
                  updatedBy: actor,
                  history: [
                    ...(prev.history || []),
                    {
                      at: now,
                      by: actor,
                      action: 'voided',
                      summary: `Voided ${formatCents(prev.amountCents)}: ${reason}`,
                    },
                  ],
                }
              : {
                  ...prev,
                  voidedAt: undefined,
                  voidedBy: undefined,
                  voidReason: undefined,
                  updatedAt: now,
                  updatedBy: actor,
                  history: [
                    ...(prev.history || []),
                    {
                      at: now,
                      by: actor,
                      action: 'restored',
                      summary: `Restored voided entry${reason ? `: ${reason}` : ''}`,
                    },
                  ],
                };

          const nextLedger = [...doc.ledger];
          nextLedger[idx] = nextEntry;
          return { ...doc, ledger: nextLedger };
        },
        defaultPrev
      );

      // Keep closed-season straggler DuesPayment in sync when its auto-posted ledger credit is voided/restored
      if (linkedLateDues) {
        const link = linkedLateDues as {
          seasonId: string;
          duesId: string;
          paymentId: string;
          amountCents: number;
        };
        const sourceSeason = seasons.find((s) => s.id === link.seasonId);
        if (sourceSeason) {
          await updateSeasonFinanceDoc(
            sourceSeason.id,
            sourceSeason.name,
            (sDoc) => {
              const rec = sDoc.dues[link.duesId];
              if (!rec) return sDoc;
              const pay = rec.payments.find((p) => p.id === link.paymentId);
              if (!pay) return sDoc;
              if (action === 'void' && pay.voidedAt) return sDoc;
              if (action === 'restore' && !pay.voidedAt) return sDoc;

              const nextPayments = rec.payments.map((p) => {
                if (p.id !== link.paymentId) return p;
                if (action === 'void') {
                  return {
                    ...p,
                    voidedAt: now,
                    voidedBy: actor,
                    voidReason: `Linked ledger credit voided in ${season.name}: ${reason}`,
                  };
                }
                const { voidedAt: _a, voidedBy: _b, voidReason: _r, ...rest } = p;
                return rest;
              });

              return {
                ...sDoc,
                dues: {
                  ...sDoc.dues,
                  [link.duesId]: {
                    ...rec,
                    payments: nextPayments,
                    updatedAt: now,
                    updatedBy: actor,
                    history: [
                      ...(rec.history || []),
                      {
                        at: now,
                        by: actor,
                        action: action === 'void' ? 'voided' : 'restored',
                        summary:
                          action === 'void'
                            ? `Auto-voided late payment ${formatCents(link.amountCents)} because linked ledger credit in ${season.name} was voided: ${reason}`
                            : `Auto-restored late payment ${formatCents(link.amountCents)} because linked ledger credit in ${season.name} was restored`,
                      },
                    ],
                  },
                },
              };
            },
            inferPreviousSeasonId(seasons, sourceSeason.id)
          );
        }
      }

      await addAuditLog(actor, `finance_ledger_${action}`, `${action.toUpperCase()} ledger entry ${entryId} (${season.name})`, entryId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    // ------------------------------------------------------------------------
    // 4. Batch Import Previewed CSV Rows
    // ------------------------------------------------------------------------
    if (action === 'import_csv') {
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (rows.length === 0) return jsonResponse(400, { error: 'rows must be a non-empty array' });

      const createdEntries: LedgerEntry[] = [];
      for (const r of rows) {
        const type: 'debit' | 'credit' = r.type === 'credit' ? 'credit' : 'debit';
        const amountCents = Math.round(Number(r.amountCents) || 0);
        const description = String(r.description || '').trim();
        if (!description || amountCents <= 0) continue;
        const category = isValidFinanceCategory(String(r.category || ''))
          ? r.category
          : normalizeFinanceCategory(r.category || description, type);

        createdEntries.push({
          id: crypto.randomUUID(),
          date: normalizeIsoDate(r.date, today),
          type,
          category,
          team: String(r.team || 'All Teams').trim() || 'All Teams',
          description,
          counterparty: typeof r.counterparty === 'string' && r.counterparty.trim() ? r.counterparty.trim() : undefined,
          qty: r.qty != null && Number(r.qty) > 0 ? Number(r.qty) : null,
          unitPriceCents: r.unitPriceCents != null && Number(r.unitPriceCents) >= 0 ? Math.round(Number(r.unitPriceCents)) : null,
          amountCents,
          method: normalizePaymentMethod(r.method || 'zelle'),
          projectTag: typeof r.projectTag === 'string' && r.projectTag.trim() ? r.projectTag.trim() : undefined,
          remarks: typeof r.remarks === 'string' && r.remarks.trim() ? r.remarks.trim() : undefined,
          createdAt: now,
          createdBy: actor,
          updatedAt: now,
          updatedBy: actor,
          history: [
            {
              at: now,
              by: actor,
              action: 'imported',
              summary: `Imported via CSV (${type} ${formatCents(amountCents)})`,
            },
          ],
        });
      }

      if (createdEntries.length === 0) {
        return jsonResponse(400, { error: 'No valid rows with positive amount found' });
      }

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before importing CSV.');
          return {
            ...doc,
            ledger: [...doc.ledger, ...createdEntries],
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'imported',
                summary: `Imported ${createdEntries.length} ledger row(s) via CSV`,
              },
            ],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_ledger_import', `Imported ${createdEntries.length} ledger entries into ${season.name}`, seasonId);
      return jsonResponse(200, { success: true, importedCount: createdEntries.length, doc: saved });
    }

    return jsonResponse(400, { error: `Unknown action: ${String(action)}` });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to save ledger entry';
    return jsonResponse(/closed|not found|not voided|cannot be edited|already|required|valid/i.test(msg) ? 400 : 500, { error: msg });
  }
};

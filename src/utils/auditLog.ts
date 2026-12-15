import { getStore } from '@netlify/blobs';
import { updateJSON } from '../../netlify/functions/_blobs';
import { audit, legacyAuditInput } from '../telemetry/server/audit';

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  username: string;
  action: string;
  description: string;
  target?: string;
  details?: Record<string, any>;
}

/**
 * Add an audit log entry.
 *
 * Writes two logs while they run side by side (see src/telemetry/README.md):
 * - the old monthly list, logs-YYYY-MM in `audit-logs` (what /admin/audit-logs shows)
 * - an event in the new `audit-trail` store, named from LEGACY_AUDIT_ACTIONS,
 *   with who / page / device from the request (the function must be wrapped
 *   in withTelemetry; tests/unit/telemetry-audit.test.ts checks)
 *
 * The monthly list is saved with updateJSON, so two actions at the same
 * moment no longer overwrite each other's entry. Never throws.
 */
export async function addAuditLog(
  username: string,
  action: string,
  description: string,
  target?: string,
  details?: Record<string, any>
): Promise<void> {
  const legacy = legacyAuditInput(action, description, target, details);
  await Promise.all([
    addToMonthlyLog(username, action, description, target, details),
    audit(legacy.event, legacy.input),
  ]);
}

async function addToMonthlyLog(
  username: string,
  action: string,
  description: string,
  target?: string,
  details?: Record<string, any>
): Promise<void> {
  try {
    // Get current month key (e.g., "2026-02")
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const logKey = `logs-${monthKey}`;

    const logsStore = getStore({
      name: 'audit-logs',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });

    const logEntry: AuditLogEntry = {
      id: crypto.randomUUID(),
      timestamp: now.toISOString(),
      username,
      action,
      description,
      target,
      details,
    };

    await updateJSON<AuditLogEntry[]>(logsStore, logKey, (logs) => [...(logs || []), logEntry]);

    console.log(`Audit log added: ${username} - ${description}`);
  } catch (error) {
    console.error('Failed to add audit log:', error);
    // Don't throw - logging failure shouldn't break the main operation
  }
}

/**
 * Get audit logs for a specific month
 */
export async function getAuditLogs(
  year: number,
  month: number
): Promise<AuditLogEntry[]> {
  const monthKey = `${year}-${String(month).padStart(2, '0')}`;
  const logKey = `logs-${monthKey}`;

  const logsStore = getStore({
    name: 'audit-logs',
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });

  const logs = (await logsStore.get(logKey, { type: 'json' })) as
    | AuditLogEntry[]
    | null;

  return logs || [];
}

/**
 * List available log months
 */
export async function listLogMonths(): Promise<string[]> {
  const logsStore = getStore({
    name: 'audit-logs',
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });

  const { blobs } = await logsStore.list();

  // Extract month keys from blob keys (logs-YYYY-MM)
  const months = blobs
    .map((blob) => blob.key.replace('logs-', ''))
    .filter((key) => /^\d{4}-\d{2}$/.test(key))
    .sort()
    .reverse(); // Most recent first

  return months;
}

/**
 * Build a specific, human-readable diff between two versions of an object,
 * limited to a given set of fields. Returns both a structured diff (for
 * `details`) and a ready-to-use summary string (for `description`) showing
 * actual old -> new values instead of just field names.
 *
 * @param before - Object state prior to the change
 * @param after - Object state after the change
 * @param fields - Which keys to compare
 * @param labels - Optional friendlier display names for fields
 */
export function buildFieldDiff(
  before: Record<string, any>,
  after: Record<string, any>,
  fields: string[],
  labels?: Record<string, string>
): { changedFields: string[]; changes: Record<string, { from: any; to: any }>; summary: string } {
  const changedFields: string[] = [];
  const changes: Record<string, { from: any; to: any }> = {};

  for (const field of fields) {
    const from = before?.[field];
    const to = after?.[field];
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      changedFields.push(field);
      changes[field] = { from, to };
    }
  }

  const summary = changedFields
    .map((field) => {
      const label = labels?.[field] || field;
      const { from, to } = changes[field];
      const fromStr = from === undefined || from === null || from === '' ? '(empty)' : from;
      const toStr = to === undefined || to === null || to === '' ? '(empty)' : to;
      return `${label}: ${fromStr} → ${toStr}`;
    })
    .join(', ');

  return { changedFields, changes, summary };
}

/**
 * Delete logs older than specified days
 */
export async function cleanupOldLogs(daysToKeep: number = 30): Promise<number> {
  const logsStore = getStore({
    name: 'audit-logs',
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });

  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
  const cutoffKey = `${cutoffDate.getFullYear()}-${String(cutoffDate.getMonth() + 1).padStart(2, '0')}`;

  const { blobs } = await logsStore.list();
  let deletedCount = 0;

  for (const blob of blobs) {
    const monthKey = blob.key.replace('logs-', '');
    if (monthKey < cutoffKey) {
      await logsStore.delete(blob.key);
      deletedCount++;
      console.log(`Deleted old audit log: ${blob.key}`);
    }
  }

  return deletedCount;
}

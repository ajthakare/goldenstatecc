import { audit, legacyAuditInput } from '../telemetry/server/audit';

/**
 * Record an admin or member action in the telemetry audit stream (`audit-trail`,
 * shown at /admin/activity). The event name comes from LEGACY_AUDIT_ACTIONS; who,
 * page and device come from the request (the function must be wrapped in
 * withTelemetry; tests/unit/telemetry-audit.test.ts checks both). Never throws.
 *
 * The old monthly list (`audit-logs`, /admin/audit-logs) was retired in Dec 2026;
 * its history was copied into the audit trail and the store is kept read-only.
 */
export async function addAuditLog(
  _username: string,
  action: string,
  description: string,
  target?: string,
  details?: Record<string, any>
): Promise<void> {
  const legacy = legacyAuditInput(action, description, target, details);
  await audit(legacy.event, legacy.input);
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

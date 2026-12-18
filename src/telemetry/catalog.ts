/**
 * The tracking plan: every telemetry event the club records, and the
 * properties each one may carry. One list for the website, the apps and the
 * server, so names stay consistent and the dashboard can group them.
 *
 * Naming: `<domain>.<object>.<past-tense verb>`, lower case, e.g.
 * `page.viewed`, `ui.clicked`, later `availability.vote.submitted`.
 *
 * To track something new:
 * - a click: add the control to TRACKED_CONTROLS and put
 *   `data-track="<control>"` on the element (tests/unit/telemetry.test.ts
 *   fails if the two disagree)
 * - a page with an id in its URL: add it to ROUTE_TARGETS so the id is kept
 * - anything else: add an event here; the ingest endpoint drops events and
 *   properties that aren't listed
 *
 * Never add a property that holds free text someone typed, a phone number,
 * an email or a password.
 */

export const TELEMETRY_SCHEMA_VERSION = 1;

export type PropSpec =
  | { type: 'string'; max?: number }
  | { type: 'number'; min?: number; max?: number }
  | { type: 'boolean' }
  | { type: 'enum'; values: readonly string[] };

export interface EventSpec {
  description: string;
  props: Record<string, PropSpec>;
}

/**
 * Controls tracked by `data-track`, named `<page or area>.<control>`.
 * Page views are already recorded, so only tag what a page view can't show:
 * a choice made on the page, or a link that leaves the site.
 */
export const TRACKED_CONTROLS = [
  'fixtures.view.week',
  'fixtures.view.month',
  'fixtures.view.grid',
  'feed.scorecard.opened',
  'feed.link.opened',
  'get-app.app-store.opened',
  'get-app.play-store.opened',
  'ios-retired.app-store.opened',
  'ios-retired.browser.opened',
] as const;
export type TrackedControl = (typeof TRACKED_CONTROLS)[number];

/** Events the website and apps send to telemetry-ingest. */
export const CLIENT_EVENTS = {
  'page.viewed': {
    description: 'A page (website) or screen (app) was opened',
    props: {
      /** Host of the site that linked here, when it isn't ours (e.g. instagram.com) */
      ref: { type: 'string', max: 100 },
    },
  },
  'page.left': {
    description: 'The page was hidden or closed; how long it was on screen since the last report',
    props: {
      visibleMs: { type: 'number', min: 0, max: 6 * 60 * 60 * 1000 },
      scrollPct: { type: 'number', min: 0, max: 100 },
    },
  },
  'ui.clicked': {
    description: 'A tracked control was used (data-track)',
    props: {
      control: { type: 'enum', values: TRACKED_CONTROLS },
    },
  },
} as const satisfies Record<string, EventSpec>;

export type ClientEventName = keyof typeof CLIENT_EVENTS;

/** Properties an event must carry to be kept */
export const REQUIRED_PROPS: Partial<Record<ClientEventName, readonly string[]>> = {
  'page.left': ['visibleMs'],
  'ui.clicked': ['control'],
};

/**
 * Pages whose URL names something: the id is kept as the event's target, so
 * the dashboard can count, say, views per player profile. Other URL
 * parameters and every query string are dropped.
 */
export const ROUTE_TARGETS: Record<string, { param: string; type: string }> = {
  '/players/[id]': { param: 'id', type: 'player' },
  '/admin/availability/[seasonId]': { param: 'seasonId', type: 'season' },
};

/** Where an event came from */
export const CHANNELS = ['web', 'pwa-player', 'pwa-admin', 'ios', 'android', 'server', 'unknown'] as const;
export type Channel = (typeof CHANNELS)[number];

/** Channels a browser may claim for itself in the batch body (sendBeacon can't set headers) */
export const BROWSER_CHANNELS: readonly Channel[] = ['web', 'pwa-player', 'pwa-admin'];

export const FORMS = ['mobile', 'tablet', 'desktop', 'unknown'] as const;
export type Form = (typeof FORMS)[number];

export const OPERATING_SYSTEMS = ['ios', 'android', 'mac', 'windows', 'linux', 'other'] as const;
export type OperatingSystem = (typeof OPERATING_SYSTEMS)[number];

// ============================================================================
// Audit stream: who changed what, written by the functions themselves
// ============================================================================

export const AUDIT_OUTCOMES = ['ok', 'error', 'denied', 'invalid'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/**
 * Every audit event, `<domain>.<object>.<past-tense verb>`. Functions record
 * them through addAuditLog (mapped below) or audit() directly; the
 * withTelemetry wrapper adds `api.request.failed` on its own.
 */
export const AUDIT_EVENTS = [
  // Sign-in
  'auth.login.succeeded', 'auth.login.failed', 'auth.logout.completed',
  'auth.password-reset.completed', 'auth.password-reset.closed', 'auth.password-reset.rejected',
  // Requests that failed or were refused (withTelemetry)
  'api.request.failed',
  // Members and admins
  'account.self.deleted',
  'members.registration.submitted', 'members.registration.approved', 'members.registration.rejected',
  'members.account.suspended', 'members.account.reactivated',
  'users.admin.promoted', 'users.admin.deleted', 'users.role.changed', 'users.club-roles.changed',
  'profile.details.updated', 'profile.photo.updated', 'profile.photo.removed',
  'players.player.created', 'players.player.updated', 'players.player.deleted', 'players.player.imported',
  // Seasons, roster, fixtures, availability
  'seasons.season.created', 'seasons.season.updated', 'seasons.season.deleted',
  'roster.core.updated', 'roster.core.bulk-updated',
  'fixtures.fixture.created', 'fixtures.fixture.updated', 'fixtures.fixture.deleted', 'fixtures.fixture.imported',
  'fixtures.result.recorded',
  'availability.record.created', 'availability.selection.updated', 'availability.vote.submitted',
  'umpiring.duty.created', 'umpiring.duty.updated', 'umpiring.duty.deleted', 'umpiring.duty.imported',
  // Practice
  'practice.session.created', 'practice.session.updated', 'practice.session.deleted',
  'practice.session.locked', 'practice.session.unlocked', 'practice.settings.updated',
  'practice.response.submitted', 'practice.player.added', 'practice.player.removed', 'practice.extras.updated',
  // Club Feed, notifications, rules, highlights, check-in
  'feed.post.hidden', 'feed.post.unhidden',
  'push.notification.sent',
  'notifications.group.created', 'notifications.group.updated', 'notifications.group.deleted',
  'notifications.group-template.updated',
  'rules.question.asked', 'rules.question.failed',
  'highlights.render.dispatched', 'highlights.artifact.deleted',
  'winter-checkin.response.submitted', 'winter-checkin.response.updated', 'winter-checkin.response.deleted',
  // Finance
  'finance.budget.saved', 'finance.budget.cloned',
  'finance.dues.upserted', 'finance.dues.populated', 'finance.dues.imported',
  'finance.dues.payment-recorded', 'finance.dues.payment-voided',
  'finance.ledger.created', 'finance.ledger.updated', 'finance.ledger.imported',
  'finance.ledger.voided', 'finance.ledger.restored',
  'finance.config.updated', 'finance.chain.updated', 'finance.bofa.verified',
  'finance.season.closed', 'finance.season.unlocked',
  // An addAuditLog action missing from LEGACY_AUDIT_ACTIONS (a test keeps this empty)
  'legacy.action.unmapped',
] as const;
export type AuditEventName = (typeof AUDIT_EVENTS)[number];

/**
 * The action names addAuditLog is called with today, and the event each
 * becomes. While both logs run side by side, call sites keep these names;
 * the cutover PR replaces addAuditLog with audit() and drops this map.
 */
export const LEGACY_AUDIT_ACTIONS: Record<string, AuditEventName> = {
  ACCOUNT_DELETED: 'account.self.deleted',
  MEMBER_REGISTRATION: 'members.registration.submitted',
  MEMBER_APPROVED: 'members.registration.approved',
  MEMBER_CREATED_FROM_REGISTRATION: 'members.registration.approved',
  MEMBER_REJECTED: 'members.registration.rejected',
  MEMBER_SUSPENDED: 'members.account.suspended',
  MEMBER_REACTIVATED: 'members.account.reactivated',
  PROMOTE_TO_ADMIN: 'users.admin.promoted',
  admin_user_delete: 'users.admin.deleted',
  admin_user_role_change: 'users.role.changed',
  admin_user_club_roles_change: 'users.club-roles.changed',
  PROFILE_UPDATED: 'profile.details.updated',
  PROFILE_PHOTO_UPDATED: 'profile.photo.updated',
  PROFILE_PHOTO_REMOVED: 'profile.photo.removed',
  player_create: 'players.player.created',
  player_update: 'players.player.updated',
  player_delete: 'players.player.deleted',
  player_import: 'players.player.imported',
  password_reset_complete: 'auth.password-reset.completed',
  password_reset_close: 'auth.password-reset.closed',
  password_reset_reject: 'auth.password-reset.rejected',
  season_create: 'seasons.season.created',
  season_update: 'seasons.season.updated',
  season_delete: 'seasons.season.deleted',
  ROSTER_UPDATE: 'roster.core.updated',
  ROSTER_BULK_UPDATE: 'roster.core.bulk-updated',
  fixture_create: 'fixtures.fixture.created',
  fixture_update: 'fixtures.fixture.updated',
  fixture_delete: 'fixtures.fixture.deleted',
  fixture_import: 'fixtures.fixture.imported',
  fixture_result_update: 'fixtures.result.recorded',
  availability_create: 'availability.record.created',
  availability_update: 'availability.selection.updated',
  MEMBER_AVAILABILITY_UPDATE: 'availability.vote.submitted',
  umpiring_duty_create: 'umpiring.duty.created',
  umpiring_duty_update: 'umpiring.duty.updated',
  umpiring_duty_delete: 'umpiring.duty.deleted',
  umpiring_duty_import: 'umpiring.duty.imported',
  practice_created: 'practice.session.created',
  practice_updated: 'practice.session.updated',
  practice_deleted: 'practice.session.deleted',
  practice_locked: 'practice.session.locked',
  practice_unlocked: 'practice.session.unlocked',
  practice_settings_updated: 'practice.settings.updated',
  practice_availability_updated: 'practice.response.submitted',
  practice_player_added: 'practice.player.added',
  practice_player_removed: 'practice.player.removed',
  practice_extras_updated: 'practice.extras.updated',
  FEED_POST_HIDDEN: 'feed.post.hidden',
  FEED_POST_UNHIDDEN: 'feed.post.unhidden',
  push_notification_send: 'push.notification.sent',
  notification_group_create: 'notifications.group.created',
  notification_group_update: 'notifications.group.updated',
  notification_group_delete: 'notifications.group.deleted',
  notification_group_template_update: 'notifications.group-template.updated',
  rules_question: 'rules.question.asked',
  rules_question_failed: 'rules.question.failed',
  highlights_render_dispatch: 'highlights.render.dispatched',
  highlights_artifact_delete: 'highlights.artifact.deleted',
  WINTER_CHECKIN_SUBMIT: 'winter-checkin.response.submitted',
  WINTER_CHECKIN_UPDATE: 'winter-checkin.response.updated',
  WINTER_CHECKIN_DELETE: 'winter-checkin.response.deleted',
  finance_budget_save: 'finance.budget.saved',
  finance_budget_clone: 'finance.budget.cloned',
  finance_dues_upsert: 'finance.dues.upserted',
  finance_dues_populate: 'finance.dues.populated',
  finance_dues_import: 'finance.dues.imported',
  finance_dues_payment: 'finance.dues.payment-recorded',
  finance_dues_void_payment: 'finance.dues.payment-voided',
  finance_ledger_create: 'finance.ledger.created',
  finance_ledger_update: 'finance.ledger.updated',
  finance_ledger_import: 'finance.ledger.imported',
  finance_ledger_void: 'finance.ledger.voided',
  finance_ledger_restore: 'finance.ledger.restored',
  finance_config_update: 'finance.config.updated',
  finance_chain_update: 'finance.chain.updated',
  finance_bofa_verified: 'finance.bofa.verified',
  finance_season_closed: 'finance.season.closed',
  finance_season_unlocked: 'finance.season.unlocked',
};

/** Legacy actions that describe a failure rather than a change */
export const LEGACY_FAILURE_ACTIONS = new Set(['rules_question_failed']);

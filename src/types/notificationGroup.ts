/**
 * Notification Groups — Type Definitions
 *
 * Two kinds of recipient groups on /admin/notifications:
 * 1. Role-based (`kind: 'role'`): computed live from the active season set-up
 *    (`/admin/seasons`), core roster (`/admin/roster`), and player records
 *    (`/admin/players`) on every page load and every `push-send`. Never stored
 *    as built-in groups and never hard-coded.
 * 2. Custom (`kind: 'custom'`): hand-picked fixed lists (e.g. Board, Volunteers)
 *    stored in Netlify Blobs `notification-groups/groups-all`.
 *
 * Optional default message templates for role-based groups are stored separately
 * in `notification-groups/role-templates` keyed by deterministic role-group ID.
 */

export type NotificationGroupRule =
  | { type: 'captains_all' }
  | { type: 'team_captains'; teamName: string }
  | { type: 'team_squad'; teamName: string }
  | { type: 'umpires' }
  | { type: 'admins' };

export interface NotificationGroupTemplate {
  title: string;
  body: string;
  url: string;
}

export interface CustomNotificationGroup {
  id: string;
  kind: 'custom';
  name: string;
  description?: string;
  playerIds: string[];
  defaultMessage?: NotificationGroupTemplate;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

export interface RoleNotificationGroup {
  id: string;
  kind: 'role';
  category: 'leadership' | 'team' | 'role';
  rule: NotificationGroupRule;
  name: string;
  description: string;
  playerIds: string[];
  defaultMessage?: NotificationGroupTemplate;
}

export type NotificationGroup = CustomNotificationGroup | RoleNotificationGroup;

export type RoleTemplateMap = Record<string, NotificationGroupTemplate>;

export interface QuickFillPreset {
  id: string;
  label: string;
  category: 'leadership' | 'team' | 'role';
  playerIds: string[];
}

export interface NotificationGroupTemplateInput {
  title?: unknown;
  body?: unknown;
  url?: unknown;
}

export interface NotificationGroupInput {
  name?: unknown;
  description?: unknown;
  playerIds?: unknown;
  defaultMessage?: NotificationGroupTemplateInput | null;
}

export const NOTIFICATION_URL_OPTIONS = [
  { value: '/myfixtures', label: 'My Fixtures page' },
  { value: '/mypractice', label: 'My Practice page' },
  { value: '/fixtures', label: 'Fixtures page' },
  { value: '/feed', label: 'Club Feed' },
  { value: '/profile', label: 'Profile' },
  { value: '/admin/fixtures', label: 'Admin — Fixtures & Results' },
  { value: '/admin/availability', label: 'Admin — Availability' },
] as const;

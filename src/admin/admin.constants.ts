export const STAFF_ROLES = ['admin', 'support', 'marketing', 'product'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const ADMIN_PERMISSIONS = [
  'overview',
  'users',
  'users.export',
  'users.notes',
  'organizations',
  'catalog',
  'marketing',
  'support',
  'product',
  'staff',
  'audit',
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<StaffRole, readonly AdminPermission[]> = {
  admin: ADMIN_PERMISSIONS,
  support: ['overview', 'users', 'users.notes', 'organizations', 'catalog', 'support'],
  marketing: ['overview', 'users', 'users.export', 'organizations', 'catalog', 'marketing'],
  product: ['overview', 'catalog', 'marketing', 'support', 'product'],
};

export function isStaffRole(value: unknown): value is StaffRole {
  return typeof value === 'string' && (STAFF_ROLES as readonly string[]).includes(value);
}

export function getPermissionsForRole(role: unknown): AdminPermission[] {
  if (!isStaffRole(role)) return [];
  return [...ROLE_PERMISSIONS[role]];
}

export const CRM_REFRESH_COOKIE = 'crm_refresh_token';
export const CRM_ACCESS_TTL_SEC = 15 * 60;
export const CRM_REFRESH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const CRM_JWT_ISSUER = 'awas-crm';
export const CRM_JWT_AUDIENCE = 'awas-crm-admin';

export const AUDIT_ACTIONS = [
  'auth.login',
  'user.view',
  'users.export',
  'note.create',
  'note.delete',
  'staff.update',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const USER_STATUSES = [
  'new',
  'active',
  'at_risk',
  'dormant',
  'never_active',
] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export type RunStatus =
  | 'success'
  | 'failed'
  | 'running'
  | 'stopped'
  | 'not_executed'
  | 'unknown';

export type ActivityKind =
  | 'login'
  | 'agent_run'
  | 'workflow_run'
  | 'tool_run'
  | 'install'
  | 'uninstall'
  | 'publish';

export const FUNNEL_STEP_KEYS = [
  'signed_up',
  'installed',
  'ran',
  'automated',
  'published',
] as const;

export const ADOPTION_FEATURE_KEYS = [
  'chat',
  'installed_item',
  'created_agent',
  'created_workflow',
  'ran_workflow',
  'ran_agent',
  'created_automation',
  'published_item',
  'connected_provider',
  'connected_tool',
  'api_token',
  'two_factor',
] as const;

/** Starter automation template names (current and legacy) seeded by the platform. */
export const SEED_AUTOMATION_NAMES = new Set<string>([
  'Lead Enrichment Pipeline',
  'Support Ticket Triage',
  'Daily Workplace Digest Generator',
  'Workspace Onboarding Assistant',
  'Invoice Processing & Ledger Entry',
  'Content & Web Moderation Crawler',
  'Customer Onboarding Sequence',
  'Multi-Agent Research Crew',
]);

export const DAY_MS = 24 * 60 * 60 * 1000;

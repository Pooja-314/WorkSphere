/**
 * Shared domain types for WorkSphere.
 * Expanded incrementally across Milestones 1-5.
 */

export const ORGANIZATION_ROLES = ['OWNER', 'PROJECT_MANAGER', 'TEAM_MEMBER', 'AUDITOR'] as const;

export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

/**
 * Roles that may send organization data to an outside address. The API checks them when a webhook
 * is set up and the worker checks them again on every delivery.
 */
export const WEBHOOK_MANAGER_ROLES = [
  'OWNER',
  'PROJECT_MANAGER',
] as const satisfies readonly OrganizationRole[];

export type SystemRole = 'PLATFORM_ADMIN' | OrganizationRole;

export interface ApiErrorPayload {
  error: {
    code: string;
    message: string;
    details?: unknown[];
    requestId: string;
  };
}

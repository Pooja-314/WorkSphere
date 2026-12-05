/**
 * Shared domain types for WorkSphere.
 * Expanded incrementally across Milestones 1-5.
 */

export const ORGANIZATION_ROLES = ['OWNER', 'PROJECT_MANAGER', 'TEAM_MEMBER', 'AUDITOR'] as const;

export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

export type SystemRole = 'PLATFORM_ADMIN' | OrganizationRole;

export interface ApiErrorPayload {
  error: {
    code: string;
    message: string;
    details?: unknown[];
    requestId: string;
  };
}

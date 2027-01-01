import type { OrganizationRole } from '@worksphere/shared-types';

/**
 * UI-level permission helpers mirroring the server-side RBAC matrix in
 * `apps/api/src/lib/rbac.ts`.
 *
 * SECURITY NOTE: These helpers control navigation and button visibility for UX
 * clarity only. All authorization decisions are enforced server-side by Express
 * RBAC middleware and PostgreSQL FORCE ROW LEVEL SECURITY.
 */
export function canWriteProjects(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'PROJECT_MANAGER';
}

export function canManageTeams(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'PROJECT_MANAGER';
}

export function canWriteTasks(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'PROJECT_MANAGER' || role === 'TEAM_MEMBER';
}

export function canReadWorkflows(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'PROJECT_MANAGER' || role === 'AUDITOR';
}

export function canWriteWorkflows(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'PROJECT_MANAGER';
}

export function canReadWebhooks(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'PROJECT_MANAGER' || role === 'AUDITOR';
}

export function canWriteWebhooks(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'PROJECT_MANAGER';
}

export function canReadAuditLogs(role: OrganizationRole | null): boolean {
  return role === 'OWNER' || role === 'AUDITOR';
}

export function canAccessPlatformAdmin(isPlatformAdmin: boolean | undefined): boolean {
  return isPlatformAdmin === true;
}

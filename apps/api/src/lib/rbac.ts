import type { OrganizationRole } from '@worksphere/shared-types';
import { ForbiddenError } from './errors.js';

export type OrgPermission =
  | 'org:read'
  | 'org:update'
  | 'membership:read'
  | 'membership:update_role'
  | 'membership:remove_other'
  | 'membership:leave_self'
  | 'invitation:manage'
  | 'team:read'
  | 'team:write'
  | 'project:read'
  | 'project:write'
  | 'task:read'
  | 'task:write'
  | 'workflow:read'
  | 'workflow:write'
  | 'webhook:read'
  | 'webhook:write'
  | 'audit:read';

export type PlatformPermission = 'platform_audit:read' | 'platform:admin';

/**
 * Centralized deny-by-default organization RBAC matrix.
 * All organization-level permissions are derived exclusively from the verified
 * `public.memberships.role` database record — never from client payloads or JWT claims.
 */
const ORG_ROLE_PERMISSIONS: Readonly<Record<OrganizationRole, ReadonlySet<OrgPermission>>> = {
  OWNER: new Set<OrgPermission>([
    'org:read',
    'org:update',
    'membership:read',
    'membership:update_role',
    'membership:remove_other',
    'membership:leave_self',
    'invitation:manage',
    'team:read',
    'team:write',
    'project:read',
    'project:write',
    'task:read',
    'task:write',
    'workflow:read',
    'workflow:write',
    'webhook:read',
    'webhook:write',
    'audit:read',
  ]),
  PROJECT_MANAGER: new Set<OrgPermission>([
    'org:read',
    'membership:read',
    'membership:leave_self',
    'team:read',
    'team:write',
    'project:read',
    'project:write',
    'task:read',
    'task:write',
    'workflow:read',
    'workflow:write',
    'webhook:read',
    'webhook:write',
  ]),
  TEAM_MEMBER: new Set<OrgPermission>([
    'org:read',
    'membership:read',
    'membership:leave_self',
    'team:read',
    'project:read',
    'task:read',
    'task:write',
  ]),
  AUDITOR: new Set<OrgPermission>([
    'org:read',
    'membership:read',
    'membership:leave_self',
    'team:read',
    'project:read',
    'task:read',
    'workflow:read',
    'webhook:read',
    'audit:read',
  ]),
};

export function hasOrgPermission(role: OrganizationRole, permission: OrgPermission): boolean {
  const perms = ORG_ROLE_PERMISSIONS[role];
  return perms ? perms.has(permission) : false;
}

export function assertOrgPermission(role: OrganizationRole, permission: OrgPermission): void {
  if (!hasOrgPermission(role, permission)) {
    throw new ForbiddenError(
      'You do not have permission to perform this action',
      'INSUFFICIENT_PERMISSIONS',
    );
  }
}

export function hasPlatformPermission(
  isPlatformAdmin: boolean,
  _permission: PlatformPermission,
): boolean {
  return isPlatformAdmin === true;
}

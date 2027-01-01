import { ORGANIZATION_ROLES, WEBHOOK_MANAGER_ROLES } from '@worksphere/shared-types';
import {
  assertOrgPermission,
  hasOrgPermission,
  hasPlatformPermission,
} from '../../src/lib/rbac.js';
import {
  updateMemberRoleBodySchema,
  updateOrganizationBodySchema,
} from '../../src/modules/organizations/org.schemas.js';

describe('Phase 2C — Centralized RBAC Matrix & Org Schemas', () => {
  it('enforces exact deny-by-default permissions across all 5 roles', () => {
    // Platform admin is separate from organization roles
    expect(hasPlatformPermission(true, 'platform_audit:read')).toBe(true);
    expect(hasPlatformPermission(false, 'platform_audit:read')).toBe(false);

    // OWNER has full org governance
    expect(hasOrgPermission('OWNER', 'org:read')).toBe(true);
    expect(hasOrgPermission('OWNER', 'org:update')).toBe(true);
    expect(hasOrgPermission('OWNER', 'membership:update_role')).toBe(true);
    expect(hasOrgPermission('OWNER', 'membership:remove_other')).toBe(true);
    expect(hasOrgPermission('OWNER', 'audit:read')).toBe(true);

    // PROJECT_MANAGER cannot update org or manage memberships/audit
    expect(hasOrgPermission('PROJECT_MANAGER', 'org:read')).toBe(true);
    expect(hasOrgPermission('PROJECT_MANAGER', 'project:write')).toBe(true);
    expect(hasOrgPermission('PROJECT_MANAGER', 'org:update')).toBe(false);
    expect(hasOrgPermission('PROJECT_MANAGER', 'membership:update_role')).toBe(false);
    expect(hasOrgPermission('PROJECT_MANAGER', 'membership:remove_other')).toBe(false);
    expect(hasOrgPermission('PROJECT_MANAGER', 'audit:read')).toBe(false);

    // TEAM_MEMBER cannot manage org, memberships, or projects
    expect(hasOrgPermission('TEAM_MEMBER', 'org:read')).toBe(true);
    expect(hasOrgPermission('TEAM_MEMBER', 'task:write')).toBe(true);
    expect(hasOrgPermission('TEAM_MEMBER', 'project:write')).toBe(false);
    expect(hasOrgPermission('TEAM_MEMBER', 'org:update')).toBe(false);
    expect(hasOrgPermission('TEAM_MEMBER', 'membership:update_role')).toBe(false);
    expect(hasOrgPermission('TEAM_MEMBER', 'audit:read')).toBe(false);

    // AUDITOR is strictly read-only (+ self-leave)
    expect(hasOrgPermission('AUDITOR', 'org:read')).toBe(true);
    expect(hasOrgPermission('AUDITOR', 'membership:read')).toBe(true);
    expect(hasOrgPermission('AUDITOR', 'audit:read')).toBe(true);
    expect(hasOrgPermission('AUDITOR', 'org:update')).toBe(false);
    expect(hasOrgPermission('AUDITOR', 'project:write')).toBe(false);
    expect(hasOrgPermission('AUDITOR', 'task:write')).toBe(false);
    expect(hasOrgPermission('AUDITOR', 'membership:update_role')).toBe(false);
    expect(hasOrgPermission('AUDITOR', 'membership:remove_other')).toBe(false);

    expect(() => assertOrgPermission('AUDITOR', 'org:update')).toThrow(/do not have permission/);
  });

  it('rejects privilege-escalation and immutable fields in org/member update schemas', () => {
    expect(
      updateOrganizationBodySchema.safeParse({ name: 'New Name', planTier: 'ENTERPRISE' }).success,
    ).toBe(false);
    expect(updateMemberRoleBodySchema.safeParse({ role: 'PLATFORM_ADMIN' }).success).toBe(false);
    expect(
      updateMemberRoleBodySchema.safeParse({ role: 'OWNER', isPlatformAdmin: true }).success,
    ).toBe(false);
    expect(updateMemberRoleBodySchema.safeParse({ role: 'PROJECT_MANAGER' }).success).toBe(true);
  });

  it('keeps the roles the worker checks on delivery in step with the API permissions', () => {
    const allowed = (permission: 'webhook:write' | 'workflow:write') =>
      ORGANIZATION_ROLES.filter((role) => hasOrgPermission(role, permission));
    expect(allowed('webhook:write')).toEqual(WEBHOOK_MANAGER_ROLES);
    expect(allowed('workflow:write')).toEqual(WEBHOOK_MANAGER_ROLES);
  });
});

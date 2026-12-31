import type { PoolClient } from 'pg';
import crypto from 'node:crypto';
import type { OrganizationRole } from '@worksphere/shared-types';
import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../lib/errors.js';
import { assertOrgPermission, hasOrgPermission } from '../../lib/rbac.js';
import {
  OrganizationRepository,
  toMembershipDto,
  toOrganizationDto,
  toOrganizationWithRoleDto,
} from './org.repository.js';
import type {
  CreateOrganizationBody,
  MembershipDto,
  OrganizationDto,
  OrganizationWithRoleDto,
  UpdateOrganizationBody,
} from './org.schemas.js';

export interface OrgRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

export class OrganizationService {
  private readonly repo: OrganizationRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: OrganizationRepository,
  ) {
    this.repo = repo ?? new OrganizationRepository();
  }

  public async createOrganization(
    userId: string,
    input: CreateOrganizationBody,
    meta: OrgRequestMeta,
  ): Promise<OrganizationWithRoleDto> {
    const orgId = crypto.randomUUID();

    try {
      return await this.dbPools.appDb.withTenantTx(
        { organizationId: orgId, userId },
        async (client) => {
          const active = await this.repo.isUserActive(client, userId);
          if (!active) {
            throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
          }

          const org = await this.repo.createOrganization(client, {
            id: orgId,
            name: input.name,
            slug: input.slug,
          });

          const membership = await this.repo.createBootstrapOwnerMembership(client, {
            organizationId: org.id,
            userId,
          });

          await this.repo.writeTenantAuditLog(client, {
            organizationId: org.id,
            actorId: userId,
            action: 'ORGANIZATION_CREATED',
            resourceType: 'organization',
            resourceId: org.id,
            metadata: { slug: org.slug, name: org.name },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });

          return {
            ...toOrganizationDto(org),
            role: 'OWNER',
            joinedAt: membership.created_at.toISOString(),
          };
        },
      );
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        throw new ConflictError(
          'An organization with this slug already exists',
          'ORGANIZATION_SLUG_EXISTS',
        );
      }
      throw err;
    }
  }

  public async listUserOrganizations(userId: string): Promise<OrganizationWithRoleDto[]> {
    return this.dbPools.appDb.withUserTx(userId, async (client) => {
      const active = await this.repo.isUserActive(client, userId);
      if (!active) {
        throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
      }
      const rows = await this.repo.listOrganizationsForUser(client, userId);
      return rows.map(toOrganizationWithRoleDto);
    });
  }

  public async switchOrganization(
    userId: string,
    organizationId: string,
  ): Promise<OrganizationWithRoleDto> {
    return this.dbPools.appDb.withUserTx(userId, async (client) => {
      const active = await this.repo.isUserActive(client, userId);
      if (!active) {
        throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
      }
      const row = await this.repo.findOrganizationForUser(client, organizationId, userId);
      if (!row) {
        throw new ForbiddenError(
          'You do not have access to this organization',
          'ORGANIZATION_ACCESS_DENIED',
        );
      }
      return toOrganizationWithRoleDto(row);
    });
  }

  public async getOrganization(tenant: TenantContext): Promise<OrganizationWithRoleDto> {
    assertOrgPermission(tenant.role, 'org:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findOrganizationForUser(
          client,
          tenant.organizationId,
          tenant.userId,
        );
        if (!row) {
          throw new NotFoundError('Organization not found', 'ORGANIZATION_NOT_FOUND');
        }
        return toOrganizationWithRoleDto(row);
      },
    );
  }

  public async updateOrganization(
    tenant: TenantContext,
    input: UpdateOrganizationBody,
    meta: OrgRequestMeta,
  ): Promise<OrganizationDto> {
    assertOrgPermission(tenant.role, 'org:update');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const updated = await this.repo.updateOrganizationName(
          client,
          tenant.organizationId,
          input.name,
        );
        if (!updated) {
          throw new NotFoundError('Organization not found', 'ORGANIZATION_NOT_FOUND');
        }

        await this.repo.writeTenantAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'ORGANIZATION_UPDATED',
          resourceType: 'organization',
          resourceId: tenant.organizationId,
          metadata: { name: updated.name },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toOrganizationDto(updated);
      },
    );
  }

  public async listMembers(tenant: TenantContext): Promise<MembershipDto[]> {
    assertOrgPermission(tenant.role, 'membership:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const rows = await this.repo.listMembers(client, tenant.organizationId);
        return rows.map(toMembershipDto);
      },
    );
  }

  public async getMember(tenant: TenantContext, targetUserId: string): Promise<MembershipDto> {
    assertOrgPermission(tenant.role, 'membership:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findMember(client, tenant.organizationId, targetUserId);
        if (!row) {
          throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
        }
        return toMembershipDto(row);
      },
    );
  }

  public async updateMemberRole(
    tenant: TenantContext,
    targetUserId: string,
    newRole: OrganizationRole,
    meta: OrgRequestMeta,
  ): Promise<MembershipDto> {
    assertOrgPermission(tenant.role, 'membership:update_role');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        // Lock all OWNER rows in deterministic `id ASC` order first to serialize concurrent
        // owner demotions/removals and eliminate deadlock windows.
        const lockedOwners = await this.repo.lockOwnerMemberships(client, tenant.organizationId);

        const target = await this.repo.findMember(client, tenant.organizationId, targetUserId);
        if (!target) {
          throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
        }

        if (target.role === 'OWNER' && newRole !== 'OWNER') {
          const remainingOwners = lockedOwners.filter((o) => o.user_id !== targetUserId);
          if (remainingOwners.length === 0) {
            throw new ConflictError(
              'Cannot demote the last active organization owner',
              'LAST_OWNER_PROTECTED',
            );
          }
        }

        const updated = await this.repo.updateMemberRole(
          client,
          tenant.organizationId,
          targetUserId,
          newRole,
        );
        if (!updated) {
          throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
        }

        const disabledWebhooks = hasOrgPermission(newRole, 'webhook:write')
          ? {}
          : await this.repo.disableWebhooksAuthorizedBy(
              client,
              tenant.organizationId,
              targetUserId,
            );

        await this.repo.writeTenantAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'MEMBERSHIP_ROLE_UPDATED',
          resourceType: 'membership',
          resourceId: target.id,
          metadata: {
            targetUserId,
            previousRole: target.role,
            newRole,
            ...disabledWebhooks,
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        const refreshed = await this.repo.findMember(client, tenant.organizationId, targetUserId);
        if (!refreshed) {
          throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
        }
        return toMembershipDto(refreshed);
      },
    );
  }

  public async removeMember(
    tenant: TenantContext,
    targetUserId: string,
    meta: OrgRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'membership:remove_other');

    await this.endMembership(tenant, async (client) => {
      const lockedOwners = await this.repo.lockOwnerMemberships(client, tenant.organizationId);

      const target = await this.repo.findMember(client, tenant.organizationId, targetUserId);
      if (!target) {
        throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
      }

      if (target.role === 'OWNER') {
        const remainingOwners = lockedOwners.filter((o) => o.user_id !== targetUserId);
        if (remainingOwners.length === 0) {
          throw new ConflictError(
            'Cannot remove the last active organization owner',
            'LAST_OWNER_PROTECTED',
          );
        }
      }

      const unassignedTasks = await this.repo.unassignMemberTasks(client, {
        organizationId: tenant.organizationId,
        targetUserId,
        actorId: tenant.userId,
        requestId: meta.requestId,
      });
      const revokedInvitations = await this.repo.deletePendingInvitationsFor(
        client,
        tenant.organizationId,
        targetUserId,
      );
      const disabledWebhooks = await this.repo.disableWebhooksAuthorizedBy(
        client,
        tenant.organizationId,
        targetUserId,
      );
      const deleted = await this.repo.deleteMembership(client, tenant.organizationId, targetUserId);
      if (!deleted) {
        throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
      }

      await this.repo.writeTenantAuditLog(client, {
        organizationId: tenant.organizationId,
        actorId: tenant.userId,
        action: 'MEMBERSHIP_REMOVED',
        resourceType: 'membership',
        resourceId: target.id,
        metadata: {
          targetUserId,
          removedRole: target.role,
          unassignedTasks,
          revokedInvitations,
          ...disabledWebhooks,
        },
        correlationId: meta.requestId,
        ipAddress: meta.ipAddress,
      });
    });
  }

  public async leaveOrganization(tenant: TenantContext, meta: OrgRequestMeta): Promise<void> {
    assertOrgPermission(tenant.role, 'membership:leave_self');

    await this.endMembership(tenant, async (client) => {
      if (tenant.role === 'OWNER') {
        const lockedOwners = await this.repo.lockOwnerMemberships(client, tenant.organizationId);
        const remainingOwners = lockedOwners.filter((o) => o.user_id !== tenant.userId);
        if (remainingOwners.length === 0) {
          throw new ConflictError(
            'Cannot leave organization as the last active owner',
            'LAST_OWNER_PROTECTED',
          );
        }
      }

      const target = await this.repo.findMember(client, tenant.organizationId, tenant.userId);
      if (!target) {
        throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
      }

      const unassignedTasks = await this.repo.unassignMemberTasks(client, {
        organizationId: tenant.organizationId,
        targetUserId: tenant.userId,
        actorId: tenant.userId,
        requestId: meta.requestId,
      });
      const disabledWebhooks = await this.repo.disableWebhooksAuthorizedBy(
        client,
        tenant.organizationId,
        tenant.userId,
      );
      const deleted = await this.repo.deleteMembership(
        client,
        tenant.organizationId,
        tenant.userId,
      );
      if (!deleted) {
        throw new NotFoundError('Membership not found', 'MEMBERSHIP_NOT_FOUND');
      }

      await this.repo.writeTenantAuditLog(client, {
        organizationId: tenant.organizationId,
        actorId: tenant.userId,
        action: 'MEMBERSHIP_LEFT',
        resourceType: 'membership',
        resourceId: target.id,
        metadata: {
          role: target.role,
          unassignedTasks,
          ...disabledWebhooks,
        },
        correlationId: meta.requestId,
        ipAddress: meta.ipAddress,
      });
    });
  }

  /**
   * A task assigned to this person after their tasks were released makes the
   * delete fail on the foreign key. Starting again picks that task up too.
   */
  private async endMembership(
    tenant: TenantContext,
    work: (client: PoolClient) => Promise<void>,
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.dbPools.appDb.withTenantTx(
          { organizationId: tenant.organizationId, userId: tenant.userId },
          work,
        );
      } catch (error) {
        if ((error as { code?: string }).code !== '23503' || attempt === 5) {
          throw error;
        }
      }
    }
  }
}

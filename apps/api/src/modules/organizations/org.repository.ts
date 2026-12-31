import type { PoolClient } from 'pg';
import type { OrganizationRole } from '@worksphere/shared-types';
import type { MembershipDto, OrganizationDto, OrganizationWithRoleDto } from './org.schemas.js';

export interface OrganizationRow {
  id: string;
  name: string;
  slug: string;
  plan_tier: string;
  created_at: Date;
  updated_at: Date;
}

export interface OrganizationWithRoleRow extends OrganizationRow {
  role: OrganizationRole;
  joined_at: Date;
}

export interface MembershipRow {
  id: string;
  organization_id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: OrganizationRole;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface OwnerLockRow {
  id: string;
  user_id: string;
}

export function toOrganizationDto(row: OrganizationRow): OrganizationDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    planTier: row.plan_tier,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toOrganizationWithRoleDto(row: OrganizationWithRoleRow): OrganizationWithRoleDto {
  return {
    ...toOrganizationDto(row),
    role: row.role,
    joinedAt: row.joined_at.toISOString(),
  };
}

export function toMembershipDto(row: MembershipRow): MembershipDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    isActive: row.is_active,
    joinedAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class OrganizationRepository {
  public async isUserActive(client: PoolClient, userId: string): Promise<boolean> {
    const res = await client.query<{ is_active: boolean }>(
      'SELECT is_active FROM public.users WHERE id = $1',
      [userId],
    );
    return res.rows[0]?.is_active === true;
  }

  public async createOrganization(
    client: PoolClient,
    params: { id: string; name: string; slug: string },
  ): Promise<OrganizationRow> {
    const res = await client.query<OrganizationRow>(
      `INSERT INTO public.organizations (id, name, slug, plan_tier, updated_at)
       VALUES ($1, $2, $3, 'FREE', now())
       RETURNING id, name, slug, plan_tier, created_at, updated_at`,
      [params.id, params.name, params.slug],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create organization');
    }
    return row;
  }

  public async createBootstrapOwnerMembership(
    client: PoolClient,
    params: { organizationId: string; userId: string },
  ): Promise<{ id: string; created_at: Date }> {
    const res = await client.query<{ id: string; created_at: Date }>(
      `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
       VALUES ($1, $2, 'OWNER', now())
       RETURNING id, created_at`,
      [params.organizationId, params.userId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create initial owner membership');
    }
    return row;
  }

  public async listOrganizationsForUser(
    client: PoolClient,
    userId: string,
  ): Promise<OrganizationWithRoleRow[]> {
    const res = await client.query<OrganizationWithRoleRow>(
      `SELECT o.id, o.name, o.slug, o.plan_tier, o.created_at, o.updated_at,
              m.role, m.created_at AS joined_at
       FROM public.organizations o
       JOIN public.memberships m ON m.organization_id = o.id
       WHERE m.user_id = $1
       ORDER BY o.created_at ASC`,
      [userId],
    );
    return res.rows;
  }

  public async findOrganizationForUser(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<OrganizationWithRoleRow | null> {
    const res = await client.query<OrganizationWithRoleRow>(
      `SELECT o.id, o.name, o.slug, o.plan_tier, o.created_at, o.updated_at,
              m.role, m.created_at AS joined_at
       FROM public.organizations o
       JOIN public.memberships m ON m.organization_id = o.id
       WHERE o.id = $1 AND m.user_id = $2`,
      [organizationId, userId],
    );
    return res.rows[0] ?? null;
  }

  public async findOrganizationById(
    client: PoolClient,
    organizationId: string,
  ): Promise<OrganizationRow | null> {
    const res = await client.query<OrganizationRow>(
      `SELECT id, name, slug, plan_tier, created_at, updated_at
       FROM public.organizations
       WHERE id = $1`,
      [organizationId],
    );
    return res.rows[0] ?? null;
  }

  public async updateOrganizationName(
    client: PoolClient,
    organizationId: string,
    name: string,
  ): Promise<OrganizationRow | null> {
    const res = await client.query<OrganizationRow>(
      `UPDATE public.organizations
       SET name = $1, updated_at = now()
       WHERE id = $2
       RETURNING id, name, slug, plan_tier, created_at, updated_at`,
      [name, organizationId],
    );
    return res.rows[0] ?? null;
  }

  public async listMembers(client: PoolClient, organizationId: string): Promise<MembershipRow[]> {
    const res = await client.query<MembershipRow>(
      `SELECT m.id, m.organization_id, m.user_id, m.role, m.created_at, m.updated_at,
              u.email, u.full_name, u.is_active
       FROM public.memberships m
       JOIN public.users u ON u.id = m.user_id
       WHERE m.organization_id = $1
       ORDER BY m.created_at ASC`,
      [organizationId],
    );
    return res.rows;
  }

  public async findMember(
    client: PoolClient,
    organizationId: string,
    targetUserId: string,
  ): Promise<MembershipRow | null> {
    const res = await client.query<MembershipRow>(
      `SELECT m.id, m.organization_id, m.user_id, m.role, m.created_at, m.updated_at,
              u.email, u.full_name, u.is_active
       FROM public.memberships m
       JOIN public.users u ON u.id = m.user_id
       WHERE m.organization_id = $1 AND m.user_id = $2`,
      [organizationId, targetUserId],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Acquires row-level FOR UPDATE locks on all ACTIVE OWNER memberships in deterministic `m.id ASC` order.
   * Excludes deactivated users (`u.is_active = false`) so inactive owners cannot satisfy the last-owner invariant.
   * Uses `FOR UPDATE OF m` to lock only membership rows without unnecessarily locking user rows.
   */
  public async lockOwnerMemberships(
    client: PoolClient,
    organizationId: string,
  ): Promise<OwnerLockRow[]> {
    const res = await client.query<OwnerLockRow>(
      `SELECT m.id, m.user_id
       FROM public.memberships m
       JOIN public.users u ON u.id = m.user_id
       WHERE m.organization_id = $1
         AND m.role = 'OWNER'
         AND u.is_active = true
       ORDER BY m.id ASC
       FOR UPDATE OF m`,
      [organizationId],
    );
    return res.rows;
  }

  public async updateMemberRole(
    client: PoolClient,
    organizationId: string,
    targetUserId: string,
    newRole: OrganizationRole,
  ): Promise<boolean> {
    const res = await client.query(
      `UPDATE public.memberships
       SET role = $1, updated_at = now()
       WHERE organization_id = $2 AND user_id = $3`,
      [newRole, organizationId, targetUserId],
    );
    return (res.rowCount ?? 0) === 1;
  }

  /**
   * Unassigns every task held by a departing member, bumping `version` and
   * recording the change in the task timeline like any other reassignment.
   */
  public async unassignMemberTasks(
    client: PoolClient,
    params: { organizationId: string; targetUserId: string; actorId: string; requestId: string },
  ): Promise<number> {
    const res = await client.query(
      `WITH unassigned AS (
         UPDATE public.tasks
         SET assignee_id = NULL, version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND assignee_id = $2
         RETURNING id, version
       )
       INSERT INTO public.task_activities
         (organization_id, task_id, actor_id, action, old_values, new_values, task_version, request_id)
       SELECT $1, id, $3, 'TASK_ASSIGNED',
              jsonb_build_object('assigneeId', $2::uuid), '{"assigneeId": null}'::jsonb, version, $4
       FROM unassigned`,
      [params.organizationId, params.targetUserId, params.actorId, params.requestId],
    );
    return res.rowCount ?? 0;
  }

  /** An unused invitation would otherwise let a removed person straight back in. */
  public async deletePendingInvitationsFor(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<number> {
    const res = await client.query(
      `DELETE FROM public.invitations i
       USING public.users u
       WHERE i.organization_id = $1
         AND u.id = $2
         AND pg_catalog.lower(i.email) = pg_catalog.lower(u.email)
         AND i.accepted_at IS NULL`,
      [organizationId, userId],
    );
    return res.rowCount ?? 0;
  }

  /**
   * Turns off every address this person chose for the organization's data. The worker refuses them
   * too, but switched off is what the remaining managers see and can act on.
   */
  public async disableWebhooksAuthorizedBy(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<{ disabledWebhookIds: string[]; disabledWorkflowRuleIds: string[] }> {
    const endpoints = await client.query<{ id: string }>(
      `UPDATE public.webhook_endpoints
       SET is_active = false, updated_at = now()
       WHERE organization_id = $1 AND authorized_by_id = $2 AND is_active = true
       RETURNING id`,
      [organizationId, userId],
    );
    const rules = await client.query<{ id: string }>(
      `UPDATE public.workflow_rules
       SET is_active = false, updated_at = now()
       WHERE organization_id = $1 AND authorized_by_id = $2 AND is_active = true
         AND action_type = 'DISPATCH_WEBHOOK'
       RETURNING id`,
      [organizationId, userId],
    );
    return {
      disabledWebhookIds: endpoints.rows.map((row) => row.id),
      disabledWorkflowRuleIds: rules.rows.map((row) => row.id),
    };
  }

  public async deleteMembership(
    client: PoolClient,
    organizationId: string,
    targetUserId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM public.memberships
       WHERE organization_id = $1 AND user_id = $2`,
      [organizationId, targetUserId],
    );
    return (res.rowCount ?? 0) === 1;
  }

  public async writeTenantAuditLog(
    client: PoolClient,
    params: {
      organizationId: string;
      actorId: string;
      action: string;
      resourceType: string;
      resourceId: string;
      metadata: Record<string, unknown>;
      correlationId: string;
      ipAddress: string | null;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.audit_logs
         (organization_id, actor_id, action, resource_type, resource_id, metadata, correlation_id, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        params.organizationId,
        params.actorId,
        params.action,
        params.resourceType,
        params.resourceId,
        JSON.stringify(params.metadata),
        params.correlationId,
        params.ipAddress,
      ],
    );
  }
}

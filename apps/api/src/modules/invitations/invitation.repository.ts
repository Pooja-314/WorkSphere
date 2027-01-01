import type { PoolClient } from 'pg';
import type { OrganizationRole } from '@worksphere/shared-types';
import type { AcceptedMembershipDto, SafeInvitationDto } from './invitation.schemas.js';

export interface InvitationRow {
  id: string;
  organization_id: string;
  email: string;
  role: OrganizationRole;
  invited_by_id: string;
  expires_at: Date;
  accepted_at: Date | null;
  created_at: Date;
}

export interface MembershipCreatedRow {
  id: string;
  organization_id: string;
  user_id: string;
  role: OrganizationRole;
  created_at: Date;
}

export function toSafeInvitationDto(row: InvitationRow): SafeInvitationDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    email: row.email,
    role: row.role,
    invitedById: row.invited_by_id,
    expiresAt: row.expires_at.toISOString(),
    acceptedAt: row.accepted_at ? row.accepted_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

export function toAcceptedMembershipDto(row: MembershipCreatedRow): AcceptedMembershipDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    role: row.role,
    createdAt: row.created_at.toISOString(),
  };
}

const INVITATION_SAFE_COLUMNS =
  'id, organization_id, email, role, invited_by_id, expires_at, accepted_at, created_at';

export class InvitationRepository {
  public async isEmailAlreadyMember(
    client: PoolClient,
    organizationId: string,
    emailLower: string,
  ): Promise<boolean> {
    const res = await client.query(
      `SELECT 1
       FROM public.memberships m
       JOIN public.users u ON u.id = m.user_id
       WHERE m.organization_id = $1 AND pg_catalog.lower(u.email) = $2
       LIMIT 1`,
      [organizationId, emailLower],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async isUserActive(client: PoolClient, userId: string): Promise<boolean> {
    const res = await client.query<{ is_active: boolean }>(
      'SELECT is_active FROM public.users WHERE id = $1',
      [userId],
    );
    return res.rows[0]?.is_active === true;
  }

  public async createInvitation(
    client: PoolClient,
    params: {
      organizationId: string;
      email: string;
      role: OrganizationRole;
      tokenHash: string;
      invitedById: string;
      expiresAt: Date;
    },
  ): Promise<InvitationRow> {
    const res = await client.query<InvitationRow>(
      `INSERT INTO public.invitations
         (organization_id, email, role, token_hash, invited_by_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${INVITATION_SAFE_COLUMNS}`,
      [
        params.organizationId,
        params.email,
        params.role,
        params.tokenHash,
        params.invitedById,
        params.expiresAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create invitation');
    }
    return row;
  }

  public async listOrgInvitations(
    client: PoolClient,
    organizationId: string,
  ): Promise<InvitationRow[]> {
    const res = await client.query<InvitationRow>(
      `SELECT ${INVITATION_SAFE_COLUMNS}
       FROM public.invitations
       WHERE organization_id = $1
       ORDER BY created_at DESC`,
      [organizationId],
    );
    return res.rows;
  }

  public async findInvitationById(
    client: PoolClient,
    invitationId: string,
  ): Promise<InvitationRow | null> {
    const res = await client.query<InvitationRow>(
      `SELECT ${INVITATION_SAFE_COLUMNS}
       FROM public.invitations
       WHERE id = $1`,
      [invitationId],
    );
    return res.rows[0] ?? null;
  }

  public async lockInvitationById(
    client: PoolClient,
    invitationId: string,
  ): Promise<InvitationRow | null> {
    const res = await client.query<InvitationRow>(
      `SELECT ${INVITATION_SAFE_COLUMNS}
       FROM public.invitations
       WHERE id = $1
       FOR UPDATE`,
      [invitationId],
    );
    return res.rows[0] ?? null;
  }

  public async deletePendingInvitation(
    client: PoolClient,
    organizationId: string,
    invitationId: string,
  ): Promise<InvitationRow | null> {
    const res = await client.query<InvitationRow>(
      `DELETE FROM public.invitations
       WHERE id = $1 AND organization_id = $2 AND accepted_at IS NULL
       RETURNING ${INVITATION_SAFE_COLUMNS}`,
      [invitationId, organizationId],
    );
    return res.rows[0] ?? null;
  }

  public async insertAcceptedMembership(
    client: PoolClient,
    params: { organizationId: string; userId: string; role: OrganizationRole },
  ): Promise<MembershipCreatedRow> {
    const res = await client.query<MembershipCreatedRow>(
      `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
       VALUES ($1, $2, $3, now())
       RETURNING id, organization_id, user_id, role, created_at`,
      [params.organizationId, params.userId, params.role],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create membership from invitation');
    }
    return row;
  }

  public async markInvitationAccepted(client: PoolClient, invitationId: string): Promise<number> {
    const res = await client.query(
      `UPDATE public.invitations
       SET accepted_at = now()
       WHERE id = $1 AND accepted_at IS NULL`,
      [invitationId],
    );
    return res.rowCount ?? 0;
  }

  /** Queued in the same transaction, so subscribers hear about it only if it really happened. */
  public async insertMemberEvent(
    client: PoolClient,
    params: {
      organizationId: string;
      eventType: 'member.invited' | 'member.joined';
      invitationId: string;
      payload: Record<string, unknown>;
      correlationId: string;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.outbox_events (
         organization_id, event_type, aggregate_type, aggregate_id,
         payload, correlation_id, idempotency_key, status, attempts
       )
       VALUES ($1, $2, 'invitation', $3, $4::jsonb, $5, $6, 'PENDING', 0)`,
      [
        params.organizationId,
        params.eventType,
        params.invitationId,
        JSON.stringify({ organizationId: params.organizationId, ...params.payload }),
        params.correlationId,
        `${params.eventType}:${params.invitationId}`,
      ],
    );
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

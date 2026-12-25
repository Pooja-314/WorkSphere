import crypto from 'node:crypto';
import type { DbPools } from '../../db/dbPools.js';
import type { Mailer } from '../../lib/mailer.js';
import type { TenantContext } from '../../types/express.js';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import {
  InvitationRepository,
  toAcceptedMembershipDto,
  toSafeInvitationDto,
} from './invitation.repository.js';
import type {
  AcceptedMembershipDto,
  CreateInvitationBody,
  SafeInvitationDto,
  ValidatedInvitationDto,
} from './invitation.schemas.js';

export interface InvitationRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

export function generateInvitationToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashInvitationToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export class InvitationService {
  private readonly repo: InvitationRepository;

  constructor(
    private readonly dbPools: DbPools,
    private readonly mailer: Mailer,
    private readonly appUrl: string,
    repo?: InvitationRepository,
  ) {
    this.repo = repo ?? new InvitationRepository();
  }

  /** False when this server only keeps mail in memory. */
  public get sendsEmail(): boolean {
    return this.mailer.delivers;
  }

  public async createInvitation(
    tenant: TenantContext,
    input: CreateInvitationBody,
    meta: InvitationRequestMeta,
  ): Promise<SafeInvitationDto> {
    assertOrgPermission(tenant.role, 'invitation:manage');

    const rawToken = generateInvitationToken();
    const tokenHash = hashInvitationToken(rawToken);
    const expiresAt = new Date(Date.now() + input.expiresInHours * 60 * 60 * 1000);

    const invitation = await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const alreadyMember = await this.repo.isEmailAlreadyMember(
          client,
          tenant.organizationId,
          input.email,
        );
        if (alreadyMember) {
          throw new ConflictError(
            'User with this email is already a member of the organization',
            'ALREADY_A_MEMBER',
          );
        }

        const created = await this.repo.createInvitation(client, {
          organizationId: tenant.organizationId,
          email: input.email,
          role: input.role,
          tokenHash,
          invitedById: tenant.userId,
          expiresAt,
        });

        // Audit metadata intentionally omits both rawToken and tokenHash
        await this.repo.writeTenantAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'INVITATION_CREATED',
          resourceType: 'invitation',
          resourceId: created.id,
          metadata: {
            email: created.email,
            role: created.role,
            expiresAt: created.expires_at.toISOString(),
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        await this.repo.insertMemberEvent(client, {
          organizationId: tenant.organizationId,
          eventType: 'member.invited',
          invitationId: created.id,
          payload: { email: created.email, role: created.role, invitedById: tenant.userId },
          correlationId: meta.requestId,
        });

        const dto = toSafeInvitationDto(created);
        const acceptUrl = `${this.appUrl.replace(/\/$/, '')}/invitations/accept?token=${encodeURIComponent(rawToken)}`;

        // Deliver invite email before committing so an SMTP failure rolls back both the
        // invitation row and its audit event (preventing orphaned undelivered invitations).
        await this.mailer.send({
          to: dto.email,
          subject: 'You have been invited to join a WorkSphere organization',
          text: `You have been invited to join a WorkSphere organization as ${dto.role}.\nAccept your invitation: ${acceptUrl}\nThis invitation expires at ${dto.expiresAt}.`,
        });

        return dto;
      },
    );

    return invitation;
  }

  public async listInvitations(tenant: TenantContext): Promise<SafeInvitationDto[]> {
    assertOrgPermission(tenant.role, 'invitation:manage');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const rows = await this.repo.listOrgInvitations(client, tenant.organizationId);
        return rows.map(toSafeInvitationDto);
      },
    );
  }

  public async revokeInvitation(
    tenant: TenantContext,
    invitationId: string,
    meta: InvitationRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'invitation:manage');

    await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const deleted = await this.repo.deletePendingInvitation(
          client,
          tenant.organizationId,
          invitationId,
        );

        if (!deleted) {
          const existing = await this.repo.findInvitationById(client, invitationId);
          if (existing && existing.accepted_at !== null) {
            throw new ConflictError(
              'Cannot revoke an invitation that has already been accepted',
              'INVITATION_ALREADY_ACCEPTED',
            );
          }
          throw new NotFoundError('Invitation not found', 'INVITATION_NOT_FOUND');
        }

        await this.repo.writeTenantAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'INVITATION_REVOKED',
          resourceType: 'invitation',
          resourceId: deleted.id,
          metadata: {
            email: deleted.email,
            role: deleted.role,
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });
      },
    );
  }

  public async validateInvitation(
    userId: string,
    rawToken: string,
  ): Promise<ValidatedInvitationDto> {
    const tokenHash = hashInvitationToken(rawToken);
    const lookup = await this.dbPools.authDb.findInvitationByToken(tokenHash);

    if (!lookup) {
      throw new NotFoundError('Invalid or revoked invitation token', 'INVITATION_INVALID');
    }
    if (lookup.accepted_at !== null) {
      throw new ConflictError(
        'Invitation has already been accepted',
        'INVITATION_ALREADY_ACCEPTED',
      );
    }
    if (lookup.expires_at.getTime() <= Date.now()) {
      throw new AppError(410, 'INVITATION_EXPIRED', 'Invitation has expired');
    }

    // Verify authenticated user's email matches the invitation via RLS-enforced SELECT
    return this.dbPools.appDb.withTenantTx(
      {
        organizationId: lookup.organization_id,
        userId,
        invitationTokenHash: tokenHash,
      },
      async (client) => {
        const active = await this.repo.isUserActive(client, userId);
        if (!active) {
          throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
        }

        const row = await this.repo.findInvitationById(client, lookup.id);
        if (!row) {
          throw new ForbiddenError(
            'Invitation does not belong to the authenticated user',
            'INVITATION_EMAIL_MISMATCH',
          );
        }

        return {
          id: row.id,
          organizationId: row.organization_id,
          email: row.email,
          role: row.role,
          expiresAt: row.expires_at.toISOString(),
        };
      },
    );
  }

  public async acceptInvitation(
    userId: string,
    rawToken: string,
    meta: InvitationRequestMeta,
  ): Promise<AcceptedMembershipDto> {
    const tokenHash = hashInvitationToken(rawToken);
    const lookup = await this.dbPools.authDb.findInvitationByToken(tokenHash);

    if (!lookup) {
      throw new NotFoundError('Invalid or revoked invitation token', 'INVITATION_INVALID');
    }
    if (lookup.accepted_at !== null) {
      throw new ConflictError(
        'Invitation has already been accepted',
        'INVITATION_ALREADY_ACCEPTED',
      );
    }
    if (lookup.expires_at.getTime() <= Date.now()) {
      throw new AppError(410, 'INVITATION_EXPIRED', 'Invitation has expired');
    }

    try {
      return await this.dbPools.appDb.withTenantTx(
        {
          organizationId: lookup.organization_id,
          userId,
          invitationTokenHash: tokenHash,
        },
        async (client) => {
          const active = await this.repo.isUserActive(client, userId);
          if (!active) {
            throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
          }

          // Serialize concurrent acceptance attempts with FOR UPDATE row locking
          const locked = await this.repo.lockInvitationById(client, lookup.id);
          if (!locked) {
            // Distinguish concurrent consumption (filtered out of FOR UPDATE by invitations_update_invitee_only)
            // from an authenticated user whose email does not match the invitation.
            const current = await this.repo.findInvitationById(client, lookup.id);
            if (current && current.accepted_at !== null) {
              throw new ConflictError(
                'Invitation has already been accepted',
                'INVITATION_ALREADY_ACCEPTED',
              );
            }
            throw new ForbiddenError(
              'Invitation does not belong to the authenticated user',
              'INVITATION_EMAIL_MISMATCH',
            );
          }

          if (locked.accepted_at !== null) {
            throw new ConflictError(
              'Invitation has already been accepted',
              'INVITATION_ALREADY_ACCEPTED',
            );
          }

          if (locked.expires_at.getTime() <= Date.now()) {
            throw new AppError(410, 'INVITATION_EXPIRED', 'Invitation has expired');
          }

          const membership = await this.repo.insertAcceptedMembership(client, {
            organizationId: locked.organization_id,
            userId,
            role: locked.role,
          });

          const updated = await this.repo.markInvitationAccepted(client, locked.id);
          if (updated !== 1) {
            throw new ConflictError(
              'Invitation has already been accepted',
              'INVITATION_ALREADY_ACCEPTED',
            );
          }

          await this.repo.writeTenantAuditLog(client, {
            organizationId: locked.organization_id,
            actorId: userId,
            action: 'INVITATION_ACCEPTED',
            resourceType: 'invitation',
            resourceId: locked.id,
            metadata: {
              membershipId: membership.id,
              role: locked.role,
            },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });

          await this.repo.insertMemberEvent(client, {
            organizationId: locked.organization_id,
            eventType: 'member.joined',
            invitationId: locked.id,
            payload: { userId, email: locked.email, role: locked.role },
            correlationId: meta.requestId,
          });

          return toAcceptedMembershipDto(membership);
        },
      );
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        throw new ConflictError(
          'User is already a member of this organization',
          'ALREADY_A_MEMBER',
        );
      }
      throw err;
    }
  }
}

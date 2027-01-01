import { z } from 'zod';
import { ORGANIZATION_ROLES, type OrganizationRole } from '@worksphere/shared-types';

export const createInvitationBodySchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .email('Valid email address is required')
      .transform((v) => v.toLowerCase()),
    role: z.enum(ORGANIZATION_ROLES),
    expiresInHours: z.coerce.number().int().min(1).max(168).default(72),
  })
  .strict();

export const invitationIdParamsSchema = z.object({
  orgId: z.string().uuid('orgId must be a valid UUID'),
  invitationId: z.string().uuid('invitationId must be a valid UUID'),
});

export const invitationTokenBodySchema = z
  .object({
    token: z.string().trim().min(16, 'Invalid invitation token').max(256),
  })
  .strict();

export type CreateInvitationBody = z.infer<typeof createInvitationBodySchema>;
export type InvitationTokenBody = z.infer<typeof invitationTokenBodySchema>;

export interface SafeInvitationDto {
  id: string;
  organizationId: string;
  email: string;
  role: OrganizationRole;
  invitedById: string;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
}

export interface ValidatedInvitationDto {
  id: string;
  organizationId: string;
  email: string;
  role: OrganizationRole;
  expiresAt: string;
}

export interface AcceptedMembershipDto {
  id: string;
  organizationId: string;
  userId: string;
  role: OrganizationRole;
  createdAt: string;
}

import { z } from 'zod';
import { ORGANIZATION_ROLES, type OrganizationRole } from '@worksphere/shared-types';

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const createOrganizationBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Organization name must be at least 2 characters')
      .max(120, 'Organization name must be at most 120 characters'),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .min(2, 'Organization slug must be at least 2 characters')
      .max(64, 'Organization slug must be at most 64 characters')
      .regex(SLUG_REGEX, 'Slug must contain only lowercase letters, numbers, and hyphens'),
  })
  .strict();

export const updateOrganizationBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Organization name must be at least 2 characters')
      .max(120, 'Organization name must be at most 120 characters'),
  })
  .strict();

export const switchOrganizationBodySchema = z
  .object({
    organizationId: z.string().uuid('organizationId must be a valid UUID'),
  })
  .strict();

export const memberUserIdParamsSchema = z.object({
  orgId: z.string().uuid('orgId must be a valid UUID'),
  userId: z.string().uuid('userId must be a valid UUID'),
});

export const updateMemberRoleBodySchema = z
  .object({
    role: z.enum(ORGANIZATION_ROLES),
  })
  .strict();

export type CreateOrganizationBody = z.infer<typeof createOrganizationBodySchema>;
export type UpdateOrganizationBody = z.infer<typeof updateOrganizationBodySchema>;
export type SwitchOrganizationBody = z.infer<typeof switchOrganizationBodySchema>;
export type UpdateMemberRoleBody = z.infer<typeof updateMemberRoleBodySchema>;

export interface OrganizationDto {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationWithRoleDto extends OrganizationDto {
  role: OrganizationRole;
  joinedAt: string;
}

export interface MembershipDto {
  id: string;
  organizationId: string;
  userId: string;
  email: string;
  fullName: string;
  role: OrganizationRole;
  isActive: boolean;
  joinedAt: string;
  updatedAt: string;
}

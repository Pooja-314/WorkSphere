import { z } from 'zod';

export const teamIdParamsSchema = z.object({
  orgId: z.string().uuid('orgId must be a valid UUID'),
  teamId: z.string().uuid('teamId must be a valid UUID'),
});

export const teamMemberParamsSchema = z.object({
  orgId: z.string().uuid('orgId must be a valid UUID'),
  teamId: z.string().uuid('teamId must be a valid UUID'),
  userId: z.string().uuid('userId must be a valid UUID'),
});

export const createTeamBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Team name must be at least 2 characters')
      .max(100, 'Team name must be at most 100 characters'),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const updateTeamBodySchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine((data) => data.name !== undefined || data.description !== undefined, {
    message: 'At least one field (name or description) must be provided',
  });

export const addTeamMemberBodySchema = z
  .object({
    userId: z.string().uuid('userId must be a valid UUID'),
  })
  .strict();

export const listTeamsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export type CreateTeamBody = z.infer<typeof createTeamBodySchema>;
export type UpdateTeamBody = z.infer<typeof updateTeamBodySchema>;
export type AddTeamMemberBody = z.infer<typeof addTeamMemberBodySchema>;
export type ListTeamsQuery = z.infer<typeof listTeamsQuerySchema>;

export interface TeamDto {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemberDto {
  id: string;
  organizationId: string;
  teamId: string;
  userId: string;
  email: string;
  fullName: string;
  joinedAt: string;
}

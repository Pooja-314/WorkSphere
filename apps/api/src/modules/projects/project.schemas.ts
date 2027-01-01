import { z } from 'zod';

export const PROJECT_STATUSES = ['ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const MILESTONE_STATUSES = ['OPEN', 'COMPLETED', 'ARCHIVED'] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export const projectIdParamsSchema = z.object({
  orgId: z.string().uuid('orgId must be a valid UUID'),
  projectId: z.string().uuid('projectId must be a valid UUID'),
});

export const milestoneIdParamsSchema = z.object({
  orgId: z.string().uuid('orgId must be a valid UUID'),
  projectId: z.string().uuid('projectId must be a valid UUID'),
  milestoneId: z.string().uuid('milestoneId must be a valid UUID'),
});

export const createProjectBodySchema = z
  .object({
    name: z.string().trim().min(2).max(150),
    description: z.string().trim().max(2000).nullable().optional(),
    teamId: z.string().uuid('teamId must be a valid UUID').nullable().optional(),
    status: z.enum(PROJECT_STATUSES).default('ACTIVE'),
  })
  .strict();

export const updateProjectBodySchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    teamId: z.string().uuid('teamId must be a valid UUID').nullable().optional(),
    status: z.enum(PROJECT_STATUSES).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.description !== undefined ||
      data.teamId !== undefined ||
      data.status !== undefined,
    { message: 'At least one updatable field must be provided' },
  );

export const listProjectsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.enum(PROJECT_STATUSES).optional(),
  teamId: z.string().uuid().optional(),
  search: z.string().trim().min(1).max(100).optional(),
});

export const createMilestoneBodySchema = z
  .object({
    title: z.string().trim().min(2).max(150),
    description: z.string().trim().max(2000).nullable().optional(),
    dueDate: z.string().datetime({ offset: true }).nullable().optional(),
    status: z.enum(MILESTONE_STATUSES).default('OPEN'),
  })
  .strict();

export const updateMilestoneBodySchema = z
  .object({
    title: z.string().trim().min(2).max(150).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    dueDate: z.string().datetime({ offset: true }).nullable().optional(),
    status: z.enum(MILESTONE_STATUSES).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.title !== undefined ||
      data.description !== undefined ||
      data.dueDate !== undefined ||
      data.status !== undefined,
    { message: 'At least one updatable field must be provided' },
  );

export const listMilestonesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.enum(MILESTONE_STATUSES).optional(),
});

export type CreateProjectBody = z.infer<typeof createProjectBodySchema>;
export type UpdateProjectBody = z.infer<typeof updateProjectBodySchema>;
export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>;
export type CreateMilestoneBody = z.infer<typeof createMilestoneBodySchema>;
export type UpdateMilestoneBody = z.infer<typeof updateMilestoneBodySchema>;
export type ListMilestonesQuery = z.infer<typeof listMilestonesQuerySchema>;

export interface ProjectDto {
  id: string;
  organizationId: string;
  teamId: string | null;
  name: string;
  description: string | null;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}

export interface MilestoneDto {
  id: string;
  organizationId: string;
  projectId: string;
  title: string;
  description: string | null;
  dueDate: string | null;
  status: MilestoneStatus;
  createdAt: string;
  updatedAt: string;
}

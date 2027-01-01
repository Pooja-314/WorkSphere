import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { ConflictError, NotFoundError, ValidationError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import { ProjectRepository, toMilestoneDto, toProjectDto } from './project.repository.js';
import type {
  CreateMilestoneBody,
  CreateProjectBody,
  ListMilestonesQuery,
  ListProjectsQuery,
  MilestoneDto,
  ProjectDto,
  ProjectStatus,
  UpdateMilestoneBody,
  UpdateProjectBody,
} from './project.schemas.js';

export interface ProjectRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

const ALLOWED_PROJECT_TRANSITIONS: Readonly<Record<ProjectStatus, ReadonlySet<ProjectStatus>>> = {
  ACTIVE: new Set<ProjectStatus>(['ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED']),
  ON_HOLD: new Set<ProjectStatus>(['ON_HOLD', 'ACTIVE', 'ARCHIVED']),
  COMPLETED: new Set<ProjectStatus>(['COMPLETED', 'ACTIVE', 'ARCHIVED']),
  ARCHIVED: new Set<ProjectStatus>(['ARCHIVED', 'ACTIVE']),
};

export class ProjectService {
  private readonly repo: ProjectRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: ProjectRepository,
  ) {
    this.repo = repo ?? new ProjectRepository();
  }

  public async createProject(
    tenant: TenantContext,
    input: CreateProjectBody,
    meta: ProjectRequestMeta,
  ): Promise<ProjectDto> {
    assertOrgPermission(tenant.role, 'project:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        if (input.teamId) {
          const teamExists = await this.repo.teamExistsInOrg(
            client,
            tenant.organizationId,
            input.teamId,
          );
          if (!teamExists) {
            throw new NotFoundError('Team not found in this organization', 'TEAM_NOT_FOUND');
          }
        }

        const created = await this.repo.createProject(client, {
          organizationId: tenant.organizationId,
          teamId: input.teamId ?? null,
          name: input.name,
          description: input.description ?? null,
          status: input.status,
        });

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'PROJECT_CREATED',
          resourceType: 'project',
          resourceId: created.id,
          metadata: { name: created.name, status: created.status, teamId: created.team_id },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toProjectDto(created);
      },
    );
  }

  public async listProjects(
    tenant: TenantContext,
    query: ListProjectsQuery,
  ): Promise<{
    projects: ProjectDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'project:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const { rows, total } = await this.repo.listProjects(client, tenant.organizationId, query);
        return {
          projects: rows.map(toProjectDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async getProject(tenant: TenantContext, projectId: string): Promise<ProjectDto> {
    assertOrgPermission(tenant.role, 'project:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findProjectById(client, tenant.organizationId, projectId);
        if (!row) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }
        return toProjectDto(row);
      },
    );
  }

  public async updateProject(
    tenant: TenantContext,
    projectId: string,
    input: UpdateProjectBody,
    meta: ProjectRequestMeta,
  ): Promise<ProjectDto> {
    assertOrgPermission(tenant.role, 'project:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        // Lock project row to serialize concurrent status transitions under READ COMMITTED
        const existing = await this.repo.lockProjectById(client, tenant.organizationId, projectId);
        if (!existing) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }

        const nextStatus = input.status ?? existing.status;
        if (!ALLOWED_PROJECT_TRANSITIONS[existing.status].has(nextStatus)) {
          throw new ValidationError(
            `Invalid project status transition: ${existing.status} -> ${nextStatus}`,
          );
        }

        const nextTeamId = input.teamId !== undefined ? input.teamId : existing.team_id;
        if (nextTeamId) {
          const teamExists = await this.repo.teamExistsInOrg(
            client,
            tenant.organizationId,
            nextTeamId,
          );
          if (!teamExists) {
            throw new NotFoundError('Team not found in this organization', 'TEAM_NOT_FOUND');
          }
        }

        const updated = await this.repo.updateProject(client, {
          organizationId: tenant.organizationId,
          projectId,
          teamId: nextTeamId,
          name: input.name ?? existing.name,
          description: input.description !== undefined ? input.description : existing.description,
          status: nextStatus,
        });
        if (!updated) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'PROJECT_UPDATED',
          resourceType: 'project',
          resourceId: projectId,
          metadata: {
            previousStatus: existing.status,
            status: updated.status,
            name: updated.name,
            teamId: updated.team_id,
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toProjectDto(updated);
      },
    );
  }

  public async deleteProject(
    tenant: TenantContext,
    projectId: string,
    meta: ProjectRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'project:write');

    try {
      await this.dbPools.appDb.withTenantTx(
        { organizationId: tenant.organizationId, userId: tenant.userId },
        async (client) => {
          const existing = await this.repo.lockProjectById(
            client,
            tenant.organizationId,
            projectId,
          );
          if (!existing) {
            throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
          }

          const hasDeps = await this.repo.projectHasDependentRecords(
            client,
            tenant.organizationId,
            projectId,
          );
          if (hasDeps) {
            throw new ConflictError(
              'Cannot delete a project that still has milestones or tasks',
              'PROJECT_HAS_DEPENDENT_RECORDS',
            );
          }

          await this.repo.deleteProject(client, tenant.organizationId, projectId);

          await this.repo.writeAuditLog(client, {
            organizationId: tenant.organizationId,
            actorId: tenant.userId,
            action: 'PROJECT_DELETED',
            resourceType: 'project',
            resourceId: projectId,
            metadata: { name: existing.name },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });
        },
      );
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23503') {
        throw new ConflictError(
          'Cannot delete a project that still has milestones or tasks',
          'PROJECT_HAS_DEPENDENT_RECORDS',
        );
      }
      throw err;
    }
  }

  // --- Milestones ---

  public async createMilestone(
    tenant: TenantContext,
    projectId: string,
    input: CreateMilestoneBody,
    meta: ProjectRequestMeta,
  ): Promise<MilestoneDto> {
    assertOrgPermission(tenant.role, 'project:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const project = await this.repo.findProjectById(client, tenant.organizationId, projectId);
        if (!project) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }

        const created = await this.repo.createMilestone(client, {
          organizationId: tenant.organizationId,
          projectId,
          title: input.title,
          description: input.description ?? null,
          dueDate: input.dueDate ? new Date(input.dueDate) : null,
          status: input.status,
        });

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'MILESTONE_CREATED',
          resourceType: 'milestone',
          resourceId: created.id,
          metadata: { projectId, title: created.title, status: created.status },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toMilestoneDto(created);
      },
    );
  }

  public async listMilestones(
    tenant: TenantContext,
    projectId: string,
    query: ListMilestonesQuery,
  ): Promise<{
    milestones: MilestoneDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'project:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const project = await this.repo.findProjectById(client, tenant.organizationId, projectId);
        if (!project) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }

        const { rows, total } = await this.repo.listMilestones(
          client,
          tenant.organizationId,
          projectId,
          query,
        );
        return {
          milestones: rows.map(toMilestoneDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async getMilestone(
    tenant: TenantContext,
    projectId: string,
    milestoneId: string,
  ): Promise<MilestoneDto> {
    assertOrgPermission(tenant.role, 'project:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findMilestoneById(
          client,
          tenant.organizationId,
          projectId,
          milestoneId,
        );
        if (!row) {
          throw new NotFoundError('Milestone not found', 'MILESTONE_NOT_FOUND');
        }
        return toMilestoneDto(row);
      },
    );
  }

  public async updateMilestone(
    tenant: TenantContext,
    projectId: string,
    milestoneId: string,
    input: UpdateMilestoneBody,
    meta: ProjectRequestMeta,
  ): Promise<MilestoneDto> {
    assertOrgPermission(tenant.role, 'project:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findMilestoneById(
          client,
          tenant.organizationId,
          projectId,
          milestoneId,
        );
        if (!existing) {
          throw new NotFoundError('Milestone not found', 'MILESTONE_NOT_FOUND');
        }

        const updated = await this.repo.updateMilestone(client, {
          organizationId: tenant.organizationId,
          projectId,
          milestoneId,
          title: input.title ?? existing.title,
          description: input.description !== undefined ? input.description : existing.description,
          dueDate:
            input.dueDate !== undefined
              ? input.dueDate
                ? new Date(input.dueDate)
                : null
              : existing.due_date,
          status: input.status ?? existing.status,
        });
        if (!updated) {
          throw new NotFoundError('Milestone not found', 'MILESTONE_NOT_FOUND');
        }

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'MILESTONE_UPDATED',
          resourceType: 'milestone',
          resourceId: milestoneId,
          metadata: { projectId, title: updated.title, status: updated.status },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toMilestoneDto(updated);
      },
    );
  }

  public async deleteMilestone(
    tenant: TenantContext,
    projectId: string,
    milestoneId: string,
    meta: ProjectRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'project:write');

    try {
      await this.dbPools.appDb.withTenantTx(
        { organizationId: tenant.organizationId, userId: tenant.userId },
        async (client) => {
          const existing = await this.repo.findMilestoneById(
            client,
            tenant.organizationId,
            projectId,
            milestoneId,
          );
          if (!existing) {
            throw new NotFoundError('Milestone not found', 'MILESTONE_NOT_FOUND');
          }

          const hasTasks = await this.repo.milestoneHasTasks(
            client,
            tenant.organizationId,
            projectId,
            milestoneId,
          );
          if (hasTasks) {
            throw new ConflictError(
              'Cannot delete a milestone that still has assigned tasks',
              'MILESTONE_HAS_TASKS',
            );
          }

          await this.repo.deleteMilestone(client, tenant.organizationId, projectId, milestoneId);

          await this.repo.writeAuditLog(client, {
            organizationId: tenant.organizationId,
            actorId: tenant.userId,
            action: 'MILESTONE_DELETED',
            resourceType: 'milestone',
            resourceId: milestoneId,
            metadata: { projectId, title: existing.title },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });
        },
      );
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23503') {
        throw new ConflictError(
          'Cannot delete a milestone that still has assigned tasks',
          'MILESTONE_HAS_TASKS',
        );
      }
      throw err;
    }
  }
}

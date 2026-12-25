import type { PoolClient } from 'pg';
import { escapeLikePattern } from '../../db/like.js';
import type {
  ListMilestonesQuery,
  ListProjectsQuery,
  MilestoneDto,
  MilestoneStatus,
  ProjectDto,
  ProjectStatus,
} from './project.schemas.js';

export interface ProjectRow {
  id: string;
  organization_id: string;
  team_id: string | null;
  name: string;
  description: string | null;
  status: ProjectStatus;
  created_at: Date;
  updated_at: Date;
}

export interface MilestoneRow {
  id: string;
  organization_id: string;
  project_id: string;
  title: string;
  description: string | null;
  due_date: Date | null;
  status: MilestoneStatus;
  created_at: Date;
  updated_at: Date;
}

export function toProjectDto(row: ProjectRow): ProjectDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    teamId: row.team_id,
    name: row.name,
    description: row.description,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toMilestoneDto(row: MilestoneRow): MilestoneDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    dueDate: row.due_date ? row.due_date.toISOString() : null,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class ProjectRepository {
  public async teamExistsInOrg(
    client: PoolClient,
    organizationId: string,
    teamId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `SELECT 1 FROM public.teams WHERE organization_id = $1 AND id = $2 LIMIT 1`,
      [organizationId, teamId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async createProject(
    client: PoolClient,
    params: {
      organizationId: string;
      teamId: string | null;
      name: string;
      description: string | null;
      status: ProjectStatus;
    },
  ): Promise<ProjectRow> {
    const res = await client.query<ProjectRow>(
      `INSERT INTO public.projects (organization_id, team_id, name, description, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       RETURNING id, organization_id, team_id, name, description, status, created_at, updated_at`,
      [params.organizationId, params.teamId, params.name, params.description, params.status],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create project');
    }
    return row;
  }

  public async listProjects(
    client: PoolClient,
    organizationId: string,
    query: ListProjectsQuery,
  ): Promise<{ rows: ProjectRow[]; total: number }> {
    const conditions = ['organization_id = $1'];
    const values: unknown[] = [organizationId];

    if (query.status) {
      values.push(query.status);
      conditions.push(`status = $${values.length}`);
    }
    if (query.teamId) {
      values.push(query.teamId);
      conditions.push(`team_id = $${values.length}`);
    }
    if (query.search) {
      values.push(`%${escapeLikePattern(query.search)}%`);
      conditions.push(`name ILIKE $${values.length}`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const limitIdx = values.length + 1;
    const offsetIdx = values.length + 2;

    const [dataRes, countRes] = await Promise.all([
      client.query<ProjectRow>(
        `SELECT id, organization_id, team_id, name, description, status, created_at, updated_at
         FROM public.projects
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...values, query.limit, query.offset],
      ),
      client.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM public.projects ${whereClause}`,
        values,
      ),
    ]);

    return { rows: dataRes.rows, total: countRes.rows[0]?.total ?? 0 };
  }

  public async findProjectById(
    client: PoolClient,
    organizationId: string,
    projectId: string,
  ): Promise<ProjectRow | null> {
    const res = await client.query<ProjectRow>(
      `SELECT id, organization_id, team_id, name, description, status, created_at, updated_at
       FROM public.projects
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, projectId],
    );
    return res.rows[0] ?? null;
  }

  public async lockProjectById(
    client: PoolClient,
    organizationId: string,
    projectId: string,
  ): Promise<ProjectRow | null> {
    const res = await client.query<ProjectRow>(
      `SELECT id, organization_id, team_id, name, description, status, created_at, updated_at
       FROM public.projects
       WHERE organization_id = $1 AND id = $2
       FOR UPDATE`,
      [organizationId, projectId],
    );
    return res.rows[0] ?? null;
  }

  public async updateProject(
    client: PoolClient,
    params: {
      organizationId: string;
      projectId: string;
      teamId: string | null;
      name: string;
      description: string | null;
      status: ProjectStatus;
    },
  ): Promise<ProjectRow | null> {
    const res = await client.query<ProjectRow>(
      `UPDATE public.projects
       SET team_id = $1, name = $2, description = $3, status = $4, updated_at = now()
       WHERE organization_id = $5 AND id = $6
       RETURNING id, organization_id, team_id, name, description, status, created_at, updated_at`,
      [
        params.teamId,
        params.name,
        params.description,
        params.status,
        params.organizationId,
        params.projectId,
      ],
    );
    return res.rows[0] ?? null;
  }

  public async projectHasDependentRecords(
    client: PoolClient,
    organizationId: string,
    projectId: string,
  ): Promise<boolean> {
    const res = await client.query<{ has_deps: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM public.milestones WHERE organization_id = $1 AND project_id = $2)
         OR EXISTS (SELECT 1 FROM public.tasks WHERE organization_id = $1 AND project_id = $2)
       ) AS has_deps`,
      [organizationId, projectId],
    );
    return res.rows[0]?.has_deps === true;
  }

  public async deleteProject(
    client: PoolClient,
    organizationId: string,
    projectId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM public.projects WHERE organization_id = $1 AND id = $2`,
      [organizationId, projectId],
    );
    return (res.rowCount ?? 0) === 1;
  }

  // --- Milestones ---

  public async createMilestone(
    client: PoolClient,
    params: {
      organizationId: string;
      projectId: string;
      title: string;
      description: string | null;
      dueDate: Date | null;
      status: MilestoneStatus;
    },
  ): Promise<MilestoneRow> {
    const res = await client.query<MilestoneRow>(
      `INSERT INTO public.milestones
         (organization_id, project_id, title, description, due_date, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       RETURNING id, organization_id, project_id, title, description, due_date, status, created_at, updated_at`,
      [
        params.organizationId,
        params.projectId,
        params.title,
        params.description,
        params.dueDate,
        params.status,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create milestone');
    }
    return row;
  }

  public async listMilestones(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    query: ListMilestonesQuery,
  ): Promise<{ rows: MilestoneRow[]; total: number }> {
    const conditions = ['organization_id = $1', 'project_id = $2'];
    const values: unknown[] = [organizationId, projectId];

    if (query.status) {
      values.push(query.status);
      conditions.push(`status = $${values.length}`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const limitIdx = values.length + 1;
    const offsetIdx = values.length + 2;

    const [dataRes, countRes] = await Promise.all([
      client.query<MilestoneRow>(
        `SELECT id, organization_id, project_id, title, description, due_date, status, created_at, updated_at
         FROM public.milestones
         ${whereClause}
         ORDER BY due_date ASC NULLS LAST, created_at ASC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...values, query.limit, query.offset],
      ),
      client.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM public.milestones ${whereClause}`,
        values,
      ),
    ]);

    return { rows: dataRes.rows, total: countRes.rows[0]?.total ?? 0 };
  }

  public async findMilestoneById(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    milestoneId: string,
  ): Promise<MilestoneRow | null> {
    const res = await client.query<MilestoneRow>(
      `SELECT id, organization_id, project_id, title, description, due_date, status, created_at, updated_at
       FROM public.milestones
       WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [organizationId, projectId, milestoneId],
    );
    return res.rows[0] ?? null;
  }

  public async updateMilestone(
    client: PoolClient,
    params: {
      organizationId: string;
      projectId: string;
      milestoneId: string;
      title: string;
      description: string | null;
      dueDate: Date | null;
      status: MilestoneStatus;
    },
  ): Promise<MilestoneRow | null> {
    const res = await client.query<MilestoneRow>(
      `UPDATE public.milestones
       SET title = $1, description = $2, due_date = $3, status = $4, updated_at = now()
       WHERE organization_id = $5 AND project_id = $6 AND id = $7
       RETURNING id, organization_id, project_id, title, description, due_date, status, created_at, updated_at`,
      [
        params.title,
        params.description,
        params.dueDate,
        params.status,
        params.organizationId,
        params.projectId,
        params.milestoneId,
      ],
    );
    return res.rows[0] ?? null;
  }

  public async milestoneHasTasks(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    milestoneId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `SELECT 1 FROM public.tasks
       WHERE organization_id = $1 AND project_id = $2 AND milestone_id = $3
       LIMIT 1`,
      [organizationId, projectId, milestoneId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async deleteMilestone(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    milestoneId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM public.milestones
       WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [organizationId, projectId, milestoneId],
    );
    return (res.rowCount ?? 0) === 1;
  }

  public async writeAuditLog(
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

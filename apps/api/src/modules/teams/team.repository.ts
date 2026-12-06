import type { PoolClient } from 'pg';
import type { ListTeamsQuery, TeamDto, TeamMemberDto } from './team.schemas.js';

export interface TeamRow {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TeamMemberRow {
  id: string;
  organization_id: string;
  team_id: string;
  user_id: string;
  email: string;
  full_name: string;
  created_at: Date;
}

export function toTeamDto(row: TeamRow): TeamDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    description: row.description,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toTeamMemberDto(row: TeamMemberRow): TeamMemberDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    teamId: row.team_id,
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name,
    joinedAt: row.created_at.toISOString(),
  };
}

export class TeamRepository {
  public async createTeam(
    client: PoolClient,
    params: { organizationId: string; name: string; description: string | null },
  ): Promise<TeamRow> {
    const res = await client.query<TeamRow>(
      `INSERT INTO public.teams (organization_id, name, description, updated_at)
       VALUES ($1, $2, $3, now())
       RETURNING id, organization_id, name, description, created_at, updated_at`,
      [params.organizationId, params.name, params.description],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create team');
    }
    return row;
  }

  public async listTeams(
    client: PoolClient,
    organizationId: string,
    query: ListTeamsQuery,
  ): Promise<{ rows: TeamRow[]; total: number }> {
    const [dataRes, countRes] = await Promise.all([
      client.query<TeamRow>(
        `SELECT id, organization_id, name, description, created_at, updated_at
         FROM public.teams
         WHERE organization_id = $1
         ORDER BY created_at ASC
         LIMIT $2 OFFSET $3`,
        [organizationId, query.limit, query.offset],
      ),
      client.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM public.teams WHERE organization_id = $1`,
        [organizationId],
      ),
    ]);
    return { rows: dataRes.rows, total: countRes.rows[0]?.total ?? 0 };
  }

  public async findTeamById(
    client: PoolClient,
    organizationId: string,
    teamId: string,
  ): Promise<TeamRow | null> {
    const res = await client.query<TeamRow>(
      `SELECT id, organization_id, name, description, created_at, updated_at
       FROM public.teams
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, teamId],
    );
    return res.rows[0] ?? null;
  }

  public async updateTeam(
    client: PoolClient,
    params: {
      organizationId: string;
      teamId: string;
      name: string;
      description: string | null;
    },
  ): Promise<TeamRow | null> {
    const res = await client.query<TeamRow>(
      `UPDATE public.teams
       SET name = $1, description = $2, updated_at = now()
       WHERE organization_id = $3 AND id = $4
       RETURNING id, organization_id, name, description, created_at, updated_at`,
      [params.name, params.description, params.organizationId, params.teamId],
    );
    return res.rows[0] ?? null;
  }

  public async teamHasProjects(
    client: PoolClient,
    organizationId: string,
    teamId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `SELECT 1 FROM public.projects WHERE organization_id = $1 AND team_id = $2 LIMIT 1`,
      [organizationId, teamId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async deleteTeam(
    client: PoolClient,
    organizationId: string,
    teamId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM public.teams WHERE organization_id = $1 AND id = $2`,
      [organizationId, teamId],
    );
    return (res.rowCount ?? 0) === 1;
  }

  public async isOrgMember(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `SELECT 1 FROM public.memberships WHERE organization_id = $1 AND user_id = $2 LIMIT 1`,
      [organizationId, userId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async listTeamMembers(
    client: PoolClient,
    organizationId: string,
    teamId: string,
  ): Promise<TeamMemberRow[]> {
    const res = await client.query<TeamMemberRow>(
      `SELECT tm.id, tm.organization_id, tm.team_id, tm.user_id, tm.created_at,
              u.email, u.full_name
       FROM public.team_members tm
       JOIN public.users u ON u.id = tm.user_id
       WHERE tm.organization_id = $1 AND tm.team_id = $2
       ORDER BY tm.created_at ASC`,
      [organizationId, teamId],
    );
    return res.rows;
  }

  public async addTeamMember(
    client: PoolClient,
    params: { organizationId: string; teamId: string; userId: string },
  ): Promise<TeamMemberRow> {
    const ins = await client.query<{ id: string }>(
      `INSERT INTO public.team_members (organization_id, team_id, user_id)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [params.organizationId, params.teamId, params.userId],
    );
    const id = ins.rows[0]?.id;
    const res = await client.query<TeamMemberRow>(
      `SELECT tm.id, tm.organization_id, tm.team_id, tm.user_id, tm.created_at,
              u.email, u.full_name
       FROM public.team_members tm
       JOIN public.users u ON u.id = tm.user_id
       WHERE tm.id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to load created team member');
    }
    return row;
  }

  public async removeTeamMember(
    client: PoolClient,
    organizationId: string,
    teamId: string,
    userId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM public.team_members
       WHERE organization_id = $1 AND team_id = $2 AND user_id = $3`,
      [organizationId, teamId, userId],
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

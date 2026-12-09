import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { ConflictError, NotFoundError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import { TeamRepository, toTeamDto, toTeamMemberDto } from './team.repository.js';
import type {
  CreateTeamBody,
  ListTeamsQuery,
  TeamDto,
  TeamMemberDto,
  UpdateTeamBody,
} from './team.schemas.js';

export interface TeamRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

export class TeamService {
  private readonly repo: TeamRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: TeamRepository,
  ) {
    this.repo = repo ?? new TeamRepository();
  }

  public async createTeam(
    tenant: TenantContext,
    input: CreateTeamBody,
    meta: TeamRequestMeta,
  ): Promise<TeamDto> {
    assertOrgPermission(tenant.role, 'team:write');

    try {
      return await this.dbPools.appDb.withTenantTx(
        { organizationId: tenant.organizationId, userId: tenant.userId },
        async (client) => {
          const team = await this.repo.createTeam(client, {
            organizationId: tenant.organizationId,
            name: input.name,
            description: input.description ?? null,
          });

          await this.repo.writeAuditLog(client, {
            organizationId: tenant.organizationId,
            actorId: tenant.userId,
            action: 'TEAM_CREATED',
            resourceType: 'team',
            resourceId: team.id,
            metadata: { name: team.name },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });

          return toTeamDto(team);
        },
      );
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        throw new ConflictError(
          'A team with this name already exists in the organization',
          'TEAM_NAME_EXISTS',
        );
      }
      throw err;
    }
  }

  public async listTeams(
    tenant: TenantContext,
    query: ListTeamsQuery,
  ): Promise<{ teams: TeamDto[]; pagination: { total: number; limit: number; offset: number } }> {
    assertOrgPermission(tenant.role, 'team:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const { rows, total } = await this.repo.listTeams(client, tenant.organizationId, query);
        return {
          teams: rows.map(toTeamDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async getTeam(tenant: TenantContext, teamId: string): Promise<TeamDto> {
    assertOrgPermission(tenant.role, 'team:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findTeamById(client, tenant.organizationId, teamId);
        if (!row) {
          throw new NotFoundError('Team not found', 'TEAM_NOT_FOUND');
        }
        return toTeamDto(row);
      },
    );
  }

  public async updateTeam(
    tenant: TenantContext,
    teamId: string,
    input: UpdateTeamBody,
    meta: TeamRequestMeta,
  ): Promise<TeamDto> {
    assertOrgPermission(tenant.role, 'team:write');

    try {
      return await this.dbPools.appDb.withTenantTx(
        { organizationId: tenant.organizationId, userId: tenant.userId },
        async (client) => {
          const existing = await this.repo.findTeamById(client, tenant.organizationId, teamId);
          if (!existing) {
            throw new NotFoundError('Team not found', 'TEAM_NOT_FOUND');
          }

          const updated = await this.repo.updateTeam(client, {
            organizationId: tenant.organizationId,
            teamId,
            name: input.name ?? existing.name,
            description: input.description !== undefined ? input.description : existing.description,
          });
          if (!updated) {
            throw new NotFoundError('Team not found', 'TEAM_NOT_FOUND');
          }

          await this.repo.writeAuditLog(client, {
            organizationId: tenant.organizationId,
            actorId: tenant.userId,
            action: 'TEAM_UPDATED',
            resourceType: 'team',
            resourceId: teamId,
            metadata: { name: updated.name },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });

          return toTeamDto(updated);
        },
      );
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        throw new ConflictError(
          'A team with this name already exists in the organization',
          'TEAM_NAME_EXISTS',
        );
      }
      throw err;
    }
  }

  public async deleteTeam(
    tenant: TenantContext,
    teamId: string,
    meta: TeamRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'team:write');

    try {
      await this.dbPools.appDb.withTenantTx(
        { organizationId: tenant.organizationId, userId: tenant.userId },
        async (client) => {
          const existing = await this.repo.findTeamById(client, tenant.organizationId, teamId);
          if (!existing) {
            throw new NotFoundError('Team not found', 'TEAM_NOT_FOUND');
          }

          const hasProjects = await this.repo.teamHasProjects(
            client,
            tenant.organizationId,
            teamId,
          );
          if (hasProjects) {
            throw new ConflictError(
              'Cannot delete a team that has assigned projects',
              'TEAM_HAS_PROJECTS',
            );
          }

          await this.repo.deleteTeam(client, tenant.organizationId, teamId);

          await this.repo.writeAuditLog(client, {
            organizationId: tenant.organizationId,
            actorId: tenant.userId,
            action: 'TEAM_DELETED',
            resourceType: 'team',
            resourceId: teamId,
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
          'Cannot delete a team that has dependent records',
          'TEAM_HAS_PROJECTS',
        );
      }
      throw err;
    }
  }

  public async listTeamMembers(tenant: TenantContext, teamId: string): Promise<TeamMemberDto[]> {
    assertOrgPermission(tenant.role, 'team:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const team = await this.repo.findTeamById(client, tenant.organizationId, teamId);
        if (!team) {
          throw new NotFoundError('Team not found', 'TEAM_NOT_FOUND');
        }
        const rows = await this.repo.listTeamMembers(client, tenant.organizationId, teamId);
        return rows.map(toTeamMemberDto);
      },
    );
  }

  public async addTeamMember(
    tenant: TenantContext,
    teamId: string,
    targetUserId: string,
    meta: TeamRequestMeta,
  ): Promise<TeamMemberDto> {
    assertOrgPermission(tenant.role, 'team:write');

    try {
      return await this.dbPools.appDb.withTenantTx(
        { organizationId: tenant.organizationId, userId: tenant.userId },
        async (client) => {
          const team = await this.repo.findTeamById(client, tenant.organizationId, teamId);
          if (!team) {
            throw new NotFoundError('Team not found', 'TEAM_NOT_FOUND');
          }

          const isMember = await this.repo.isOrgMember(client, tenant.organizationId, targetUserId);
          if (!isMember) {
            throw new NotFoundError(
              'User is not a member of this organization',
              'MEMBER_NOT_IN_ORGANIZATION',
            );
          }

          const added = await this.repo.addTeamMember(client, {
            organizationId: tenant.organizationId,
            teamId,
            userId: targetUserId,
          });

          await this.repo.writeAuditLog(client, {
            organizationId: tenant.organizationId,
            actorId: tenant.userId,
            action: 'TEAM_MEMBER_ADDED',
            resourceType: 'team',
            resourceId: teamId,
            metadata: { targetUserId },
            correlationId: meta.requestId,
            ipAddress: meta.ipAddress,
          });

          return toTeamMemberDto(added);
        },
      );
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        throw new ConflictError('User is already a member of this team', 'ALREADY_TEAM_MEMBER');
      }
      if (pgErr.code === '23503') {
        throw new NotFoundError(
          'User is not a member of this organization',
          'MEMBER_NOT_IN_ORGANIZATION',
        );
      }
      throw err;
    }
  }

  public async removeTeamMember(
    tenant: TenantContext,
    teamId: string,
    targetUserId: string,
    meta: TeamRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'team:write');

    await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const team = await this.repo.findTeamById(client, tenant.organizationId, teamId);
        if (!team) {
          throw new NotFoundError('Team not found', 'TEAM_NOT_FOUND');
        }

        const removed = await this.repo.removeTeamMember(
          client,
          tenant.organizationId,
          teamId,
          targetUserId,
        );
        if (!removed) {
          throw new NotFoundError('Team membership not found', 'TEAM_MEMBER_NOT_FOUND');
        }

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'TEAM_MEMBER_REMOVED',
          resourceType: 'team',
          resourceId: teamId,
          metadata: { targetUserId },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });
      },
    );
  }
}

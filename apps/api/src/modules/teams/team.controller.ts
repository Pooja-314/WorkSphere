import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { TeamRequestMeta, TeamService } from './team.service.js';
import type {
  AddTeamMemberBody,
  CreateTeamBody,
  ListTeamsQuery,
  UpdateTeamBody,
} from './team.schemas.js';

export class TeamController {
  constructor(private readonly teamService: TeamService) {}

  private buildMeta(req: Request): TeamRequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
    };
  }

  public readonly create = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const team = await this.teamService.createTeam(
        req.tenant,
        req.body as CreateTeamBody,
        this.buildMeta(req),
      );
      res.status(201).json({ team, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly list = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.teamService.listTeams(
        req.tenant,
        req.query as unknown as ListTeamsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getById = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const team = await this.teamService.getTeam(req.tenant, req.params.teamId as string);
      res.status(200).json({ team, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly update = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const team = await this.teamService.updateTeam(
        req.tenant,
        req.params.teamId as string,
        req.body as UpdateTeamBody,
        this.buildMeta(req),
      );
      res.status(200).json({ team, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly remove = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.teamService.deleteTeam(
        req.tenant,
        req.params.teamId as string,
        this.buildMeta(req),
      );
      res.status(200).json({ message: 'Team deleted successfully', requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listMembers = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const members = await this.teamService.listTeamMembers(
        req.tenant,
        req.params.teamId as string,
      );
      res.status(200).json({ members, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly addMember = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const { userId } = req.body as AddTeamMemberBody;
      const member = await this.teamService.addTeamMember(
        req.tenant,
        req.params.teamId as string,
        userId,
        this.buildMeta(req),
      );
      res.status(201).json({ member, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly removeMember = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.teamService.removeTeamMember(
        req.tenant,
        req.params.teamId as string,
        req.params.userId as string,
        this.buildMeta(req),
      );
      res.status(200).json({
        message: 'Team member removed successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };
}

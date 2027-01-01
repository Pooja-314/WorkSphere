import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { ProjectRequestMeta, ProjectService } from './project.service.js';
import type {
  CreateMilestoneBody,
  CreateProjectBody,
  ListMilestonesQuery,
  ListProjectsQuery,
  UpdateMilestoneBody,
  UpdateProjectBody,
} from './project.schemas.js';

export class ProjectController {
  constructor(private readonly projectService: ProjectService) {}

  private buildMeta(req: Request): ProjectRequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
    };
  }

  public readonly createProject = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const project = await this.projectService.createProject(
        req.tenant,
        req.body as CreateProjectBody,
        this.buildMeta(req),
      );
      res.status(201).json({ project, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listProjects = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.projectService.listProjects(
        req.tenant,
        req.query as unknown as ListProjectsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getProject = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const project = await this.projectService.getProject(
        req.tenant,
        req.params.projectId as string,
      );
      res.status(200).json({ project, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly updateProject = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const project = await this.projectService.updateProject(
        req.tenant,
        req.params.projectId as string,
        req.body as UpdateProjectBody,
        this.buildMeta(req),
      );
      res.status(200).json({ project, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly deleteProject = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.projectService.deleteProject(
        req.tenant,
        req.params.projectId as string,
        this.buildMeta(req),
      );
      res.status(200).json({ message: 'Project deleted successfully', requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  // --- Milestones ---

  public readonly createMilestone = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const milestone = await this.projectService.createMilestone(
        req.tenant,
        req.params.projectId as string,
        req.body as CreateMilestoneBody,
        this.buildMeta(req),
      );
      res.status(201).json({ milestone, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listMilestones = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.projectService.listMilestones(
        req.tenant,
        req.params.projectId as string,
        req.query as unknown as ListMilestonesQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getMilestone = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const milestone = await this.projectService.getMilestone(
        req.tenant,
        req.params.projectId as string,
        req.params.milestoneId as string,
      );
      res.status(200).json({ milestone, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly updateMilestone = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const milestone = await this.projectService.updateMilestone(
        req.tenant,
        req.params.projectId as string,
        req.params.milestoneId as string,
        req.body as UpdateMilestoneBody,
        this.buildMeta(req),
      );
      res.status(200).json({ milestone, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly deleteMilestone = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.projectService.deleteMilestone(
        req.tenant,
        req.params.projectId as string,
        req.params.milestoneId as string,
        this.buildMeta(req),
      );
      res.status(200).json({ message: 'Milestone deleted successfully', requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };
}

import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type {
  CreateTaskBody,
  ListOrgTasksQuery,
  ListTaskActivitiesQuery,
  ListTasksQuery,
  UpdateTaskBody,
} from './task.schemas.js';
import type { TaskRequestMeta, TaskService } from './task.service.js';

export class TaskController {
  constructor(private readonly taskService: TaskService) {}

  private buildMeta(req: Request): TaskRequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
    };
  }

  public readonly createTask = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const task = await this.taskService.createTask(
        req.tenant,
        req.params.projectId as string,
        req.body as CreateTaskBody,
        this.buildMeta(req),
      );
      res.status(201).json({ task, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listProjectTasks = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.taskService.listProjectTasks(
        req.tenant,
        req.params.projectId as string,
        req.query as unknown as ListTasksQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listOrgTasks = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.taskService.listOrgTasks(
        req.tenant,
        req.query as unknown as ListOrgTasksQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getTask = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const task = await this.taskService.getTask(req.tenant, req.params.taskId as string);
      res.status(200).json({ task, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly updateTask = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const task = await this.taskService.updateTask(
        req.tenant,
        req.params.taskId as string,
        req.body as UpdateTaskBody,
        this.buildMeta(req),
      );
      res.status(200).json({ task, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly deleteTask = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.taskService.deleteTask(
        req.tenant,
        req.params.taskId as string,
        this.buildMeta(req),
      );
      res.status(200).json({ deleted: true, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listTaskActivities = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.taskService.listTaskActivities(
        req.tenant,
        req.params.taskId as string,
        req.query as unknown as ListTaskActivitiesQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };
}

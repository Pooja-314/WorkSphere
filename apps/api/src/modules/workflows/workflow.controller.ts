import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type {
  CreateWorkflowBody,
  ListWorkflowExecutionsQuery,
  ListWorkflowsQuery,
  UpdateWorkflowBody,
} from './workflow.schemas.js';
import type { WorkflowRequestMeta, WorkflowService } from './workflow.service.js';

export class WorkflowController {
  constructor(private readonly workflowService: WorkflowService) {}

  private buildMeta(req: Request): WorkflowRequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
    };
  }

  public readonly createWorkflow = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const workflow = await this.workflowService.createWorkflow(
        req.tenant,
        req.body as CreateWorkflowBody,
        this.buildMeta(req),
      );
      res.status(201).json({ workflow, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listWorkflows = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.workflowService.listWorkflows(
        req.tenant,
        req.query as unknown as ListWorkflowsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getWorkflow = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const workflow = await this.workflowService.getWorkflow(
        req.tenant,
        req.params.workflowId as string,
      );
      res.status(200).json({ workflow, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly updateWorkflow = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const workflow = await this.workflowService.updateWorkflow(
        req.tenant,
        req.params.workflowId as string,
        req.body as UpdateWorkflowBody,
        this.buildMeta(req),
      );
      res.status(200).json({ workflow, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly deleteWorkflow = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.workflowService.deleteWorkflow(
        req.tenant,
        req.params.workflowId as string,
        this.buildMeta(req),
      );
      res.status(200).json({ deleted: true, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listExecutions = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.workflowService.listExecutions(
        req.tenant,
        req.params.workflowId as string,
        req.query as unknown as ListWorkflowExecutionsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };
}

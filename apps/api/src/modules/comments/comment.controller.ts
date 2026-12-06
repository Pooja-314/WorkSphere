import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { CreateCommentBody, ListCommentsQuery, UpdateCommentBody } from './comment.schemas.js';
import type { CommentRequestMeta, CommentService } from './comment.service.js';

export class CommentController {
  constructor(private readonly commentService: CommentService) {}

  private buildMeta(req: Request): CommentRequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
    };
  }

  public readonly createComment = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const comment = await this.commentService.createComment(
        req.tenant,
        req.params.taskId as string,
        req.body as CreateCommentBody,
        this.buildMeta(req),
      );
      res.status(201).json({ comment, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listTaskComments = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.commentService.listTaskComments(
        req.tenant,
        req.params.taskId as string,
        req.query as unknown as ListCommentsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly updateComment = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const comment = await this.commentService.updateComment(
        req.tenant,
        req.params.commentId as string,
        req.body as UpdateCommentBody,
        this.buildMeta(req),
      );
      res.status(200).json({ comment, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly deleteComment = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.commentService.deleteComment(
        req.tenant,
        req.params.commentId as string,
        this.buildMeta(req),
      );
      res.status(200).json({ deleted: true, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };
}

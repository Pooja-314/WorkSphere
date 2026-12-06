import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { ListAttachmentsQuery } from './attachment.schemas.js';
import type { AttachmentRequestMeta, AttachmentService } from './attachment.service.js';

export class AttachmentController {
  constructor(private readonly attachmentService: AttachmentService) {}

  private buildMeta(req: Request): AttachmentRequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
    };
  }

  public readonly uploadAttachment = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const rawFileNameHeader = req.header('x-file-name') ?? '';
      const attachment = await this.attachmentService.uploadAttachment(
        req.tenant,
        req.params.taskId as string,
        {
          rawFileName: rawFileNameHeader,
          rawContentType: req.header('content-type'),
          body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        },
        this.buildMeta(req),
      );
      res.status(201).json({ attachment, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listTaskAttachments = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.attachmentService.listTaskAttachments(
        req.tenant,
        req.params.taskId as string,
        req.query as unknown as ListAttachmentsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly listProjectAttachments = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.attachmentService.listProjectAttachments(
        req.tenant,
        req.params.projectId as string,
        req.query as unknown as ListAttachmentsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getAttachmentMetadata = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const attachment = await this.attachmentService.getAttachmentMetadata(
        req.tenant,
        req.params.attachmentId as string,
      );
      res.status(200).json({ attachment, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly downloadAttachment = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const { attachment, body } = await this.attachmentService.downloadAttachment(
        req.tenant,
        req.params.attachmentId as string,
      );
      const asciiFallback = attachment.fileName
        .replace(/[^\x20-\x7e]/g, '_')
        .replace(/["\\;]/g, '');
      const utf8Encoded = encodeURIComponent(attachment.fileName);
      res.setHeader('Content-Type', attachment.mimeType);
      res.setHeader('Content-Length', String(body.length));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(body);
    } catch (error) {
      next(error);
    }
  };

  public readonly deleteAttachment = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.attachmentService.deleteAttachment(
        req.tenant,
        req.params.attachmentId as string,
        this.buildMeta(req),
      );
      res.status(200).json({ deleted: true, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };
}

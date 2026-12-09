import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { ListNotificationsQuery } from './notification.schemas.js';
import type { NotificationService } from './notification.service.js';

export class NotificationController {
  constructor(private readonly notificationService: NotificationService) {}

  public readonly listNotifications = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const result = await this.notificationService.listNotifications(
        req.tenant,
        req.query as unknown as ListNotificationsQuery,
      );
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getUnreadCount = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const unreadCount = await this.notificationService.getUnreadCount(req.tenant);
      res.status(200).json({ unreadCount, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly getNotification = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const notification = await this.notificationService.getNotification(
        req.tenant,
        req.params.notificationId as string,
      );
      res.status(200).json({ notification, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly markRead = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const notification = await this.notificationService.markRead(
        req.tenant,
        req.params.notificationId as string,
      );
      res.status(200).json({ notification, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly markAllRead = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const updatedCount = await this.notificationService.markAllRead(req.tenant);
      res.status(200).json({ updatedCount, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };

  public readonly deleteNotification = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.notificationService.deleteNotification(
        req.tenant,
        req.params.notificationId as string,
      );
      res.status(200).json({ deleted: true, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  };
}

import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { NotFoundError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import { NotificationRepository, toNotificationDto } from './notification.repository.js';
import type { ListNotificationsQuery, NotificationDto } from './notification.schemas.js';

export class NotificationService {
  private readonly repo: NotificationRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: NotificationRepository,
  ) {
    this.repo = repo ?? new NotificationRepository();
  }

  public async listNotifications(
    tenant: TenantContext,
    query: ListNotificationsQuery,
  ): Promise<{
    notifications: NotificationDto[];
    unreadCount: number;
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'org:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const { rows, total, unreadCount } = await this.repo.listForUser(
          client,
          tenant.organizationId,
          tenant.userId,
          query,
        );
        return {
          notifications: rows.map(toNotificationDto),
          unreadCount,
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async getUnreadCount(tenant: TenantContext): Promise<number> {
    assertOrgPermission(tenant.role, 'org:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => this.repo.countUnreadForUser(client, tenant.organizationId, tenant.userId),
    );
  }

  public async getNotification(
    tenant: TenantContext,
    notificationId: string,
  ): Promise<NotificationDto> {
    assertOrgPermission(tenant.role, 'org:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findByIdForUser(
          client,
          tenant.organizationId,
          tenant.userId,
          notificationId,
        );
        if (!row) {
          throw new NotFoundError('Notification not found', 'NOTIFICATION_NOT_FOUND');
        }
        return toNotificationDto(row);
      },
    );
  }

  public async markRead(tenant: TenantContext, notificationId: string): Promise<NotificationDto> {
    assertOrgPermission(tenant.role, 'org:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.markReadForUser(
          client,
          tenant.organizationId,
          tenant.userId,
          notificationId,
        );
        if (!row) {
          throw new NotFoundError('Notification not found', 'NOTIFICATION_NOT_FOUND');
        }
        return toNotificationDto(row);
      },
    );
  }

  public async markAllRead(tenant: TenantContext): Promise<number> {
    assertOrgPermission(tenant.role, 'org:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => this.repo.markAllReadForUser(client, tenant.organizationId, tenant.userId),
    );
  }

  public async deleteNotification(tenant: TenantContext, notificationId: string): Promise<void> {
    assertOrgPermission(tenant.role, 'org:read');

    await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const deleted = await this.repo.deleteForUser(
          client,
          tenant.organizationId,
          tenant.userId,
          notificationId,
        );
        if (!deleted) {
          throw new NotFoundError('Notification not found', 'NOTIFICATION_NOT_FOUND');
        }
      },
    );
  }
}

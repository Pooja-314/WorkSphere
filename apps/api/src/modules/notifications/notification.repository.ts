import type { PoolClient } from 'pg';
import type { ListNotificationsQuery, NotificationDto } from './notification.schemas.js';

export interface NotificationRow {
  id: string;
  organization_id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  metadata: Record<string, unknown> | null;
  read_at: Date | null;
  created_at: Date;
}

export function toNotificationDto(row: NotificationRow): NotificationDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    type: row.type,
    title: row.title,
    body: row.body,
    metadata: row.metadata,
    readAt: row.read_at ? row.read_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

const NOTIFICATION_COLUMNS = `
  id, organization_id, user_id, type, title, body, metadata, read_at, created_at
`;

export class NotificationRepository {
  public async listForUser(
    client: PoolClient,
    organizationId: string,
    userId: string,
    query: ListNotificationsQuery,
  ): Promise<{ rows: NotificationRow[]; total: number; unreadCount: number }> {
    const conditions = ['organization_id = $1', 'user_id = $2'];
    if (query.unreadOnly) {
      conditions.push('read_at IS NULL');
    }
    const whereClause = conditions.join(' AND ');

    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM public.notifications
       WHERE ${whereClause}`,
      [organizationId, userId],
    );
    const total = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    const unreadCount = await this.countUnreadForUser(client, organizationId, userId);

    const rowsRes = await client.query<NotificationRow>(
      `SELECT ${NOTIFICATION_COLUMNS}
       FROM public.notifications
       WHERE ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $3 OFFSET $4`,
      [organizationId, userId, query.limit, query.offset],
    );

    return { rows: rowsRes.rows, total, unreadCount };
  }

  public async countUnreadForUser(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<number> {
    const res = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM public.notifications
       WHERE organization_id = $1
         AND user_id = $2
         AND read_at IS NULL`,
      [organizationId, userId],
    );
    return Number.parseInt(res.rows[0]?.count ?? '0', 10);
  }

  public async findByIdForUser(
    client: PoolClient,
    organizationId: string,
    userId: string,
    notificationId: string,
  ): Promise<NotificationRow | null> {
    const res = await client.query<NotificationRow>(
      `SELECT ${NOTIFICATION_COLUMNS}
       FROM public.notifications
       WHERE organization_id = $1
         AND user_id = $2
         AND id = $3`,
      [organizationId, userId, notificationId],
    );
    return res.rows[0] ?? null;
  }

  public async markReadForUser(
    client: PoolClient,
    organizationId: string,
    userId: string,
    notificationId: string,
  ): Promise<NotificationRow | null> {
    const res = await client.query<NotificationRow>(
      `UPDATE public.notifications
       SET read_at = COALESCE(read_at, now())
       WHERE organization_id = $1
         AND user_id = $2
         AND id = $3
       RETURNING ${NOTIFICATION_COLUMNS}`,
      [organizationId, userId, notificationId],
    );
    return res.rows[0] ?? null;
  }

  public async markAllReadForUser(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<number> {
    const res = await client.query(
      `UPDATE public.notifications
       SET read_at = now()
       WHERE organization_id = $1
         AND user_id = $2
         AND read_at IS NULL`,
      [organizationId, userId],
    );
    return res.rowCount ?? 0;
  }

  public async deleteForUser(
    client: PoolClient,
    organizationId: string,
    userId: string,
    notificationId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM public.notifications
       WHERE organization_id = $1
         AND user_id = $2
         AND id = $3`,
      [organizationId, userId, notificationId],
    );
    return (res.rowCount ?? 0) > 0;
  }
}

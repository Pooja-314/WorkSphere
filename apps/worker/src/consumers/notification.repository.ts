import type { PoolClient } from 'pg';

export interface TaskNotificationContext {
  id: string;
  project_id: string;
  title: string;
  assignee_id: string | null;
}

export interface CreateIdempotentNotificationInput {
  organizationId: string;
  recipientUserId: string;
  idempotencyKey: string;
  type: string;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
}

export class WorkerNotificationRepository {
  public async findTaskContext(
    client: PoolClient,
    organizationId: string,
    taskId: string,
  ): Promise<TaskNotificationContext | null> {
    const res = await client.query<TaskNotificationContext>(
      `SELECT id, project_id, title, assignee_id
       FROM public.tasks
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, taskId],
    );
    return res.rows[0] ?? null;
  }

  public async isActiveOrgMember(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<boolean> {
    const res = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.memberships m
         JOIN public.users u ON u.id = m.user_id
         WHERE m.organization_id = $1
           AND m.user_id = $2
           AND u.is_active = true
       ) AS exists`,
      [organizationId, userId],
    );
    return res.rows[0]?.exists === true;
  }

  /**
   * Atomically creates a `public.notifications` row AND its corresponding
   * `public.notification_deliveries` idempotency guard inside a PostgreSQL
   * SAVEPOINT.
   *
   * Under concurrent duplicate deliveries of the exact same
   * `(organizationId, idempotencyKey)`, PostgreSQL serializes on the unique
   * index `notification_deliveries_organization_id_idempotency_key_key`:
   * - Winner commits both `notifications` and `notification_deliveries`.
   * - Loser hits `ON CONFLICT DO NOTHING` (`rowCount === 0`) and executes
   *   `ROLLBACK TO SAVEPOINT sp_idempotent_notify`, removing its tentative
   *   `notifications` row cleanly with zero duplicates and zero errors.
   */
  public async createNotificationIdempotently(
    client: PoolClient,
    input: CreateIdempotentNotificationInput,
  ): Promise<{ created: boolean; notificationId: string | null }> {
    await client.query('SAVEPOINT sp_idempotent_notify');
    try {
      const notifRes = await client.query<{ id: string }>(
        `INSERT INTO public.notifications (
           organization_id, user_id, type, title, body, metadata
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING id`,
        [
          input.organizationId,
          input.recipientUserId,
          input.type,
          input.title,
          input.body,
          JSON.stringify(input.metadata),
        ],
      );
      const notificationId = notifRes.rows[0]?.id;
      if (!notificationId) {
        await client.query('ROLLBACK TO SAVEPOINT sp_idempotent_notify');
        throw new Error('Failed to insert notification');
      }

      const deliveryRes = await client.query<{ id: string }>(
        `INSERT INTO public.notification_deliveries (
           organization_id, notification_id, idempotency_key,
           channel, status, attempts, sent_at, updated_at
         )
         VALUES (
           $1, $2, $3,
           'IN_APP'::public."NotificationChannel",
           'SENT'::public."DeliveryStatus",
           1, now(), now()
         )
         ON CONFLICT (organization_id, idempotency_key) DO NOTHING
         RETURNING id`,
        [input.organizationId, notificationId, input.idempotencyKey],
      );

      if (deliveryRes.rowCount === 0) {
        await client.query('ROLLBACK TO SAVEPOINT sp_idempotent_notify');
        return { created: false, notificationId: null };
      }

      await client.query('RELEASE SAVEPOINT sp_idempotent_notify');
      return { created: true, notificationId };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT sp_idempotent_notify').catch(() => undefined);
      throw error;
    }
  }
}

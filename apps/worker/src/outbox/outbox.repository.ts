import type { PoolClient } from 'pg';

export type OutboxStatus = 'PENDING' | 'PUBLISHED' | 'FAILED';

export interface OutboxEventRow {
  id: string;
  organization_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  correlation_id: string;
  idempotency_key: string;
  status: OutboxStatus;
  attempts: number;
  last_error: string | null;
  published_at: Date | null;
  created_at: Date;
}

export class OutboxRepository {
  /**
   * Claims up to `batchSize` PENDING or retryable FAILED outbox events for the
   * active tenant using `FOR UPDATE SKIP LOCKED`, allowing multiple concurrent
   * relay instances to drain disjoint rows without blocking or duplicating work.
   */
  public async claimPendingEvents(
    client: PoolClient,
    organizationId: string,
    batchSize: number,
    maxAttempts: number,
  ): Promise<OutboxEventRow[]> {
    const result = await client.query<OutboxEventRow>(
      `SELECT id, organization_id, event_type, aggregate_type, aggregate_id,
              payload, correlation_id, idempotency_key, status, attempts,
              last_error, published_at, created_at
       FROM public.outbox_events
       WHERE organization_id = $1
         AND (
           status = 'PENDING'::public."OutboxStatus"
           OR (status = 'FAILED'::public."OutboxStatus" AND attempts < $2)
         )
       ORDER BY created_at ASC, id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $3`,
      [organizationId, maxAttempts, batchSize],
    );
    return result.rows;
  }

  /**
   * Marks an outbox event as terminally PUBLISHED, incrementing `attempts`.
   * Strictly honors `trg_outbox_events_transition` (`PENDING|FAILED -> PUBLISHED`).
   */
  public async markPublished(
    client: PoolClient,
    organizationId: string,
    eventId: string,
  ): Promise<{ id: string; status: OutboxStatus; attempts: number; published_at: Date } | null> {
    const result = await client.query<{
      id: string;
      status: OutboxStatus;
      attempts: number;
      published_at: Date;
    }>(
      `UPDATE public.outbox_events
       SET status = 'PUBLISHED'::public."OutboxStatus",
           attempts = attempts + 1,
           last_error = NULL,
           published_at = now()
       WHERE organization_id = $1
         AND id = $2
         AND status IN ('PENDING'::public."OutboxStatus", 'FAILED'::public."OutboxStatus")
       RETURNING id, status, attempts, published_at`,
      [organizationId, eventId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Records a failed publish attempt (`PENDING|FAILED -> FAILED`), incrementing
   * `attempts` and persisting a sanitized `last_error`.
   */
  public async markFailed(
    client: PoolClient,
    organizationId: string,
    eventId: string,
    lastError: string,
  ): Promise<{ id: string; status: OutboxStatus; attempts: number; last_error: string } | null> {
    const result = await client.query<{
      id: string;
      status: OutboxStatus;
      attempts: number;
      last_error: string;
    }>(
      `UPDATE public.outbox_events
       SET status = 'FAILED'::public."OutboxStatus",
           attempts = attempts + 1,
           last_error = $3
       WHERE organization_id = $1
         AND id = $2
         AND status IN ('PENDING'::public."OutboxStatus", 'FAILED'::public."OutboxStatus")
       RETURNING id, status, attempts, last_error`,
      [organizationId, eventId, lastError],
    );
    return result.rows[0] ?? null;
  }
}

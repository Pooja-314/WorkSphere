import type { PoolClient } from 'pg';
import type { CommentDto, ListCommentsQuery } from './comment.schemas.js';

export interface CommentRow {
  id: string;
  organization_id: string;
  task_id: string;
  author_id: string;
  body: string;
  created_at: Date;
  updated_at: Date;
}

export interface TaskRefRow {
  id: string;
  project_id: string;
  version: number;
}

export function toCommentDto(row: CommentRow): CommentDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    taskId: row.task_id,
    authorId: row.author_id,
    body: row.body,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class CommentRepository {
  public async findTaskRef(
    client: PoolClient,
    organizationId: string,
    taskId: string,
  ): Promise<TaskRefRow | null> {
    const result = await client.query<TaskRefRow>(
      `SELECT id, project_id, version
       FROM public.tasks
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, taskId],
    );
    return result.rows[0] ?? null;
  }

  public async createComment(
    client: PoolClient,
    input: { organizationId: string; taskId: string; authorId: string; body: string },
  ): Promise<CommentRow> {
    const result = await client.query<CommentRow>(
      `INSERT INTO public.comments (organization_id, task_id, author_id, body, updated_at)
       VALUES ($1, $2, $3, $4, now())
       RETURNING id, organization_id, task_id, author_id, body, created_at, updated_at`,
      [input.organizationId, input.taskId, input.authorId, input.body],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create comment');
    }
    return row;
  }

  public async listTaskComments(
    client: PoolClient,
    organizationId: string,
    taskId: string,
    query: ListCommentsQuery,
  ): Promise<{ rows: CommentRow[]; total: number }> {
    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM public.comments
       WHERE organization_id = $1
         AND task_id = $2`,
      [organizationId, taskId],
    );
    const total = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    const rowsRes = await client.query<CommentRow>(
      `SELECT id, organization_id, task_id, author_id, body, created_at, updated_at
       FROM public.comments
       WHERE organization_id = $1
         AND task_id = $2
       ORDER BY created_at ASC, id ASC
       LIMIT $3 OFFSET $4`,
      [organizationId, taskId, query.limit, query.offset],
    );

    return { rows: rowsRes.rows, total };
  }

  public async findCommentById(
    client: PoolClient,
    organizationId: string,
    commentId: string,
  ): Promise<CommentRow | null> {
    const result = await client.query<CommentRow>(
      `SELECT id, organization_id, task_id, author_id, body, created_at, updated_at
       FROM public.comments
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, commentId],
    );
    return result.rows[0] ?? null;
  }

  public async updateCommentBody(
    client: PoolClient,
    organizationId: string,
    commentId: string,
    body: string,
  ): Promise<CommentRow | null> {
    const result = await client.query<CommentRow>(
      `UPDATE public.comments
       SET body = $3, updated_at = now()
       WHERE organization_id = $1
         AND id = $2
       RETURNING id, organization_id, task_id, author_id, body, created_at, updated_at`,
      [organizationId, commentId, body],
    );
    return result.rows[0] ?? null;
  }

  public async deleteCommentById(
    client: PoolClient,
    organizationId: string,
    commentId: string,
  ): Promise<boolean> {
    const result = await client.query(
      `DELETE FROM public.comments
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, commentId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  public async insertTaskActivity(
    client: PoolClient,
    input: {
      organizationId: string;
      taskId: string;
      actorId: string;
      action: string;
      oldValues: Record<string, unknown> | null;
      newValues: Record<string, unknown> | null;
      taskVersion: number;
      requestId: string;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.task_activities (
         organization_id, task_id, actor_id, action,
         old_values, new_values, task_version, request_id
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)`,
      [
        input.organizationId,
        input.taskId,
        input.actorId,
        input.action,
        input.oldValues ? JSON.stringify(input.oldValues) : null,
        input.newValues ? JSON.stringify(input.newValues) : null,
        input.taskVersion,
        input.requestId,
      ],
    );
  }

  public async insertOutboxEvent(
    client: PoolClient,
    input: {
      organizationId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
      correlationId: string;
      idempotencyKey: string;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.outbox_events (
         organization_id, event_type, aggregate_type, aggregate_id,
         payload, correlation_id, idempotency_key, status, attempts
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, 'PENDING', 0)`,
      [
        input.organizationId,
        input.eventType,
        input.aggregateType,
        input.aggregateId,
        JSON.stringify(input.payload),
        input.correlationId,
        input.idempotencyKey,
      ],
    );
  }
}

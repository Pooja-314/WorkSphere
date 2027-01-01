import type { PoolClient } from 'pg';
import type { AttachmentDto, ListAttachmentsQuery } from './attachment.schemas.js';

export interface AttachmentRow {
  id: string;
  organization_id: string;
  task_id: string;
  uploaded_by_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  created_at: Date;
}

export interface TaskRefRow {
  id: string;
  project_id: string;
  version: number;
}

export function toAttachmentDto(row: AttachmentRow): AttachmentDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    taskId: row.task_id,
    uploadedById: row.uploaded_by_id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at.toISOString(),
  };
}

const ATTACHMENT_COLUMNS = `
  id, organization_id, task_id, uploaded_by_id,
  file_name, mime_type, size_bytes, storage_key, created_at
`;

export class AttachmentRepository {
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

  public async projectExistsInOrg(
    client: PoolClient,
    organizationId: string,
    projectId: string,
  ): Promise<boolean> {
    const result = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.projects
         WHERE organization_id = $1
           AND id = $2
       ) AS exists`,
      [organizationId, projectId],
    );
    return result.rows[0]?.exists === true;
  }

  public async createAttachment(
    client: PoolClient,
    input: {
      organizationId: string;
      taskId: string;
      uploadedById: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      storageKey: string;
    },
  ): Promise<AttachmentRow> {
    const result = await client.query<AttachmentRow>(
      `INSERT INTO public.attachments (
         organization_id, task_id, uploaded_by_id,
         file_name, mime_type, size_bytes, storage_key
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${ATTACHMENT_COLUMNS}`,
      [
        input.organizationId,
        input.taskId,
        input.uploadedById,
        input.fileName,
        input.mimeType,
        input.sizeBytes,
        input.storageKey,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create attachment metadata');
    }
    return row;
  }

  public async findAttachmentById(
    client: PoolClient,
    organizationId: string,
    attachmentId: string,
  ): Promise<AttachmentRow | null> {
    const result = await client.query<AttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS}
       FROM public.attachments
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, attachmentId],
    );
    return result.rows[0] ?? null;
  }

  public async listTaskAttachments(
    client: PoolClient,
    organizationId: string,
    taskId: string,
    query: ListAttachmentsQuery,
  ): Promise<{ rows: AttachmentRow[]; total: number }> {
    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM public.attachments
       WHERE organization_id = $1
         AND task_id = $2`,
      [organizationId, taskId],
    );
    const total = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    const rowsRes = await client.query<AttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS}
       FROM public.attachments
       WHERE organization_id = $1
         AND task_id = $2
       ORDER BY created_at DESC, id ASC
       LIMIT $3 OFFSET $4`,
      [organizationId, taskId, query.limit, query.offset],
    );

    return { rows: rowsRes.rows, total };
  }

  public async listProjectAttachments(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    query: ListAttachmentsQuery,
  ): Promise<{ rows: AttachmentRow[]; total: number }> {
    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM public.attachments a
       JOIN public.tasks t
         ON t.organization_id = a.organization_id
        AND t.id = a.task_id
       WHERE a.organization_id = $1
         AND t.project_id = $2`,
      [organizationId, projectId],
    );
    const total = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    const rowsRes = await client.query<AttachmentRow>(
      `SELECT a.id, a.organization_id, a.task_id, a.uploaded_by_id,
              a.file_name, a.mime_type, a.size_bytes, a.storage_key, a.created_at
       FROM public.attachments a
       JOIN public.tasks t
         ON t.organization_id = a.organization_id
        AND t.id = a.task_id
       WHERE a.organization_id = $1
         AND t.project_id = $2
       ORDER BY a.created_at DESC, a.id ASC
       LIMIT $3 OFFSET $4`,
      [organizationId, projectId, query.limit, query.offset],
    );

    return { rows: rowsRes.rows, total };
  }

  public async listOrgStorageKeys(
    client: PoolClient,
    organizationId: string,
  ): Promise<Set<string>> {
    const result = await client.query<{ storage_key: string }>(
      `SELECT storage_key
       FROM public.attachments
       WHERE organization_id = $1`,
      [organizationId],
    );
    return new Set(result.rows.map((r) => r.storage_key));
  }

  public async deleteAttachmentById(
    client: PoolClient,
    organizationId: string,
    attachmentId: string,
  ): Promise<boolean> {
    const result = await client.query(
      `DELETE FROM public.attachments
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, attachmentId],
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

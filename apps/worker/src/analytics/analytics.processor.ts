import { Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { WorkerDbClient } from '../db/workerDb.js';
import {
  buildRedisConnectionOptions,
  QUEUE_NAMES,
  type AnalyticsJobPayload,
} from '../queues/bullmq.js';
import type { RealtimeEventPublisher } from '../consumers/domainEvent.consumer.js';

export interface TenantAnalyticsSnapshot {
  organizationId: string;
  computedAt: string;
  triggeredBy: string;
  totalProjects: number;
  totalTasks: number;
  completedTasks: number;
  inProgressTasks: number;
  blockedTasks: number;
  overdueTasks: number;
  completionRatePct: number;
}

export interface AnalyticsRefreshProcessorOptions {
  redisUrl?: string;
  redisKeyPrefix?: string;
  snapshotTtlSeconds?: number;
  realtimePublisher?: RealtimeEventPublisher;
}

interface TaskCountsRow {
  total_tasks: string;
  completed_tasks: string;
  in_progress_tasks: string;
  blocked_tasks: string;
  overdue_tasks: string;
}

interface ProjectCountRow {
  total_projects: string;
}

export function analyticsSnapshotRedisKey(organizationId: string, prefix = 'worksphere'): string {
  return `${prefix}:analytics:snapshot:${organizationId}`;
}

/**
 * Tenant-scoped background analytics aggregation processor (A07).
 *
 * Runs strictly inside `db.withTenantTx(organizationId)` (`worksphere_app` +
 * transaction-local `app.current_org_id` under FORCE RLS), computes tenant
 * summary metrics, stores a bounded-TTL snapshot in Redis, and emits an
 * `analytics.refreshed` real-time event on the tenant channel.
 */
export class AnalyticsRefreshProcessor {
  private readonly redisClient: Redis | null;
  private readonly redisKeyPrefix: string;
  private readonly snapshotTtlSeconds: number;
  private readonly realtimePublisher?: RealtimeEventPublisher;

  constructor(
    private readonly db: WorkerDbClient,
    private readonly logger?: Logger,
    options: AnalyticsRefreshProcessorOptions = {},
  ) {
    this.redisKeyPrefix = options.redisKeyPrefix ?? 'worksphere';
    this.snapshotTtlSeconds = options.snapshotTtlSeconds ?? 300;
    this.realtimePublisher = options.realtimePublisher;
    this.redisClient = options.redisUrl
      ? new Redis(options.redisUrl, {
          maxRetriesPerRequest: 1,
          enableReadyCheck: true,
          lazyConnect: true,
        })
      : null;
  }

  public async process(payload: AnalyticsJobPayload): Promise<TenantAnalyticsSnapshot> {
    const { organizationId, triggeredBy } = payload;

    const counts = await this.db.withTenantTx(organizationId, async (client) => {
      const [taskRes, projectRes] = await Promise.all([
        client.query<TaskCountsRow>(
          `SELECT
             COUNT(*)::text AS total_tasks,
             COUNT(*) FILTER (WHERE status = 'DONE')::text AS completed_tasks,
             COUNT(*) FILTER (WHERE status = 'IN_PROGRESS')::text AS in_progress_tasks,
             COUNT(*) FILTER (WHERE status = 'BLOCKED')::text AS blocked_tasks,
             COUNT(*) FILTER (
               WHERE status <> 'DONE' AND due_date IS NOT NULL AND due_date < NOW()
             )::text AS overdue_tasks
           FROM public.tasks
           WHERE organization_id = $1`,
          [organizationId],
        ),
        client.query<ProjectCountRow>(
          `SELECT COUNT(*)::text AS total_projects
           FROM public.projects
           WHERE organization_id = $1`,
          [organizationId],
        ),
      ]);

      return {
        taskRow: taskRes.rows[0],
        projectRow: projectRes.rows[0],
      };
    });

    const totalTasks = Number.parseInt(counts.taskRow?.total_tasks ?? '0', 10);
    const completedTasks = Number.parseInt(counts.taskRow?.completed_tasks ?? '0', 10);
    const inProgressTasks = Number.parseInt(counts.taskRow?.in_progress_tasks ?? '0', 10);
    const blockedTasks = Number.parseInt(counts.taskRow?.blocked_tasks ?? '0', 10);
    const overdueTasks = Number.parseInt(counts.taskRow?.overdue_tasks ?? '0', 10);
    const totalProjects = Number.parseInt(counts.projectRow?.total_projects ?? '0', 10);
    const completionRatePct =
      totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 10_000) / 100 : 0;

    const snapshot: TenantAnalyticsSnapshot = {
      organizationId,
      computedAt: new Date().toISOString(),
      triggeredBy,
      totalProjects,
      totalTasks,
      completedTasks,
      inProgressTasks,
      blockedTasks,
      overdueTasks,
      completionRatePct,
    };

    if (this.redisClient) {
      try {
        if (this.redisClient.status === 'wait') {
          await this.redisClient.connect();
        }
        const key = analyticsSnapshotRedisKey(organizationId, this.redisKeyPrefix);
        await this.redisClient.set(key, JSON.stringify(snapshot), 'EX', this.snapshotTtlSeconds);
      } catch (error) {
        this.logger?.warn({ error, organizationId }, 'Failed to cache analytics snapshot in Redis');
      }
    }

    if (this.realtimePublisher) {
      await this.realtimePublisher.publish({
        eventId: `analytics_refreshed_${payload.idempotencyKey}`,
        organizationId,
        eventType: 'analytics.refreshed',
        entityType: 'organization',
        entityId: organizationId,
        occurredAt: snapshot.computedAt,
      });
    }

    return snapshot;
  }

  public async close(): Promise<void> {
    if (this.redisClient) {
      await this.redisClient.quit().catch(() => {
        this.redisClient?.disconnect();
      });
    }
  }
}

export interface CreateAnalyticsWorkerOptions {
  redisUrl: string;
  queuePrefix: string;
  processor: AnalyticsRefreshProcessor;
  concurrency?: number;
  logger?: Logger;
}

export function createAnalyticsWorker(
  options: CreateAnalyticsWorkerOptions,
): Worker<AnalyticsJobPayload, TenantAnalyticsSnapshot> {
  const connection = buildRedisConnectionOptions(options.redisUrl);

  const worker = new Worker<AnalyticsJobPayload, TenantAnalyticsSnapshot>(
    QUEUE_NAMES.ANALYTICS,
    async (job: Job<AnalyticsJobPayload>) => options.processor.process(job.data),
    {
      connection,
      prefix: options.queuePrefix,
      concurrency: options.concurrency ?? 3,
    },
  );

  worker.on('failed', (job, error) => {
    options.logger?.error(
      {
        jobId: job?.id,
        organizationId: job?.data?.organizationId,
        attemptsMade: job?.attemptsMade,
        error: error.message,
      },
      'Analytics refresh job failed',
    );
  });

  return worker;
}

import type { Logger } from 'pino';
import { Redis } from 'ioredis';
import type { WorkerDbClient } from '../db/workerDb.js';
import { WorkerNotificationRepository } from '../consumers/notification.repository.js';

export interface DueReminderScannerOptions {
  intervalMs: number;
  orgLimit: number;
  now?: () => Date;
  discoverOrgIds?: () => Promise<string[]>;
  redisUrl?: string;
  redisKeyPrefix?: string;
}

export interface DueReminderScanStats {
  orgsDiscovered: number;
  tasksScanned: number;
  eventsEmitted: number;
  notificationsCreated: number;
  duplicatesSkipped: number;
}

interface DueSoonTaskRow {
  id: string;
  project_id: string;
  title: string;
  status: string;
  priority: string;
  assignee_id: string | null;
  due_date: Date;
}

const MAX_REGISTERED_ORGS = 500;

function formatUtcDateKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function buildDueSoonIdempotencyKey(
  organizationId: string,
  taskId: string,
  utcDateKey: string,
): string {
  return `task.due_soon:${organizationId}:${taskId}:${utcDateKey}`;
}

/**
 * Periodically scans active organizations for open (non-DONE) tasks due within
 * the next 24 hours (`due_date > NOW() AND due_date <= NOW() + INTERVAL '24 hours'`)
 * strictly inside `db.withTenantTx(orgId)` (`worksphere_app` + transaction-local
 * `app.current_org_id` under FORCE RLS).
 *
 * Emits idempotent `task.due_soon` outbox events AND in-app `TASK_DUE_SOON`
 * notifications keyed by the daily UTC idempotency key:
 *   `task.due_soon:<orgId>:<taskId>:<YYYY-MM-DD>`
 * guaranteeing zero duplicate reminders across repeated scans on the same UTC day
 * with zero database schema or migration changes.
 */
export class DueReminderScanner {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<DueReminderScanStats> | null = null;
  private readonly now: () => Date;
  private readonly notificationRepo: WorkerNotificationRepository;
  private readonly registeredOrgIds = new Set<string>();
  private readonly redisClient: Redis | null;
  private readonly redisOrgSetKey: string;

  constructor(
    private readonly db: WorkerDbClient,
    private readonly options: DueReminderScannerOptions,
    private readonly logger?: Logger,
    notificationRepo?: WorkerNotificationRepository,
  ) {
    this.now = options.now ?? (() => new Date());
    this.notificationRepo = notificationRepo ?? new WorkerNotificationRepository();
    const prefix = options.redisKeyPrefix ?? 'worksphere';
    this.redisOrgSetKey = `${prefix}:reminders:orgs`;
    this.redisClient = options.redisUrl
      ? new Redis(options.redisUrl, {
          maxRetriesPerRequest: 1,
          enableReadyCheck: true,
          lazyConnect: true,
        })
      : null;
  }

  public registerOrganization(organizationId: string): void {
    if (!organizationId) {
      return;
    }
    this.registeredOrgIds.add(organizationId);
    if (this.registeredOrgIds.size > MAX_REGISTERED_ORGS) {
      const oldest = this.registeredOrgIds.values().next().value;
      if (oldest !== undefined) {
        this.registeredOrgIds.delete(oldest);
      }
    }
    if (this.redisClient) {
      void this.persistOrgToRedis(organizationId);
    }
  }

  public async persistOrgToRedis(organizationId: string): Promise<void> {
    if (!this.redisClient || !organizationId) {
      return;
    }
    try {
      if (this.redisClient.status === 'wait') {
        await this.redisClient.connect();
      }
      await this.redisClient.sadd(this.redisOrgSetKey, organizationId);
    } catch (error) {
      this.logger?.warn({ error, organizationId }, 'Failed to persist reminder orgId to Redis');
    }
  }

  private async listPersistedOrgIds(): Promise<string[]> {
    if (!this.redisClient) {
      return [];
    }
    try {
      if (this.redisClient.status === 'wait') {
        await this.redisClient.connect();
      }
      return await this.redisClient.smembers(this.redisOrgSetKey);
    } catch (error) {
      this.logger?.warn({ error }, 'Failed to read persisted reminder orgIds from Redis');
      return [];
    }
  }

  public start(): void {
    this.stopped = false;
    this.scheduleNext(0);
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
    if (this.redisClient) {
      await this.redisClient.quit().catch(() => {
        this.redisClient?.disconnect();
      });
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.runOnce()
        .catch((error) => {
          this.logger?.error({ error }, 'Due-soon task reminder scanner cycle failed');
          return {
            orgsDiscovered: 0,
            tasksScanned: 0,
            eventsEmitted: 0,
            notificationsCreated: 0,
            duplicatesSkipped: 0,
          };
        })
        .finally(() => {
          this.inFlight = null;
          this.scheduleNext(this.options.intervalMs);
        });
    }, delayMs);
    this.timer.unref();
  }

  private async resolveTargetOrgIds(explicitOrgIds?: string[]): Promise<string[]> {
    if (explicitOrgIds) {
      return [...new Set(explicitOrgIds)].slice(0, this.options.orgLimit);
    }
    if (this.options.discoverOrgIds) {
      const discovered = await this.options.discoverOrgIds();
      return [...new Set(discovered)].slice(0, this.options.orgLimit);
    }

    const [pendingOutboxOrgs, overdueTaskOrgs, persistedOrgs] = await Promise.all([
      this.db.listPendingOutboxOrgIds(this.options.orgLimit, 100),
      this.db.listOverdueTaskOrgIds(this.options.orgLimit),
      this.listPersistedOrgIds(),
    ]);

    const merged = new Set<string>([
      ...this.registeredOrgIds,
      ...persistedOrgs,
      ...pendingOutboxOrgs,
      ...overdueTaskOrgs,
    ]);
    return [...merged].slice(0, this.options.orgLimit);
  }

  public async runOnce(explicitOrgIds?: string[]): Promise<DueReminderScanStats> {
    const stats: DueReminderScanStats = {
      orgsDiscovered: 0,
      tasksScanned: 0,
      eventsEmitted: 0,
      notificationsCreated: 0,
      duplicatesSkipped: 0,
    };

    const orgIds = await this.resolveTargetOrgIds(explicitOrgIds);
    stats.orgsDiscovered = orgIds.length;

    const utcDateKey = formatUtcDateKey(this.now());

    for (const orgId of orgIds) {
      const orgResult = await this.db.withTenantTx(orgId, async (client) => {
        const dueSoonTasks = await client.query<DueSoonTaskRow>(
          `SELECT id, project_id, title, status, priority, assignee_id, due_date
           FROM public.tasks
           WHERE organization_id = $1
             AND due_date IS NOT NULL
             AND due_date > NOW()
             AND due_date <= NOW() + INTERVAL '24 hours'
             AND status <> 'DONE'::public."TaskStatus"
           ORDER BY due_date ASC
           LIMIT 200`,
          [orgId],
        );

        let emitted = 0;
        let notificationsCreated = 0;
        let duplicates = 0;

        for (const task of dueSoonTasks.rows) {
          const idempotencyKey = buildDueSoonIdempotencyKey(orgId, task.id, utcDateKey);
          const correlationId = `due-reminder-scan:${utcDateKey}`;
          const payload = {
            organizationId: orgId,
            taskId: task.id,
            projectId: task.project_id,
            title: task.title,
            status: task.status,
            priority: task.priority,
            assigneeId: task.assignee_id,
            dueDate: task.due_date.toISOString(),
            scanDateUtc: utcDateKey,
          };

          const ins = await client.query(
            `INSERT INTO public.outbox_events (
               organization_id, event_type, aggregate_type, aggregate_id,
               payload, correlation_id, idempotency_key, status, attempts
             )
             VALUES ($1, 'task.due_soon', 'task', $2, $3::jsonb, $4, $5, 'PENDING', 0)
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING id`,
            [orgId, task.id, JSON.stringify(payload), correlationId, idempotencyKey],
          );

          if (ins.rowCount === 1) {
            emitted += 1;
          } else {
            duplicates += 1;
          }

          if (task.assignee_id) {
            const isActive = await this.notificationRepo.isActiveOrgMember(
              client,
              orgId,
              task.assignee_id,
            );
            if (isActive) {
              const notif = await this.notificationRepo.createNotificationIdempotently(client, {
                organizationId: orgId,
                recipientUserId: task.assignee_id,
                idempotencyKey,
                type: 'TASK_DUE_SOON',
                title: 'Task due within 24 hours',
                body: `Task "${task.title}" is due soon.`,
                metadata: {
                  taskId: task.id,
                  projectId: task.project_id,
                  dueDate: task.due_date.toISOString(),
                  scanDateUtc: utcDateKey,
                  eventType: 'task.due_soon',
                },
              });
              if (notif.created) {
                notificationsCreated += 1;
              }
            }
          }
        }

        return {
          scanned: dueSoonTasks.rows.length,
          emitted,
          notificationsCreated,
          duplicates,
        };
      });

      stats.tasksScanned += orgResult.scanned;
      stats.eventsEmitted += orgResult.emitted;
      stats.notificationsCreated += orgResult.notificationsCreated;
      stats.duplicatesSkipped += orgResult.duplicates;
    }

    if (stats.eventsEmitted > 0 || stats.notificationsCreated > 0) {
      this.logger?.info(stats, 'Due-soon task reminder scan emitted task.due_soon reminders');
    }

    return stats;
  }
}

import type { Logger } from 'pino';
import type { WorkerDbClient } from '../db/workerDb.js';

export interface OverdueScannerOptions {
  intervalMs: number;
  orgLimit: number;
  now?: () => Date;
}

export interface OverdueScanStats {
  orgsDiscovered: number;
  tasksScanned: number;
  eventsEmitted: number;
  duplicatesSkipped: number;
}

interface OverdueTaskRow {
  id: string;
  project_id: string;
  title: string;
  status: string;
  priority: string;
  assignee_id: string | null;
  due_date: Date;
}

function formatUtcDateKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Periodically discovers organizations with overdue non-DONE tasks via the
 * audited `private.tasks_list_overdue_org_ids(limit)` SECURITY DEFINER function,
 * then processes each tenant strictly inside `db.withTenantTx(orgId)` (FORCE RLS)
 * and inserts `task.overdue` outbox events with deterministic daily UTC keys:
 *   `task.overdue:<orgId>:<taskId>:<YYYY-MM-DD>`
 * `ON CONFLICT (idempotency_key) DO NOTHING` prevents duplicate events across
 * repeated scans on the same UTC day.
 */
export class OverdueTaskScanner {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<OverdueScanStats> | null = null;
  private readonly now: () => Date;

  constructor(
    private readonly db: WorkerDbClient,
    private readonly options: OverdueScannerOptions,
    private readonly logger?: Logger,
  ) {
    this.now = options.now ?? (() => new Date());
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
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.runOnce()
        .catch((error) => {
          this.logger?.error({ error }, 'Overdue task scanner cycle failed');
          return {
            orgsDiscovered: 0,
            tasksScanned: 0,
            eventsEmitted: 0,
            duplicatesSkipped: 0,
          };
        })
        .finally(() => {
          this.inFlight = null;
          this.scheduleNext(this.options.intervalMs);
        });
    }, delayMs);
  }

  public async runOnce(): Promise<OverdueScanStats> {
    const stats: OverdueScanStats = {
      orgsDiscovered: 0,
      tasksScanned: 0,
      eventsEmitted: 0,
      duplicatesSkipped: 0,
    };

    const orgIds = await this.db.listOverdueTaskOrgIds(this.options.orgLimit);
    stats.orgsDiscovered = orgIds.length;

    const utcDateKey = formatUtcDateKey(this.now());

    for (const orgId of orgIds) {
      const orgResult = await this.db.withTenantTx(orgId, async (client) => {
        const overdueTasks = await client.query<OverdueTaskRow>(
          `SELECT id, project_id, title, status, priority, assignee_id, due_date
           FROM public.tasks
           WHERE organization_id = $1
             AND due_date IS NOT NULL
             AND due_date < now()
             AND status <> 'DONE'::public."TaskStatus"
           ORDER BY due_date ASC
           LIMIT 200`,
          [orgId],
        );

        let emitted = 0;
        let duplicates = 0;

        for (const task of overdueTasks.rows) {
          const idempotencyKey = `task.overdue:${orgId}:${task.id}:${utcDateKey}`;
          const correlationId = `overdue-scan:${utcDateKey}`;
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
             VALUES ($1, 'task.overdue', 'task', $2, $3::jsonb, $4, $5, 'PENDING', 0)
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING id`,
            [orgId, task.id, JSON.stringify(payload), correlationId, idempotencyKey],
          );

          if (ins.rowCount === 1) {
            emitted += 1;
          } else {
            duplicates += 1;
          }
        }

        return { scanned: overdueTasks.rows.length, emitted, duplicates };
      });

      stats.tasksScanned += orgResult.scanned;
      stats.eventsEmitted += orgResult.emitted;
      stats.duplicatesSkipped += orgResult.duplicates;
    }

    if (stats.eventsEmitted > 0) {
      this.logger?.info(stats, 'Overdue task scan emitted task.overdue events');
    }

    return stats;
  }
}

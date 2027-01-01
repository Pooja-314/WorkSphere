import type { Logger } from 'pino';
import type { WorkerDbClient } from '../db/workerDb.js';
import type { OutboxJobPayload, OutboxQueuePublisher } from '../queues/bullmq.js';
import { OutboxRepository, type OutboxEventRow } from './outbox.repository.js';

export interface OutboxRelayOptions {
  pollIntervalMs: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  orgDiscoveryLimit: number;
  batchSize: number;
  maxAttempts: number;
  /**
   * Optional clock provider (defaults to `Date.now`) enabling deterministic
   * backoff verification in integration tests without sleeping wall-clock time.
   */
  now?: () => number;
  /**
   * Optional hook invoked immediately after a job is enqueued to Redis and
   * BEFORE the PostgreSQL status update commits. Used by crash-recovery tests
   * to simulate process failure in the post-enqueue / pre-commit window.
   */
  onAfterEnqueue?: (event: OutboxJobPayload) => Promise<void> | void;
}

export interface OutboxRelayRunStats {
  orgsScanned: number;
  claimed: number;
  published: number;
  failed: number;
  deadLettered: number;
  backedOff: boolean;
}

/**
 * Pure exponential backoff calculation capped at `maxMs`:
 *   attempt 1 -> baseMs
 *   attempt 2 -> 2 * baseMs
 *   attempt 3 -> 4 * baseMs
 *   ... capped at maxMs
 */
export function computeBackoffDelayMs(
  consecutiveFailures: number,
  baseMs: number,
  maxMs: number,
): number {
  if (consecutiveFailures <= 0) {
    return 0;
  }
  const safeBase = Math.max(1, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  const exponent = Math.min(consecutiveFailures - 1, 20);
  return Math.min(safeMax, safeBase * 2 ** exponent);
}

const TRANSIENT_INFRA_ERROR_PATTERN =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EPIPE|Connection is closed|READONLY|LOADING|max retries per request|timeout|terminating connection|too many clients/i;

export function isTransientInfraError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_INFRA_ERROR_PATTERN.test(message);
}

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[REDACTED_DB_URL]')
    .replace(/rediss?:\/\/[^\s]+/gi, '[REDACTED_REDIS_URL]')
    .slice(0, 500);
}

function toJobPayload(row: OutboxEventRow): OutboxJobPayload {
  return {
    outboxEventId: row.id,
    organizationId: row.organization_id,
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    payload: row.payload,
    correlationId: row.correlation_id,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at.toISOString(),
  };
}

export class OutboxRelay {
  private readonly repo: OutboxRepository;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;

  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<OutboxRelayRunStats> | null = null;
  private consecutiveInfraFailures = 0;
  private nextRetryAtMs = 0;

  constructor(
    private readonly db: WorkerDbClient,
    private readonly publisher: OutboxQueuePublisher,
    private readonly options: OutboxRelayOptions,
    private readonly logger?: Logger,
    repo?: OutboxRepository,
  ) {
    this.repo = repo ?? new OutboxRepository();
    this.backoffBaseMs = options.backoffBaseMs ?? 2000;
    this.backoffMaxMs = options.backoffMaxMs ?? 30_000;
    this.now = options.now ?? (() => Date.now());
  }

  public getBackoffState(): { consecutiveInfraFailures: number; nextRetryAtMs: number } {
    return {
      consecutiveInfraFailures: this.consecutiveInfraFailures,
      nextRetryAtMs: this.nextRetryAtMs,
    };
  }

  private recordInfraBackoff(reason: string): void {
    this.consecutiveInfraFailures += 1;
    const delayMs = computeBackoffDelayMs(
      this.consecutiveInfraFailures,
      this.backoffBaseMs,
      this.backoffMaxMs,
    );
    this.nextRetryAtMs = this.now() + delayMs;
    this.logger?.warn(
      {
        consecutiveInfraFailures: this.consecutiveInfraFailures,
        backoffDelayMs: delayMs,
        reason,
      },
      'Transient infrastructure failure detected; backing off outbox relay',
    );
  }

  private resetInfraBackoff(): void {
    if (this.consecutiveInfraFailures > 0 || this.nextRetryAtMs > 0) {
      this.consecutiveInfraFailures = 0;
      this.nextRetryAtMs = 0;
    }
  }

  /**
   * Executes a single relay cycle:
   *  1. Respects active exponential backoff window on transient PG/Redis outages
   *     so a brief outage cannot burn all retry attempts in seconds.
   *  2. Discovers distinct organization IDs with pending/retryable outbox rows
   *     via `private.outbox_list_pending_org_ids`.
   *  3. Opens a tenant-scoped transaction (`withTenantTx`) per organization.
   *  4. Claims rows via `FOR UPDATE SKIP LOCKED`, enqueues with deterministic
   *     SHA-256 BullMQ job IDs, and updates PostgreSQL status (`PUBLISHED` or
   *     `FAILED`, routing exhausted events to the dead-letter queue).
   */
  public async runOnce(): Promise<OutboxRelayRunStats> {
    const stats: OutboxRelayRunStats = {
      orgsScanned: 0,
      claimed: 0,
      published: 0,
      failed: 0,
      deadLettered: 0,
      backedOff: false,
    };

    if (this.nextRetryAtMs > this.now()) {
      stats.backedOff = true;
      return stats;
    }

    let orgIds: string[];
    try {
      orgIds = await this.db.listPendingOutboxOrgIds(
        this.options.orgDiscoveryLimit,
        this.options.maxAttempts,
      );
    } catch (err) {
      if (isTransientInfraError(err)) {
        this.recordInfraBackoff(sanitizeErrorMessage(err));
        stats.backedOff = true;
        return stats;
      }
      throw err;
    }

    stats.orgsScanned = orgIds.length;

    for (const orgId of orgIds) {
      if (this.stopped || this.nextRetryAtMs > this.now()) {
        break;
      }

      const orgStats = await this.drainOrganization(orgId);
      stats.claimed += orgStats.claimed;
      stats.published += orgStats.published;
      stats.failed += orgStats.failed;
      stats.deadLettered += orgStats.deadLettered;
      if (orgStats.infraError) {
        stats.backedOff = true;
        break;
      }
    }

    if (stats.published > 0 && !stats.backedOff) {
      this.resetInfraBackoff();
    }

    return stats;
  }

  private async drainOrganization(
    organizationId: string,
  ): Promise<Omit<OutboxRelayRunStats, 'orgsScanned' | 'backedOff'> & { infraError: boolean }> {
    const counts = { claimed: 0, published: 0, failed: 0, deadLettered: 0, infraError: false };

    // Each claimed batch is processed inside a tenant-scoped transaction so
    // FOR UPDATE SKIP LOCKED row locks remain held until status updates commit.
    const exhaustedForDlq: Array<{ job: OutboxJobPayload; attempts: number; lastError: string }> =
      [];

    try {
      await this.db.withTenantTx(organizationId, async (client) => {
        const rows = await this.repo.claimPendingEvents(
          client,
          organizationId,
          this.options.batchSize,
          this.options.maxAttempts,
        );
        counts.claimed = rows.length;

        for (const row of rows) {
          const jobPayload = toJobPayload(row);
          try {
            await this.publisher.publishDomainEvent(jobPayload);
            if (this.options.onAfterEnqueue) {
              await this.options.onAfterEnqueue(jobPayload);
            }
            await this.repo.markPublished(client, organizationId, row.id);
            counts.published++;
          } catch (err) {
            // If the crash-simulation hook threw AFTER enqueue, rethrow so the
            // entire transaction rolls back (leaving the row PENDING in PostgreSQL).
            if (err instanceof SimulatedCrashError) {
              throw err;
            }

            const safeErr = sanitizeErrorMessage(err);
            const updated = await this.repo.markFailed(client, organizationId, row.id, safeErr);
            counts.failed++;

            this.logger?.warn(
              {
                organizationId,
                outboxEventId: row.id,
                eventType: row.event_type,
                correlationId: row.correlation_id,
                attempts: updated?.attempts ?? row.attempts + 1,
                error: safeErr,
              },
              'Failed to publish outbox event to BullMQ',
            );

            if (updated && updated.attempts >= this.options.maxAttempts) {
              exhaustedForDlq.push({
                job: jobPayload,
                attempts: updated.attempts,
                lastError: safeErr,
              });
            }

            // If Redis/infrastructure is transiently unreachable, back off immediately
            // rather than burning attempts on remaining rows in the same batch.
            if (isTransientInfraError(err)) {
              this.recordInfraBackoff(safeErr);
              counts.infraError = true;
              break;
            }
          }
        }
      });
    } catch (err) {
      if (err instanceof SimulatedCrashError) {
        throw err;
      }
      if (isTransientInfraError(err)) {
        this.recordInfraBackoff(sanitizeErrorMessage(err));
        counts.infraError = true;
        return counts;
      }
      throw err;
    }

    // Best-effort DLQ routing after PostgreSQL commit so Redis outages never
    // roll back the FAILED status / attempts increment.
    for (const item of exhaustedForDlq) {
      try {
        await this.publisher.publishDeadLetter({
          ...item.job,
          attempts: item.attempts,
          lastError: item.lastError,
          deadLetteredAt: new Date().toISOString(),
        });
        counts.deadLettered++;
      } catch (dlqErr) {
        this.logger?.error(
          {
            organizationId,
            outboxEventId: item.job.outboxEventId,
            error: sanitizeErrorMessage(dlqErr),
          },
          'Failed to publish exhausted outbox event to DLQ',
        );
      }
    }

    return counts;
  }

  public start(): void {
    this.stopped = false;
    const scheduleNext = (): void => {
      if (this.stopped) {
        return;
      }
      const remainingBackoffMs = Math.max(0, this.nextRetryAtMs - this.now());
      const delayMs = Math.max(this.options.pollIntervalMs, remainingBackoffMs);
      this.timer = setTimeout(() => {
        this.inFlight = this.runOnce()
          .catch((error) => {
            this.logger?.error(
              { error: sanitizeErrorMessage(error) },
              'Outbox relay poll cycle failed',
            );
            return {
              orgsScanned: 0,
              claimed: 0,
              published: 0,
              failed: 0,
              deadLettered: 0,
              backedOff: false,
            };
          })
          .finally(() => {
            this.inFlight = null;
            scheduleNext();
          });
      }, delayMs);
      this.timer.unref?.();
    };
    scheduleNext();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
  }
}

/**
 * Sentinel error used exclusively by crash-recovery tests to abort the relay
 * transaction after Redis enqueue and before PostgreSQL COMMIT.
 */
export class SimulatedCrashError extends Error {
  constructor(message = 'Simulated relay crash between Redis enqueue and PostgreSQL commit') {
    super(message);
    this.name = 'SimulatedCrashError';
  }
}

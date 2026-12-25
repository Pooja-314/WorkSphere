import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import { parseWorkerEnv } from './config/env.js';
import { createWorkerLogger } from './lib/logger.js';
import { WorkerDbClient } from './db/workerDb.js';
import { createWorkerQueues } from './queues/bullmq.js';
import { OutboxRelay } from './outbox/outbox.relay.js';
import {
  createDomainEventWorker,
  DomainEventProcessor,
  RedisRealtimeEventPublisher,
} from './consumers/domainEvent.consumer.js';
import { createWorkerMailer } from './workflows/workflow.mailer.js';
import { createWorkflowWorker, WorkflowProcessor } from './workflows/workflow.processor.js';
import {
  createWebhookWorker,
  resolveWorkerWebhookKeyring,
  WebhookProcessor,
} from './webhooks/webhook.processor.js';
import { OverdueTaskScanner } from './webhooks/overdue.scanner.js';
import { DueReminderScanner } from './reminders/dueReminder.scanner.js';
import {
  AnalyticsRefreshProcessor,
  createAnalyticsWorker,
} from './analytics/analytics.processor.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

async function main(): Promise<void> {
  const env = parseWorkerEnv(process.env);
  const logger = createWorkerLogger(env.LOG_LEVEL, env.NODE_ENV);

  const db = new WorkerDbClient(env.DATABASE_URL);
  const queues = createWorkerQueues(env.REDIS_URL, env.BULLMQ_QUEUE_PREFIX);

  await db.ping();
  await queues.ping();

  const relay = new OutboxRelay(
    db,
    queues,
    {
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      backoffBaseMs: env.OUTBOX_BACKOFF_BASE_MS,
      backoffMaxMs: env.OUTBOX_BACKOFF_MAX_MS,
      orgDiscoveryLimit: env.OUTBOX_ORG_DISCOVERY_LIMIT,
      batchSize: env.OUTBOX_BATCH_SIZE,
      maxAttempts: env.OUTBOX_MAX_ATTEMPTS,
    },
    logger,
  );

  const realtimePublisher = new RedisRealtimeEventPublisher(env.REDIS_URL, logger);
  const processor = new DomainEventProcessor(db, logger, undefined, realtimePublisher);
  const consumer = createDomainEventWorker({
    redisUrl: env.REDIS_URL,
    queuePrefix: env.BULLMQ_QUEUE_PREFIX,
    processor,
    dlqPublisher: queues,
    logger,
  });

  const mailer = createWorkerMailer(env);
  const workflowProcessor = new WorkflowProcessor(db, mailer, logger, undefined, undefined, {
    timeoutMs: env.WEBHOOK_DELIVERY_TIMEOUT_MS,
  });
  const workflowWorker = createWorkflowWorker({
    redisUrl: env.REDIS_URL,
    queuePrefix: env.BULLMQ_QUEUE_PREFIX,
    processor: workflowProcessor,
    dlqPublisher: queues,
    logger,
  });

  const webhookKeyring = resolveWorkerWebhookKeyring(env);
  const webhookProcessor = new WebhookProcessor(
    db,
    queues,
    {
      keyring: webhookKeyring,
      timeoutMs: env.WEBHOOK_DELIVERY_TIMEOUT_MS,
      maxAttempts: env.WEBHOOK_MAX_ATTEMPTS,
      backoffBaseMs: env.WEBHOOK_BACKOFF_BASE_MS,
    },
    logger,
  );
  const webhookWorker = createWebhookWorker({
    redisUrl: env.REDIS_URL,
    queuePrefix: env.BULLMQ_QUEUE_PREFIX,
    processor: webhookProcessor,
    logger,
  });

  const overdueScanner = new OverdueTaskScanner(
    db,
    {
      intervalMs: env.OVERDUE_SCAN_INTERVAL_MS,
      orgLimit: env.OVERDUE_SCAN_ORG_LIMIT,
    },
    logger,
  );

  const dueReminderScanner = new DueReminderScanner(
    db,
    {
      intervalMs: env.OVERDUE_SCAN_INTERVAL_MS,
      orgLimit: env.OVERDUE_SCAN_ORG_LIMIT,
      redisUrl: env.REDIS_URL,
      redisKeyPrefix: env.BULLMQ_QUEUE_PREFIX,
    },
    logger,
  );

  const analyticsProcessor = new AnalyticsRefreshProcessor(db, logger, {
    redisUrl: env.REDIS_URL,
    redisKeyPrefix: env.BULLMQ_QUEUE_PREFIX,
    realtimePublisher,
  });
  const analyticsWorker = createAnalyticsWorker({
    redisUrl: env.REDIS_URL,
    queuePrefix: env.BULLMQ_QUEUE_PREFIX,
    processor: analyticsProcessor,
    logger,
  });

  consumer.on('completed', (job) => {
    if (job?.data?.organizationId) {
      dueReminderScanner.registerOrganization(job.data.organizationId);
    }
  });

  let healthServer: http.Server | null = null;
  if (env.WORKER_HEALTH_PORT !== undefined) {
    healthServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'worksphere-worker' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    });
    await new Promise<void>((resolve, reject) => {
      healthServer!.once('error', reject);
      healthServer!.listen(env.WORKER_HEALTH_PORT, '0.0.0.0', () => {
        healthServer!.off('error', reject);
        resolve();
      });
    });
    logger.info({ port: env.WORKER_HEALTH_PORT }, 'WorkSphere worker health endpoint listening');
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down WorkSphere worker gracefully');
    try {
      if (healthServer) {
        await new Promise<void>((resolve) => healthServer!.close(() => resolve()));
      }
      await dueReminderScanner.stop();
      await overdueScanner.stop();
      await analyticsWorker.close();
      await analyticsProcessor.close();
      await consumer.close();
      await workflowWorker.close();
      await webhookWorker.close();
      await relay.stop();
      await realtimePublisher.close();
      await queues.close();
      await db.close();
      logger.info('WorkSphere worker shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error({ error }, 'Error during worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  relay.start();
  overdueScanner.start();
  dueReminderScanner.start();
  logger.info(
    {
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      batchSize: env.OUTBOX_BATCH_SIZE,
      maxAttempts: env.OUTBOX_MAX_ATTEMPTS,
      queuePrefix: env.BULLMQ_QUEUE_PREFIX,
    },
    'WorkSphere outbox relay started',
  );
}

main().catch((error) => {
  console.error('Fatal worker startup error:', error);
  process.exit(1);
});

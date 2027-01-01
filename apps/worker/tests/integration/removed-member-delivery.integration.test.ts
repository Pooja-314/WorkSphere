import '../../../../tests/support/integration.js';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseWorkerEnv } from '../../src/config/env.js';
import { DomainEventProcessor } from '../../src/consumers/domainEvent.consumer.js';
import { WorkerDbClient } from '../../src/db/workerDb.js';
import {
  createWorkerQueues,
  type OutboxJobPayload,
  type OutboxQueuePublisher,
} from '../../src/queues/bullmq.js';
import type { SsrfValidationOptions } from '../../src/webhooks/ssrfGuard.js';
import { createWebhookWorker, WebhookProcessor } from '../../src/webhooks/webhook.processor.js';
import {
  encryptWebhookSecret,
  parseWebhookEncryptionKeyring,
} from '../../src/webhooks/webhookCrypto.js';
import { MemoryWorkerMailer } from '../../src/workflows/workflow.mailer.js';
import { WorkflowProcessor } from '../../src/workflows/workflow.processor.js';

const ORG = '20000000-0000-4000-8000-000000000001';
const OWNER = '10000000-0000-4000-8000-000000000011';
const LEAVER = '10000000-0000-4000-8000-000000000023'; // Beta member, added to Alpha per test
const PROJECT = '40000000-0000-4000-8000-000000000001';
const TASK = '60000000-0000-4000-8000-000000000001';
const HOST = 'hooks.worksphere.test';

describe('A removed member receives nothing further', () => {
  const env = parseWorkerEnv({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' });
  const db = new WorkerDbClient(env.DATABASE_URL);
  const keyring = parseWebhookEncryptionKeyring(
    '1:removed_member_test_encryption_key_at_least_32_chars',
    1,
  );
  const queued: string[] = [];
  const publisher: OutboxQueuePublisher = {
    publishDomainEvent: async () => 'x',
    publishDeadLetter: async () => 'x',
    publishWebhookDelivery: async ({ deliveryId }) => {
      queued.push(deliveryId);
      return deliveryId;
    },
  };

  let received = 0;
  let status = 200;
  let onRequest: () => Promise<void> = async () => undefined;
  const receiver = http.createServer((req, res) => {
    received += 1;
    req.resume();
    void onRequest().then(() => {
      res.statusCode = status;
      res.end();
    });
  });
  const url = () => `http://${HOST}:${(receiver.address() as AddressInfo).port}/hook`;

  const asOwner = <T>(sql: string, params: unknown[]) =>
    db.withTenantTx(ORG, async (c) => {
      await c.query(`SELECT set_config('app.current_user_id', $1, true)`, [OWNER]);
      return (await c.query(sql, params)).rows as T[];
    });
  const setRole = (role: string) =>
    asOwner(
      `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
       VALUES ($1, $2, $3::public."OrganizationRole", now())
       ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [ORG, LEAVER, role],
    );
  // Only the membership goes, as when a removal races with a job that already started
  const removeMember = () =>
    asOwner(`DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2`, [
      ORG,
      LEAVER,
    ]).then(() => undefined);

  const ssrf = (lookup?: () => Promise<void>): SsrfValidationOptions => ({
    allowLoopbackForTest: true,
    lookup: async () => {
      await lookup?.();
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });
  const processorWith = (ssrfOptions: SsrfValidationOptions) =>
    new WebhookProcessor(db, publisher, {
      keyring,
      timeoutMs: 2000,
      maxAttempts: 3,
      backoffBaseMs: 100,
      ssrfOptions,
    });
  const processor = processorWith(ssrf());

  async function createEndpoint(authorizedBy: string | null = LEAVER): Promise<string> {
    const id = crypto.randomUUID();
    const { ciphertext, keyVersion } = encryptWebhookSecret('whsec_test', ORG, id, keyring);
    await asOwner(
      `INSERT INTO public.webhook_endpoints
         (id, organization_id, name, url, subscribed_events, secret_ciphertext,
          secret_key_version, secret_prefix, authorized_by_id, updated_at)
       VALUES ($1, $2, 'Removed member test', $3, '{removal.test}', $4, $5, 'whsec_test', $6, now())`,
      [id, ORG, url(), ciphertext, keyVersion, authorizedBy],
    );
    return id;
  }

  const event = (eventType = 'removal.test', payload = {}): OutboxJobPayload => ({
    outboxEventId: crypto.randomUUID(),
    organizationId: ORG,
    eventType,
    aggregateType: 'task',
    aggregateId: TASK,
    payload: {
      taskId: TASK,
      projectId: PROJECT,
      organizationId: ORG,
      actorId: OWNER,
      title: 'Confidential',
      version: 1,
      ...payload,
    },
    correlationId: 'removed-member-test',
    idempotencyKey: `removed-member:${crypto.randomUUID()}`,
    createdAt: new Date().toISOString(),
  });

  async function queueDelivery(authorizedBy: string | null = LEAVER): Promise<string> {
    await createEndpoint(authorizedBy);
    await processor.fanOutEvent(event());
    expect(queued).toHaveLength(1);
    return queued[0]!;
  }
  const attempt = (id: string, attemptsMade = 0, using = processor) =>
    using.executeDelivery(ORG, id, { attemptsMade, maxAttempts: 3 }).catch((e: Error) => e);
  const delivery = async (id: string) =>
    (
      await asOwner<{ status: string; last_error: string | null; payload: { data: unknown } }>(
        `SELECT status, last_error, payload FROM public.webhook_deliveries WHERE id = $1`,
        [id],
      )
    )[0]!;

  beforeAll(() => new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve)));

  beforeEach(async () => {
    queued.length = 0;
    received = 0;
    status = 200;
    onRequest = async () => undefined;
    await setRole('PROJECT_MANAGER');
  });

  afterEach(async () => {
    await asOwner(
      `UPDATE public.webhook_endpoints SET is_active = false, deleted_at = now()
       WHERE organization_id = $1 AND name = 'Removed member test' AND deleted_at IS NULL`,
      [ORG],
    );
    await asOwner(
      `DELETE FROM public.workflow_rules WHERE organization_id = $1 AND name = 'Removed member test'`,
      [ORG],
    );
    await removeMember();
  });

  afterAll(async () => {
    await new Promise((resolve) => receiver.close(resolve));
    await db.close();
  });

  it('still delivers while the person who set the address manages webhooks', async () => {
    const id = await queueDelivery();
    await expect(attempt(id)).resolves.toMatchObject({ status: 'DELIVERED' });
    expect(received).toBe(1);
  });

  it('creates no delivery for events after the removal', async () => {
    await createEndpoint();
    await removeMember();
    await processor.fanOutEvent(event());
    expect(queued).toEqual([]);
  });

  it('stops a job that was queued before the removal and keeps its record', async () => {
    const id = await queueDelivery();
    await removeMember();
    await attempt(id);
    expect(received).toBe(0);
    const row = await delivery(id);
    expect(row.status).toBe('DEAD_LETTER');
    expect(row.last_error).toContain('no longer');
    expect(row.payload.data).toMatchObject({ title: 'Confidential' });
  });

  it('stops the next retry when the removal happens between attempts', async () => {
    status = 503;
    const id = await queueDelivery();
    await attempt(id, 0);
    expect((await delivery(id)).status).toBe('FAILED');
    await removeMember();
    status = 200;
    await attempt(id, 1);
    expect(received).toBe(1);
    expect((await delivery(id)).status).toBe('DEAD_LETTER');
  });

  it('stops a delayed retry waiting in the real queue', async () => {
    const prefix = `ws_removed_${crypto.randomBytes(4).toString('hex')}`;
    const queues = createWorkerQueues(env.REDIS_URL, prefix);
    status = 503;
    onRequest = removeMember; // Removed while the first attempt is answered
    const id = await queueDelivery();
    const worker = createWebhookWorker({ redisUrl: env.REDIS_URL, queuePrefix: prefix, processor });
    try {
      const failed = new Promise<void>((resolve) => {
        worker.on('failed', (_job, err) => {
          if (err.name === 'UnrecoverableError') resolve();
        });
      });
      const exhausted = new Promise<void>((resolve) => {
        worker.on('failed', (job) => {
          if (job && job.attemptsMade >= 3) resolve();
        });
      });
      await queues.publishWebhookDelivery!({
        organizationId: ORG,
        deliveryId: id,
        maxAttempts: 3,
        backoffBaseMs: 200,
      });
      await Promise.race([failed, exhausted]);
      expect(received).toBe(1);
      expect((await delivery(id)).status).toBe('DEAD_LETTER');
    } finally {
      await worker.close();
      await queues.close();
    }
  });

  it('stops a delivery when the removal happens during processing', async () => {
    const id = await queueDelivery();
    await attempt(id, 0, processorWith(ssrf(removeMember)));
    expect(received).toBe(0);
    expect((await delivery(id)).status).toBe('DEAD_LETTER');
  });

  it.each(['TEAM_MEMBER', 'AUDITOR'])('stops when the person becomes %s', async (role) => {
    const id = await queueDelivery();
    await setRole(role);
    await attempt(id);
    expect(received).toBe(0);
  });

  it('sends nothing when nobody is recorded as responsible', async () => {
    await createEndpoint(null);
    await processor.fanOutEvent(event());
    expect(queued).toEqual([]);
  });

  describe('workflow rules', () => {
    const run = async (
      action: 'DISPATCH_WEBHOOK' | 'SEND_NOTIFICATION',
      options: { mailer?: MemoryWorkerMailer; during?: () => Promise<void>; db?: WorkerDbClient },
    ) => {
      const id = crypto.randomUUID();
      const config =
        action === 'DISPATCH_WEBHOOK'
          ? { targetUrl: url(), eventName: 'x' }
          : { recipientUserId: LEAVER, title: 'T', body: 'Confidential', sendEmail: true };
      await asOwner(
        `INSERT INTO public.workflow_rules
           (id, organization_id, name, trigger_type, conditions, action_type, action_config,
            authorized_by_id, updated_at)
         VALUES ($1, $2, 'Removed member test', 'TASK_CREATED', '{"match":"ALL","rules":[]}',
                 $3::public."WorkflowActionType", $4, $5, now())`,
        [id, ORG, action, JSON.stringify(config), action === 'DISPATCH_WEBHOOK' ? LEAVER : OWNER],
      );
      return new WorkflowProcessor(
        options.db ?? db,
        options.mailer ?? new MemoryWorkerMailer(),
        undefined,
        undefined,
        undefined,
        { timeoutMs: 2000, ssrfOptions: ssrf(options.during) },
      );
    };

    it('sends the webhook of a current manager', async () => {
      const workflow = await run('DISPATCH_WEBHOOK', {});
      await workflow.processEvent(event('task.created'));
      expect(received).toBe(1);
    });

    it('does not send the webhook of a removed manager', async () => {
      const workflow = await run('DISPATCH_WEBHOOK', {});
      await removeMember();
      await expect(workflow.processEvent(event('task.created'))).resolves.toMatchObject({
        failedCount: 1,
      });
      expect(received).toBe(0);
    });

    it('does not send the webhook when the manager is removed during processing', async () => {
      const workflow = await run('DISPATCH_WEBHOOK', { during: removeMember });
      await workflow.processEvent(event('task.created'));
      expect(received).toBe(0);
    });

    it('does not email a person removed after the rule matched', async () => {
      // Removes the member right after the transaction that decided to email them
      let transactions = 0;
      const racing = {
        withTenantTx: async <T>(org: string, fn: Parameters<typeof db.withTenantTx<T>>[1]) => {
          const result = await db.withTenantTx(org, fn);
          transactions += 1;
          if (transactions === 2) await removeMember();
          return result;
        },
      } as unknown as WorkerDbClient;
      const mailer = new MemoryWorkerMailer();
      const workflow = await run('SEND_NOTIFICATION', { mailer, db: racing });
      await workflow.processEvent(event('task.created'));
      expect(transactions).toBeGreaterThanOrEqual(2);
      expect(mailer.sent).toEqual([]);
    });
  });

  it('creates no in-app notification from a job queued before the removal', async () => {
    const job = event('task.created', { assigneeId: LEAVER, status: 'TODO', priority: 'LOW' });
    await removeMember();
    await expect(new DomainEventProcessor(db).processEvent(job)).resolves.toMatchObject({
      status: 'SKIPPED_INVALID_RECIPIENT',
      createdCount: 0,
    });
  });
});

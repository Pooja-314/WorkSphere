import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import dotenv from 'dotenv';
import { parseWorkerEnv } from '../../src/config/env.js';
import { WorkerDbClient } from '../../src/db/workerDb.js';
import { MemoryWorkerMailer } from '../../src/workflows/workflow.mailer.js';
import { WorkflowProcessor } from '../../src/workflows/workflow.processor.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const ORG_ID = '20000000-0000-4000-8000-000000000001';
const PROJECT_ID = '40000000-0000-4000-8000-000000000001';
const TASK_ID = '60000000-0000-4000-8000-000000000001';
const ACTOR_ID = '10000000-0000-4000-8000-000000000012';

describe('Workflow webhook action sends a real request', () => {
  const env = parseWorkerEnv({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' });
  const db = new WorkerDbClient(env.DATABASE_URL);
  const received: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  let respondWith = 200;
  const receiver = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(raw) });
      res.statusCode = respondWith;
      res.end();
    });
  });
  let receiverUrl: string;
  const ruleIds: string[] = [];

  beforeAll(async () => {
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  });

  afterEach(async () => {
    await db.withTenantTx(ORG_ID, (client) =>
      client.query('DELETE FROM public.workflow_rules WHERE id = ANY($1)', [ruleIds.splice(0)]),
    );
    received.length = 0;
    respondWith = 200;
  });

  afterAll(async () => {
    await new Promise((resolve) => receiver.close(resolve));
    await db.close();
  });

  async function run(targetUrl: string, allowLoopbackForTest = true) {
    const ruleId = crypto.randomUUID();
    ruleIds.push(ruleId);
    await db.withTenantTx(ORG_ID, (client) =>
      client.query(
        `INSERT INTO public.workflow_rules
           (id, organization_id, name, trigger_type, conditions, action_type, action_config, is_active, updated_at)
         VALUES ($1, $2, 'Webhook rule', 'TASK_CREATED', '{"match":"ALL","rules":[]}', 'DISPATCH_WEBHOOK', $3, true, now())`,
        [ruleId, ORG_ID, JSON.stringify({ targetUrl, eventName: 'workflow.triggered' })],
      ),
    );
    const processor = new WorkflowProcessor(
      db,
      new MemoryWorkerMailer(),
      undefined,
      undefined,
      undefined,
      { timeoutMs: 2000, ssrfOptions: { allowLoopbackForTest } },
    );
    const key = `task.created:${crypto.randomUUID()}`;
    const envelope = {
      outboxEventId: crypto.randomUUID(),
      organizationId: ORG_ID,
      eventType: 'task.created',
      aggregateType: 'task',
      aggregateId: TASK_ID,
      payload: {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        organizationId: ORG_ID,
        actorId: ACTOR_ID,
      },
      correlationId: 'workflow-webhook-test',
      idempotencyKey: key,
      createdAt: new Date().toISOString(),
    };
    await processor.processEvent(envelope);
    const execution = await db.withTenantTx(ORG_ID, (client) =>
      client.query<{ status: string; error_message: string | null }>(
        'SELECT status, error_message FROM public.workflow_executions WHERE workflow_rule_id = $1',
        [ruleId],
      ),
    );
    return { execution: execution.rows[0]!, processor, envelope };
  }

  it('posts the task to the address in the rule, once per event', async () => {
    const { execution, processor, envelope } = await run(receiverUrl);
    expect(received).toHaveLength(1);
    expect(received[0]!.headers['x-worksphere-event']).toBe('workflow.triggered');
    expect(received[0]!.body).toMatchObject({
      event: 'workflow.triggered',
      organizationId: ORG_ID,
      task: { id: TASK_ID, projectId: PROJECT_ID },
    });
    expect(execution).toEqual({ status: 'SUCCEEDED', error_message: null });

    await processor.processEvent(envelope);
    expect(received).toHaveLength(1);
  });

  it('records a failure when the receiver rejects the request', async () => {
    respondWith = 500;
    const { execution } = await run(receiverUrl);
    expect(execution.status).toBe('FAILED');
    expect(execution.error_message).toContain('HTTP 500');
  });

  it('refuses private addresses', async () => {
    const { execution } = await run(receiverUrl, false);
    expect(received).toHaveLength(0);
    expect(execution.status).toBe('FAILED');
  });

  it('does not send task data to the placeholder address older rules were saved with', async () => {
    const { execution } = await run('https://example.com/webhook');
    expect(execution.status).toBe('FAILED');
    expect(execution.error_message).toContain('Set a webhook address');
  });
});

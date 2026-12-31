import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import {
  TenantEventBus,
  realtimeRedisChannel,
  type RealtimeEvent,
} from '../../src/modules/realtime/realtime.bus.js';

const adminUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

async function eventually(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('TenantEventBus over a password-protected Redis', () => {
  const user = `rt_test_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  const orgA = randomUUID();
  const orgB = randomUUID();
  let admin: Redis;
  let url: string;
  const buses: TenantEventBus[] = [];

  const openBus = (redisUrl = url): TenantEventBus => {
    const bus = new TenantEventBus({ redisUrl, reconnectBaseMs: 20, reconnectMaxMs: 100 });
    buses.push(bus);
    return bus;
  };

  beforeAll(async () => {
    admin = new Redis(adminUrl);
    await admin.call('ACL', 'SETUSER', user, 'on', `>${password}`, 'allchannels', '+@all');
    const parsed = new URL(adminUrl);
    parsed.username = user;
    parsed.password = password;
    url = parsed.toString();
  });

  afterEach(async () => {
    await Promise.all(buses.splice(0).map((bus) => bus.close()));
  });

  afterAll(async () => {
    await admin.call('ACL', 'DELUSER', user);
    admin.disconnect();
  });

  it('delivers the very first event published on a cold connection', async () => {
    const receiver = openBus();
    const received: RealtimeEvent[] = [];
    receiver.subscribe(orgA, (event) => received.push(event));
    await receiver.waitUntilRedisReady();

    openBus().publish(orgA, { type: 'task.updated', data: { n: 1 } });
    await eventually(() => received.length === 1);
    expect(received[0]).toMatchObject({ organizationId: orgA, data: { n: 1 } });
  });

  it('subscribes and publishes again after Redis drops every connection', async () => {
    const receiver = openBus();
    const sender = openBus();
    const received: unknown[] = [];
    receiver.subscribe(orgA, (event) => received.push(event.data.n));
    await Promise.all([receiver.waitUntilRedisReady(), sender.waitUntilRedisReady()]);
    sender.publish(orgA, { type: 'task.updated', data: { n: 1 } });
    await eventually(() => received.includes(1));

    expect(Number(await admin.call('CLIENT', 'KILL', 'USER', user))).toBeGreaterThanOrEqual(3);
    await eventually(() => {
      sender.publish(orgA, { type: 'task.updated', data: { n: 2 } });
      return received.includes(2);
    });
  });

  it('never delivers another organization, even when a message lies about its tenant', async () => {
    const receiver = openBus();
    const seenByB: RealtimeEvent[] = [];
    const seenByA: RealtimeEvent[] = [];
    receiver.subscribe(orgA, (event) => seenByA.push(event));
    receiver.subscribe(orgB, (event) => seenByB.push(event));
    await receiver.waitUntilRedisReady();

    // Org A's payload on org B's channel must be dropped for both
    const forged = {
      eventId: randomUUID(),
      organizationId: orgA,
      eventType: 'task.updated',
      occurredAt: 'now',
    };
    await admin.publish(realtimeRedisChannel(orgB), JSON.stringify(forged));
    openBus().publish(orgA, { type: 'task.updated', data: { ok: true } });
    await eventually(() => seenByA.length === 1);
    expect(seenByA[0]?.data).toEqual({ ok: true });
    expect(seenByB).toEqual([]);
  });

  it('keeps local delivery working and does not throw while Redis is unreachable', async () => {
    const bus = openBus('redis://127.0.0.1:1');
    const received: RealtimeEvent[] = [];
    bus.subscribe(orgA, (event) => received.push(event));
    bus.publish(orgA, { type: 'task.updated', data: {} });
    expect(received).toHaveLength(1);
    await expect(bus.waitUntilRedisReady(200)).rejects.toThrow('Timed out');
  });
});

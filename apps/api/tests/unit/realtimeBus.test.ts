import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { TenantEventBus } from '../../src/modules/realtime/realtime.bus.js';

/** Stands in for Redis: answers and records the order of the commands on each connection. */
async function startRedis() {
  const connections: string[][] = [];
  const server = net.createServer((socket) => {
    const commands: string[] = [];
    connections.push(commands);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const text = chunk.toString();
      const found = (text.match(/\b(AUTH|SELECT|PUBLISH|PSUBSCRIBE)\b/gi) ?? []).map((name) =>
        name.toUpperCase(),
      );
      commands.push(...found);
      // The client waits for an answer to every command before it publishes
      socket.write('+OK\r\n'.repeat((text.match(/^\*\d+\r$/gm) ?? []).length));
      if (found.includes('PUBLISH')) socket.end(); // The next publish has to reconnect
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, connections, port: (server.address() as AddressInfo).port };
}

describe('TenantEventBus with a password-protected Redis', () => {
  it('signs in before the first event, also after a reconnect, so that it is not rejected', async () => {
    const redis = await startRedis();
    const bus = new TenantEventBus({ redisUrl: `redis://user:secret@127.0.0.1:${redis.port}/2` });
    const publishers = () => redis.connections.filter((commands) => commands.includes('PUBLISH'));
    try {
      for (const count of [1, 2]) {
        bus.publish('11111111-1111-4111-8111-111111111111', { type: 'task.updated', data: {} });
        const deadline = Date.now() + 2_000;
        while (publishers().length < count && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(publishers()).toEqual([
        ['AUTH', 'SELECT', 'PUBLISH'],
        ['AUTH', 'SELECT', 'PUBLISH'],
      ]);
    } finally {
      await bus.close();
      await new Promise((resolve) => redis.server.close(resolve));
    }
  });
});

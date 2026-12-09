import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { z } from 'zod';
import { ServiceUnavailableError } from '../../lib/errors.js';

export type RealtimeEventType =
  | 'task.created'
  | 'task.updated'
  | 'task.deleted'
  | 'task.assigned'
  | 'task.status_changed'
  | 'task.due_soon'
  | 'task.overdue'
  | 'project.created'
  | 'project.updated'
  | 'comment.created'
  | 'attachment.uploaded'
  | 'notification.created'
  | 'billing.plan_updated'
  | 'system.ping'
  | (string & {});

export interface RealtimeEventInput {
  id?: string;
  type: RealtimeEventType;
  data: Record<string, unknown>;
  timestamp?: string;
}

export interface RealtimeEvent {
  id: string;
  type: RealtimeEventType;
  organizationId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export type RealtimeEventHandler = (event: RealtimeEvent) => void;

export interface TenantEventBusOptions {
  maxListenersPerOrg?: number;
  maxDedupEntries?: number;
  redisUrl?: string;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export const REALTIME_REDIS_CHANNEL_PATTERN = 'worksphere:org:*:events';

export function realtimeRedisChannel(organizationId: string): string {
  return `worksphere:org:${organizationId}:events`;
}

export const redisRealtimeEventSchema = z
  .object({
    eventId: z.string().min(1).max(200),
    organizationId: z.string().uuid(),
    eventType: z.string().min(1).max(120),
    entityType: z.string().min(1).max(80).optional(),
    entityId: z.string().min(1).max(200).optional(),
    occurredAt: z.string().min(1).max(64),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type RedisRealtimeEvent = z.infer<typeof redisRealtimeEventSchema>;

const DEFAULT_MAX_LISTENERS_PER_ORG = 100;
const DEFAULT_MAX_DEDUP_ENTRIES = 1000;
const DEFAULT_RECONNECT_BASE_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 5_000;

interface ParsedRedisEndpoint {
  host: string;
  port: number;
  useTls: boolean;
  username?: string;
  password?: string;
  db?: number;
}

function parseRedisUrl(rawUrl: string): ParsedRedisEndpoint {
  const parsed = new URL(rawUrl);
  const useTls = parsed.protocol === 'rediss:';
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  const host = parsed.hostname || '127.0.0.1';
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  let db: number | undefined;
  if (parsed.pathname && parsed.pathname.length > 1) {
    const dbNum = Number.parseInt(parsed.pathname.slice(1), 10);
    if (Number.isInteger(dbNum) && dbNum >= 0) {
      db = dbNum;
    }
  }
  return { host, port, useTls, username, password, db };
}

function encodeRespCommand(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

type RespValue = string | number | null | RespValue[];

interface ParseResult {
  value: RespValue;
  nextOffset: number;
}

function parseRespValue(buffer: Buffer, offset: number): ParseResult | null {
  if (offset >= buffer.length) {
    return null;
  }
  const prefix = buffer[offset];
  const crlfIndex = buffer.indexOf('\r\n', offset + 1);
  if (crlfIndex === -1) {
    return null;
  }

  // Simple String (+), Error (-), Integer (:)
  if (prefix === 0x2b || prefix === 0x2d) {
    return {
      value: buffer.subarray(offset + 1, crlfIndex).toString('utf8'),
      nextOffset: crlfIndex + 2,
    };
  }
  if (prefix === 0x3a) {
    return {
      value: Number.parseInt(buffer.subarray(offset + 1, crlfIndex).toString('utf8'), 10),
      nextOffset: crlfIndex + 2,
    };
  }

  // Bulk String ($)
  if (prefix === 0x24) {
    const len = Number.parseInt(buffer.subarray(offset + 1, crlfIndex).toString('utf8'), 10);
    if (len === -1) {
      return { value: null, nextOffset: crlfIndex + 2 };
    }
    const start = crlfIndex + 2;
    const end = start + len;
    if (buffer.length < end + 2) {
      return null;
    }
    return {
      value: buffer.subarray(start, end).toString('utf8'),
      nextOffset: end + 2,
    };
  }

  // Array (*)
  if (prefix === 0x2a) {
    const count = Number.parseInt(buffer.subarray(offset + 1, crlfIndex).toString('utf8'), 10);
    if (count === -1) {
      return { value: null, nextOffset: crlfIndex + 2 };
    }
    const items: RespValue[] = [];
    let cursor = crlfIndex + 2;
    for (let i = 0; i < count; i += 1) {
      const item = parseRespValue(buffer, cursor);
      if (!item) {
        return null;
      }
      items.push(item.value);
      cursor = item.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }

  // Unexpected byte — skip past line to avoid infinite loop
  return { value: null, nextOffset: crlfIndex + 2 };
}

class MinimalRedisPubSubBridge {
  private readonly endpoint: ParsedRedisEndpoint;
  private readonly onMessage: (channel: string, payload: string) => void;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private subSocket: net.Socket | tls.TLSSocket | null = null;
  private pubSocket: net.Socket | tls.TLSSocket | null = null;
  private subBuffer: Buffer = Buffer.alloc(0);
  private subReady = false;
  private closed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readyResolvers: Array<() => void> = [];

  constructor(
    redisUrl: string,
    onMessage: (channel: string, payload: string) => void,
    reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  ) {
    this.endpoint = parseRedisUrl(redisUrl);
    this.onMessage = onMessage;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectMaxMs = reconnectMaxMs;
  }

  public start(): void {
    if (this.closed || this.subSocket) {
      return;
    }
    this.connectSubscriber();
  }

  public waitUntilReady(timeoutMs = 5_000): Promise<void> {
    if (this.subReady) {
      return Promise.resolve();
    }
    if (this.closed) {
      return Promise.reject(new Error('Redis Pub/Sub bridge is closed'));
    }
    this.start();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyResolvers = this.readyResolvers.filter((fn) => fn !== onReady);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for Redis Pub/Sub bridge`));
      }, timeoutMs);
      timer.unref();

      const onReady = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.readyResolvers.push(onReady);
    });
  }

  public publish(channel: string, payload: string): void {
    if (this.closed) {
      return;
    }
    const socket = this.ensurePublisherSocket();
    if (!socket || socket.destroyed) {
      return;
    }
    try {
      socket.write(encodeRespCommand(['PUBLISH', channel, payload]));
    } catch {
      // Best-effort cross-process fan-out; never crash local in-process delivery
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.subReady = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.readyResolvers = [];

    const sockets = [this.subSocket, this.pubSocket];
    this.subSocket = null;
    this.pubSocket = null;
    this.subBuffer = Buffer.alloc(0);

    await Promise.all(
      sockets.map(
        (sock) =>
          new Promise<void>((resolve) => {
            if (!sock || sock.destroyed) {
              resolve();
              return;
            }
            const done = (): void => resolve();
            sock.once('close', done);
            try {
              sock.write(encodeRespCommand(['QUIT']));
            } catch {
              // ignore write error on closing socket
            }
            sock.destroy();
            setImmediate(done);
          }),
      ),
    );
  }

  private openSocket(): net.Socket | tls.TLSSocket {
    const socket = this.endpoint.useTls
      ? tls.connect({
          host: this.endpoint.host,
          port: this.endpoint.port,
          servername: this.endpoint.host,
        })
      : net.createConnection({
          host: this.endpoint.host,
          port: this.endpoint.port,
        });
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    return socket;
  }

  private sendAuthAndSelect(socket: net.Socket | tls.TLSSocket): void {
    if (this.endpoint.password) {
      if (this.endpoint.username && this.endpoint.username !== 'default') {
        socket.write(encodeRespCommand(['AUTH', this.endpoint.username, this.endpoint.password]));
      } else {
        socket.write(encodeRespCommand(['AUTH', this.endpoint.password]));
      }
    }
    if (this.endpoint.db !== undefined && this.endpoint.db > 0) {
      socket.write(encodeRespCommand(['SELECT', String(this.endpoint.db)]));
    }
  }

  private connectSubscriber(): void {
    if (this.closed) {
      return;
    }

    const socket = this.openSocket();
    this.subSocket = socket;
    this.subBuffer = Buffer.alloc(0);

    socket.on('connect', () => {
      if (this.closed || this.subSocket !== socket) {
        socket.destroy();
        return;
      }
      this.reconnectAttempt = 0;
      this.sendAuthAndSelect(socket);
      socket.write(encodeRespCommand(['PSUBSCRIBE', REALTIME_REDIS_CHANNEL_PATTERN]));
    });

    socket.on('data', (chunk: Buffer) => {
      if (this.closed || this.subSocket !== socket) {
        return;
      }
      this.subBuffer = Buffer.concat([this.subBuffer, chunk]);
      this.drainSubBuffer();
    });

    const handleDisconnect = (): void => {
      if (this.subSocket === socket) {
        this.subSocket = null;
        this.subReady = false;
      }
      if (!this.closed) {
        this.scheduleReconnect();
      }
    };

    socket.on('error', () => {
      // Swallowed intentionally; 'close' triggers graceful reconnect
    });
    socket.on('close', handleDisconnect);
  }

  private drainSubBuffer(): void {
    let offset = 0;
    while (offset < this.subBuffer.length) {
      const parsed = parseRespValue(this.subBuffer, offset);
      if (!parsed) {
        break;
      }
      offset = parsed.nextOffset;
      this.handleRespFrame(parsed.value);
    }
    if (offset > 0) {
      this.subBuffer = this.subBuffer.subarray(offset);
    }
  }

  private handleRespFrame(frame: RespValue): void {
    if (!Array.isArray(frame) || frame.length < 3) {
      return;
    }
    const kind = frame[0];
    if (kind === 'psubscribe') {
      this.subReady = true;
      const resolvers = this.readyResolvers.splice(0, this.readyResolvers.length);
      for (const resolve of resolvers) {
        resolve();
      }
      return;
    }
    if (kind === 'pmessage' && frame.length >= 4) {
      const channel = frame[2];
      const payload = frame[3];
      if (typeof channel === 'string' && typeof payload === 'string') {
        this.onMessage(channel, payload);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) {
      return;
    }
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempt, 6),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSubscriber();
    }, delay);
    this.reconnectTimer.unref();
  }

  private ensurePublisherSocket(): net.Socket | tls.TLSSocket | null {
    if (this.closed) {
      return null;
    }
    if (this.pubSocket && !this.pubSocket.destroyed) {
      return this.pubSocket;
    }
    const socket = this.openSocket();
    this.pubSocket = socket;

    socket.on('connect', () => {
      if (this.closed || this.pubSocket !== socket) {
        socket.destroy();
        return;
      }
      this.sendAuthAndSelect(socket);
    });

    socket.on('data', () => {
      // Drain responses so kernel receive buffer never backs up
    });

    socket.on('error', () => {
      // Handled on close; next publish lazily reconnects
    });

    socket.on('close', () => {
      if (this.pubSocket === socket) {
        this.pubSocket = null;
      }
    });

    return socket;
  }
}

/**
 * Tenant-scoped EventEmitter pub/sub bus with optional Redis Pub/Sub cross-process bridge.
 *
 * Isolation & reliability guarantees:
 * - Events are strictly partitioned by `org:${organizationId}` local channels and
 *   `worksphere:org:${organizationId}:events` Redis Pub/Sub channels.
 * - Cross-process Redis messages are Zod-validated and dropped if the Redis channel
 *   organization ID does not exactly match `payload.organizationId`.
 * - Bounded `eventId` deduplication cache (default max 1000 entries) suppresses
 *   duplicate deliveries and local-publish echoes from Redis.
 * - Subscribers for Org A can NEVER receive events published to Org B.
 * - Bounded per-organization listener limit prevents unbounded memory/FD exhaustion.
 * - Graceful Redis disconnect/reconnect ensures in-process SSE keeps working even if
 *   Redis is temporarily unavailable.
 */
export class TenantEventBus {
  private readonly emitter = new EventEmitter();
  private readonly maxListenersPerOrg: number;
  private readonly maxDedupEntries: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly counts = new Map<string, number>();
  private readonly seenEventIds = new Set<string>();
  private redisBridge: MinimalRedisPubSubBridge | null = null;
  private activeRedisUrl: string | null = null;

  constructor(options: TenantEventBusOptions = {}) {
    this.maxListenersPerOrg = options.maxListenersPerOrg ?? DEFAULT_MAX_LISTENERS_PER_ORG;
    this.maxDedupEntries = options.maxDedupEntries ?? DEFAULT_MAX_DEDUP_ENTRIES;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    // Disable global EventEmitter warning; we enforce strict per-tenant limits below.
    this.emitter.setMaxListeners(0);

    if (options.redisUrl) {
      this.enableRedisBridge(options.redisUrl);
    }
  }

  private channelFor(organizationId: string): string {
    return `org:${organizationId}`;
  }

  /**
   * Records `eventId` in the bounded deduplication cache.
   * Returns `true` if the event is new, or `false` if it was already seen.
   */
  private markEventSeen(eventId: string): boolean {
    if (this.seenEventIds.has(eventId)) {
      return false;
    }
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > this.maxDedupEntries) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) {
        this.seenEventIds.delete(oldest);
      }
    }
    return true;
  }

  public enableRedisBridge(redisUrl: string): void {
    if (!redisUrl) {
      return;
    }
    if (this.redisBridge && this.activeRedisUrl === redisUrl) {
      return;
    }
    if (this.redisBridge) {
      void this.redisBridge.close();
    }
    this.activeRedisUrl = redisUrl;
    this.redisBridge = new MinimalRedisPubSubBridge(
      redisUrl,
      (channel, payload) => this.handleRedisMessage(channel, payload),
      this.reconnectBaseMs,
      this.reconnectMaxMs,
    );
    this.redisBridge.start();
  }

  public async waitUntilRedisReady(timeoutMs = 5_000): Promise<void> {
    if (!this.redisBridge) {
      return;
    }
    await this.redisBridge.waitUntilReady(timeoutMs);
  }

  private handleRedisMessage(channel: string, rawPayload: string): void {
    let json: unknown;
    try {
      json = JSON.parse(rawPayload);
    } catch {
      return;
    }

    const parsed = redisRealtimeEventSchema.safeParse(json);
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;
    // Strict cross-tenant isolation: Redis channel orgId MUST match payload organizationId
    if (channel !== realtimeRedisChannel(msg.organizationId)) {
      return;
    }

    if (!this.markEventSeen(msg.eventId)) {
      return;
    }

    const data: Record<string, unknown> = msg.data ? { ...msg.data } : {};
    if (msg.entityType !== undefined && data.entityType === undefined) {
      data.entityType = msg.entityType;
    }
    if (msg.entityId !== undefined && data.entityId === undefined) {
      data.entityId = msg.entityId;
    }

    const event: RealtimeEvent = {
      id: msg.eventId,
      type: msg.eventType,
      organizationId: msg.organizationId,
      timestamp: msg.occurredAt,
      data,
    };

    this.emitter.emit(this.channelFor(msg.organizationId), event);
  }

  public publish(organizationId: string, input: RealtimeEventInput): RealtimeEvent {
    if (!organizationId || typeof organizationId !== 'string') {
      throw new Error('organizationId is required to publish a tenant realtime event');
    }

    const event: RealtimeEvent = {
      id: input.id ?? randomUUID(),
      type: input.type,
      organizationId,
      timestamp: input.timestamp ?? new Date().toISOString(),
      data: input.data,
    };

    if (!this.markEventSeen(event.id)) {
      return event;
    }

    this.emitter.emit(this.channelFor(organizationId), event);

    if (this.redisBridge) {
      const wirePayload: RedisRealtimeEvent = {
        eventId: event.id,
        organizationId: event.organizationId,
        eventType: event.type,
        occurredAt: event.timestamp,
        data: event.data,
      };
      this.redisBridge.publish(realtimeRedisChannel(organizationId), JSON.stringify(wirePayload));
    }

    return event;
  }

  public subscribe(organizationId: string, handler: RealtimeEventHandler): () => void {
    if (!organizationId || typeof organizationId !== 'string') {
      throw new Error('organizationId is required to subscribe to tenant realtime events');
    }

    const currentCount = this.counts.get(organizationId) ?? 0;
    if (currentCount >= this.maxListenersPerOrg) {
      throw new ServiceUnavailableError(
        'Maximum concurrent realtime event streams reached for this organization',
      );
    }

    const channel = this.channelFor(organizationId);
    this.emitter.on(channel, handler);
    this.counts.set(organizationId, currentCount + 1);

    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.emitter.off(channel, handler);
      const nextCount = (this.counts.get(organizationId) ?? 1) - 1;
      if (nextCount <= 0) {
        this.counts.delete(organizationId);
      } else {
        this.counts.set(organizationId, nextCount);
      }
    };
  }

  public listenerCount(organizationId: string): number {
    return this.counts.get(organizationId) ?? 0;
  }

  public clear(): void {
    this.emitter.removeAllListeners();
    this.counts.clear();
    this.seenEventIds.clear();
  }

  public async close(): Promise<void> {
    this.clear();
    if (this.redisBridge) {
      const bridge = this.redisBridge;
      this.redisBridge = null;
      this.activeRedisUrl = null;
      await bridge.close();
    }
  }
}

export const tenantEventBus = new TenantEventBus();

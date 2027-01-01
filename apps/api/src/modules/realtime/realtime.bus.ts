import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';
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

/** Two connections, because a Redis connection in subscriber mode cannot publish. */
class RedisPubSubBridge {
  private readonly subscriber: Redis;
  private readonly publisher: Redis;
  private readonly subscribed: Promise<unknown>;
  private closed = false;

  constructor(
    redisUrl: string,
    onMessage: (channel: string, payload: string) => void,
    reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  ) {
    const shared = {
      keepAlive: 15_000,
      retryStrategy: (attempt: number): number =>
        Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(attempt - 1, 6)),
    };
    // ioredis subscribes again by itself after every reconnect
    this.subscriber = new Redis(redisUrl, { ...shared, maxRetriesPerRequest: null });
    // Events published during an outage are dropped after one failed reconnect, not piled up
    this.publisher = new Redis(redisUrl, { ...shared, lazyConnect: true, maxRetriesPerRequest: 1 });

    // Without a listener an unreachable Redis would crash the process; retryStrategy handles recovery
    this.subscriber.on('error', () => undefined);
    this.publisher.on('error', () => undefined);

    this.subscriber.on('pmessage', (_pattern: string, channel: string, payload: string) =>
      onMessage(channel, payload),
    );
    this.subscribed = this.subscriber.psubscribe(REALTIME_REDIS_CHANNEL_PATTERN);
    this.subscribed.catch(() => undefined);
  }

  public async waitUntilReady(timeoutMs = 5_000): Promise<void> {
    if (this.closed) {
      throw new Error('Redis Pub/Sub bridge is closed');
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for Redis Pub/Sub bridge`)),
        timeoutMs,
      );
    });
    try {
      await Promise.race([this.subscribed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  public publish(channel: string, payload: string): void {
    if (this.closed) {
      return;
    }
    // Best-effort cross-process fan-out; local in-process delivery has already happened
    this.publisher.publish(channel, payload).catch(() => undefined);
  }

  public close(): void {
    this.closed = true;
    this.subscriber.disconnect();
    this.publisher.disconnect();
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
  private redisBridge: RedisPubSubBridge | null = null;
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
      this.redisBridge.close();
    }
    this.activeRedisUrl = redisUrl;
    this.redisBridge = new RedisPubSubBridge(
      redisUrl,
      (channel, payload) => this.handleRedisMessage(channel, payload),
      this.reconnectBaseMs,
      this.reconnectMaxMs,
    );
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
      bridge.close();
    }
  }
}

export const tenantEventBus = new TenantEventBus();

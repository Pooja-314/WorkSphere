import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ServiceUnavailableError } from '../../lib/errors.js';

export type RealtimeEventType =
  | 'task.created'
  | 'task.updated'
  | 'task.deleted'
  | 'project.created'
  | 'project.updated'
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
}

const DEFAULT_MAX_LISTENERS_PER_ORG = 100;

/**
 * Tenant-scoped in-process EventEmitter pub/sub bus.
 *
 * Isolation guarantees:
 * - Events are strictly partitioned by `org:${organizationId}` channel keys.
 * - `publish()` always overwrites `event.organizationId` with the target org ID.
 * - Subscribers for Org A can NEVER receive events published to Org B.
 * - Bounded per-organization listener limit prevents unbounded memory/FD exhaustion.
 */
export class TenantEventBus {
  private readonly emitter = new EventEmitter();
  private readonly maxListenersPerOrg: number;
  private readonly counts = new Map<string, number>();

  constructor(options: TenantEventBusOptions = {}) {
    this.maxListenersPerOrg = options.maxListenersPerOrg ?? DEFAULT_MAX_LISTENERS_PER_ORG;
    // Disable global EventEmitter warning; we enforce strict per-tenant limits below.
    this.emitter.setMaxListeners(0);
  }

  private channelFor(organizationId: string): string {
    return `org:${organizationId}`;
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

    this.emitter.emit(this.channelFor(organizationId), event);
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
  }
}

export const tenantEventBus = new TenantEventBus();

import type { NextFunction, Request, Response } from 'express';

export interface StatusClassCounters {
  '2xx': number;
  '3xx': number;
  '4xx': number;
  '5xx': number;
}

export interface LatencyStats {
  count: number;
  sum: number;
  min: number;
  max: number;
  avg: number;
}

export interface MemoryMetrics {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
}

export interface HttpMetrics {
  requestsTotal: number;
  inFlightRequests: number;
  statusClasses: StatusClassCounters;
  latencyMs: LatencyStats;
}

export interface MetricsSnapshot {
  service: 'worksphere-api';
  startedAt: string;
  uptimeSeconds: number;
  memory: MemoryMetrics;
  http: HttpMetrics;
}

interface InternalMetricsState {
  startedAt: string;
  requestsTotal: number;
  inFlightRequests: number;
  requestsByStatusClass: StatusClassCounters;
  latencyCount: number;
  latencySumMs: number;
  latencyMinMs: number | null;
  latencyMaxMs: number;
}

const state: InternalMetricsState = {
  startedAt: new Date().toISOString(),
  requestsTotal: 0,
  inFlightRequests: 0,
  requestsByStatusClass: {
    '2xx': 0,
    '3xx': 0,
    '4xx': 0,
    '5xx': 0,
  },
  latencyCount: 0,
  latencySumMs: 0,
  latencyMinMs: null,
  latencyMaxMs: 0,
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function recordStatusClass(statusCode: number): void {
  if (statusCode >= 200 && statusCode < 300) {
    state.requestsByStatusClass['2xx'] += 1;
  } else if (statusCode >= 300 && statusCode < 400) {
    state.requestsByStatusClass['3xx'] += 1;
  } else if (statusCode >= 400 && statusCode < 500) {
    state.requestsByStatusClass['4xx'] += 1;
  } else if (statusCode >= 500 && statusCode < 600) {
    state.requestsByStatusClass['5xx'] += 1;
  }
}

/**
 * Bounded-cardinality operational HTTP metrics middleware.
 * Intentionally excludes raw URL paths, tenant IDs, PII, request bodies, and headers.
 */
export function createMetricsMiddleware() {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const startNs = process.hrtime.bigint();
    state.inFlightRequests += 1;

    let settled = false;

    const finalize = (completed: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      state.inFlightRequests = Math.max(0, state.inFlightRequests - 1);

      if (!completed) {
        return;
      }

      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      state.requestsTotal += 1;
      recordStatusClass(res.statusCode);
      state.latencyCount += 1;
      state.latencySumMs += durationMs;
      state.latencyMinMs =
        state.latencyMinMs === null ? durationMs : Math.min(state.latencyMinMs, durationMs);
      state.latencyMaxMs = Math.max(state.latencyMaxMs, durationMs);
    };

    res.on('finish', () => finalize(true));
    res.on('close', () => finalize(res.writableEnded));

    next();
  };
}

export function getMetricsSnapshot(): MetricsSnapshot {
  const mem = process.memoryUsage();
  const avg = state.latencyCount > 0 ? state.latencySumMs / state.latencyCount : 0;

  return {
    service: 'worksphere-api',
    startedAt: state.startedAt,
    uptimeSeconds: round2(process.uptime()),
    memory: {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
    },
    http: {
      requestsTotal: state.requestsTotal,
      inFlightRequests: state.inFlightRequests,
      statusClasses: {
        '2xx': state.requestsByStatusClass['2xx'],
        '3xx': state.requestsByStatusClass['3xx'],
        '4xx': state.requestsByStatusClass['4xx'],
        '5xx': state.requestsByStatusClass['5xx'],
      },
      latencyMs: {
        count: state.latencyCount,
        sum: round2(state.latencySumMs),
        min: state.latencyMinMs === null ? 0 : round2(state.latencyMinMs),
        max: round2(state.latencyMaxMs),
        avg: round2(avg),
      },
    },
  };
}

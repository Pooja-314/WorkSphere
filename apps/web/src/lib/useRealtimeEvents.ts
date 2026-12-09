'use client';

import { useEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient, getApiBaseUrl } from './apiClient';
import { useAuth } from './authContext';

export type RealtimeConnectionStatus = 'connected' | 'reconnecting' | 'offline';

export interface RealtimeEventPayload {
  id?: string;
  type?: string;
  organizationId?: string;
  timestamp?: string;
  data?: Record<string, unknown>;
}

export interface UseRealtimeEventsOptions {
  organizationId?: string | null;
  enabled?: boolean;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onEvent?: (event: RealtimeEventPayload) => void;
}

export interface UseRealtimeEventsResult {
  connectionStatus: RealtimeConnectionStatus;
}

const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;

export function getInvalidationQueryKeys(
  eventType: string,
  orgId: string,
): ReadonlyArray<readonly string[]> {
  if (eventType.startsWith('task.')) {
    return [
      ['tasks', orgId],
      ['analytics-overview', orgId],
    ];
  }

  if (eventType.startsWith('project.')) {
    return [
      ['projects', orgId],
      ['analytics-overview', orgId],
    ];
  }

  if (eventType.startsWith('notification.')) {
    return [
      ['notifications', orgId],
      ['unread-count', orgId],
      ['notifications', 'unread-count', orgId],
    ];
  }

  return [
    ['tasks', orgId],
    ['projects', orgId],
    ['notifications', orgId],
    ['unread-count', orgId],
    ['notifications', 'unread-count', orgId],
    ['analytics-overview', orgId],
  ];
}

export function parseSseFrame(
  rawFrame: string,
): { eventName: string | null; payload: RealtimeEventPayload } | null {
  const lines = rawFrame.split(/\r?\n/);
  let eventName: string | null = null;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(dataLines.join('\n'));
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    return {
      eventName,
      payload: parsed as RealtimeEventPayload,
    };
  } catch {
    return null;
  }
}

function handleSseFrame(
  rawFrame: string,
  expectedOrgId: string,
  queryClient: QueryClient,
  onEvent?: (event: RealtimeEventPayload) => void,
): void {
  const parsed = parseSseFrame(rawFrame);
  if (!parsed) {
    return;
  }

  const { eventName, payload } = parsed;

  // Defense-in-depth tenant isolation check: ignore any event not matching active orgId
  if (payload.organizationId !== expectedOrgId) {
    return;
  }

  const resolvedType =
    typeof payload.type === 'string' && payload.type.length > 0 ? payload.type : eventName;

  if (!resolvedType || resolvedType === 'connected' || resolvedType === 'system.ping') {
    return;
  }

  onEvent?.(payload);

  const keys = getInvalidationQueryKeys(resolvedType, expectedOrgId);
  for (const queryKey of keys) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

export function useRealtimeEvents(options: UseRealtimeEventsOptions = {}): UseRealtimeEventsResult {
  const { activeOrganization, isAuthenticated } = useAuth();
  const queryClient = useQueryClient();

  const orgId =
    options.organizationId !== undefined
      ? options.organizationId
      : (activeOrganization?.id ?? null);
  const enabled = options.enabled ?? isAuthenticated;
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;

  const [connectionStatus, setConnectionStatus] = useState<RealtimeConnectionStatus>('offline');
  const onEventRef = useRef<UseRealtimeEventsOptions['onEvent']>(options.onEvent);

  useEffect(() => {
    onEventRef.current = options.onEvent;
  }, [options.onEvent]);

  useEffect(() => {
    if (!enabled || !orgId) {
      setConnectionStatus('offline');
      return;
    }

    const initialToken = apiClient.getAccessToken();
    if (!initialToken) {
      setConnectionStatus('offline');
      return;
    }

    let cancelled = false;
    let attempt = 0;
    let hasRetriedRefresh = false;
    let activeController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const abortActiveStream = () => {
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
    };

    const scheduleReconnect = () => {
      if (cancelled) {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setConnectionStatus('offline');
        return;
      }
      setConnectionStatus('reconnecting');
      const delay = Math.min(initialBackoffMs * 2 ** attempt, maxBackoffMs);
      attempt += 1;
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (cancelled) {
        return;
      }

      const token = apiClient.getAccessToken();
      if (!token) {
        setConnectionStatus('offline');
        return;
      }

      abortActiveStream();
      const controller = new AbortController();
      activeController = controller;

      try {
        const response = await fetch(`${getApiBaseUrl()}/organizations/${orgId}/events/stream`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
          },
          credentials: 'include',
          signal: controller.signal,
        });

        if (cancelled) {
          return;
        }

        if (response.status === 401) {
          if (hasRetriedRefresh) {
            setConnectionStatus('offline');
            return;
          }
          hasRetriedRefresh = true;
          setConnectionStatus('reconnecting');
          const refreshedToken = await apiClient.refreshAccessToken();
          if (cancelled || !refreshedToken) {
            setConnectionStatus('offline');
            return;
          }
          void connect();
          return;
        }

        if (response.status === 403) {
          setConnectionStatus('offline');
          return;
        }

        if (!response.ok || !response.body) {
          scheduleReconnect();
          return;
        }

        attempt = 0;
        hasRetriedRefresh = false;
        setConnectionStatus('connected');

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        try {
          while (!cancelled) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? '';

            for (const frame of frames) {
              handleSseFrame(frame, orgId, queryClient, onEventRef.current);
            }
          }

          if (!cancelled) {
            buffer += decoder.decode();
            if (buffer.trim().length > 0) {
              handleSseFrame(buffer, orgId, queryClient, onEventRef.current);
            }
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Reader may already be released/closed
          }
        }

        if (!cancelled && !controller.signal.aborted) {
          scheduleReconnect();
        }
      } catch {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        scheduleReconnect();
      }
    };

    const handleOffline = () => {
      clearReconnectTimer();
      abortActiveStream();
      setConnectionStatus('offline');
    };

    const handleOnline = () => {
      if (cancelled) {
        return;
      }
      clearReconnectTimer();
      attempt = 0;
      setConnectionStatus('reconnecting');
      void connect();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('offline', handleOffline);
      window.addEventListener('online', handleOnline);
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setConnectionStatus('offline');
    } else {
      void connect();
    }

    return () => {
      cancelled = true;
      clearReconnectTimer();
      abortActiveStream();
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', handleOffline);
        window.removeEventListener('online', handleOnline);
      }
    };
  }, [enabled, orgId, queryClient, initialBackoffMs, maxBackoffMs]);

  return { connectionStatus };
}

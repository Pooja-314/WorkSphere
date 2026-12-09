import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient, getApiBaseUrl } from '@/lib/apiClient';
import {
  useRealtimeEvents,
  type RealtimeEventPayload,
  type UseRealtimeEventsOptions,
} from '@/lib/useRealtimeEvents';

const mockAuthState = {
  activeOrganization: {
    id: '20000000-0000-4000-8000-000000000001',
    name: 'Acme Alpha',
    slug: 'acme-alpha',
    role: 'OWNER' as const,
  } as { id: string; name: string; slug: string; role: 'OWNER' } | null,
  isAuthenticated: true,
};

vi.mock('@/lib/authContext', () => ({
  useAuth: () => mockAuthState,
}));

interface ControlledSseStream {
  response: Response;
  push: (chunk: string) => void;
  close: () => void;
  error: (err: unknown) => void;
}

function createControlledSseStream(): ControlledSseStream {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
  });

  const response = new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });

  return {
    response,
    push: (chunk: string) => {
      controllerRef?.enqueue(encoder.encode(chunk));
    },
    close: () => {
      controllerRef?.close();
    },
    error: (err: unknown) => {
      controllerRef?.error(err);
    },
  };
}

function RealtimeHarness({ options }: { options?: UseRealtimeEventsOptions }) {
  const { connectionStatus } = useRealtimeEvents(options);
  return <div data-testid="hook-status">{connectionStatus}</div>;
}

describe('useRealtimeEvents (Authenticated SSE + TanStack Query Invalidation)', () => {
  const orgOne = '20000000-0000-4000-8000-000000000001';
  const orgTwo = '20000000-0000-4000-8000-000000000002';

  beforeEach(() => {
    mockAuthState.activeOrganization = {
      id: orgOne,
      name: 'Acme Alpha',
      slug: 'acme-alpha',
      role: 'OWNER',
    };
    mockAuthState.isAuthenticated = true;
    apiClient.setAccessToken('test-jwt-access-token');
  });

  afterEach(() => {
    apiClient.setAccessToken(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('subscribes to org-scoped SSE stream with Bearer Authorization header and never puts token in URL', async () => {
    const sse = createControlledSseStream();
    const fetchMock = vi.fn().mockResolvedValueOnce(sse.response);
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('connected');
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${getApiBaseUrl()}/organizations/${orgOne}/events/stream`);
    expect(url).not.toContain('test-jwt-access-token');
    expect(url).not.toContain('token=');
    expect(init.credentials).toBe('include');
    expect(init.headers).toEqual({
      Authorization: 'Bearer test-jwt-access-token',
      Accept: 'text/event-stream',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);

    unmount();
    expect(init.signal?.aborted).toBe(true);
  });

  it('invalidates relevant TanStack Query caches on valid org-matching events including chunked frames', async () => {
    const sse = createControlledSseStream();
    const fetchMock = vi.fn().mockResolvedValueOnce(sse.response);
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const receivedEvents: RealtimeEventPayload[] = [];

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness
          options={{
            onEvent: (evt) => receivedEvents.push(evt),
          }}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('connected');
    });

    // Initial connected handshake should not invalidate caches
    act(() => {
      sse.push(
        `event: connected\ndata: ${JSON.stringify({ organizationId: orgOne, userId: 'u-1' })}\n\n`,
      );
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Task event split across two chunks
    const taskPayload = JSON.stringify({
      id: 'evt-1',
      type: 'task.updated',
      organizationId: orgOne,
      data: { taskId: 't-1' },
    });
    act(() => {
      sse.push(`event: task.updated\ndata: ${taskPayload.slice(0, 20)}`);
      sse.push(`${taskPayload.slice(20)}\n\n`);
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', orgOne] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['analytics-overview', orgOne] });
    });

    // Project event
    act(() => {
      sse.push(
        `data: ${JSON.stringify({
          id: 'evt-2',
          type: 'project.updated',
          organizationId: orgOne,
          data: { projectId: 'p-1' },
        })}\n\n`,
      );
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects', orgOne] });
    });

    // Notification event
    act(() => {
      sse.push(
        `data: ${JSON.stringify({
          id: 'evt-3',
          type: 'notification.created',
          organizationId: orgOne,
          data: { notificationId: 'n-1' },
        })}\n\n`,
      );
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications', orgOne] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['unread-count', orgOne] });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['notifications', 'unread-count', orgOne],
      });
    });

    expect(receivedEvents).toHaveLength(3);
    unmount();
  });

  it('ignores cross-org events and does not invalidate active org caches', async () => {
    const sse = createControlledSseStream();
    const fetchMock = vi.fn().mockResolvedValueOnce(sse.response);
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const onEvent = vi.fn();

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness options={{ onEvent }} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('connected');
    });

    act(() => {
      sse.push(
        `event: task.created\ndata: ${JSON.stringify({
          id: 'evt-cross-org',
          type: 'task.created',
          organizationId: orgTwo,
          data: { taskId: 'foreign-task' },
        })}\n\n`,
      );
      sse.push(
        `event: task.created\ndata: ${JSON.stringify({
          id: 'evt-matching-org',
          type: 'task.created',
          organizationId: orgOne,
          data: { taskId: 'local-task' },
        })}\n\n`,
      );
    });

    await waitFor(() => {
      expect(onEvent).toHaveBeenCalledTimes(1);
    });

    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'evt-matching-org', organizationId: orgOne }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', orgOne] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', orgTwo] });

    unmount();
  });

  it('transitions through reconnecting and offline states and recovers on reconnect', async () => {
    const sseRecovered = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network dropped'))
      .mockResolvedValueOnce(sseRecovered.response);
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness options={{ initialBackoffMs: 25, maxBackoffMs: 100 }} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('reconnecting');
    });

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('connected');
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Simulate browser offline event
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('offline');
    });

    unmount();
  });

  it('stays offline without calling fetch when no access token is available', () => {
    apiClient.setAccessToken(null);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('hook-status')).toHaveTextContent('offline');
    expect(fetchMock).not.toHaveBeenCalled();

    unmount();
  });

  it('aborts previous org stream cleanly and opens a single new stream on orgId switch', async () => {
    const sseOne = createControlledSseStream();
    const sseTwo = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sseOne.response)
      .mockResolvedValueOnce(sseTwo.response);
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness options={{ organizationId: orgOne }} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('connected');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstSignal = (fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.signal;
    expect(firstSignal?.aborted).toBe(false);

    rerender(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness options={{ organizationId: orgTwo }} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    expect(firstSignal?.aborted).toBe(true);
    const [secondUrl, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(secondUrl).toBe(`${getApiBaseUrl()}/organizations/${orgTwo}/events/stream`);
    expect(secondInit.signal?.aborted).toBe(false);

    unmount();
    expect(secondInit.signal?.aborted).toBe(true);
  });

  it('refreshes expired access token on 401 and reconnects SSE stream once', async () => {
    const sseRecovered = createControlledSseStream();
    const fetchMock = vi
      .fn()
      // 1st SSE attempt returns 401 (expired token)
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'expired' }), { status: 401 }))
      // /auth/refresh succeeds with a rotated access token
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'rotated-fresh-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      // 2nd SSE attempt succeeds with rotated token
      .mockResolvedValueOnce(sseRecovered.response);
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('connected');
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [refreshUrl, refreshInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(refreshUrl).toBe(`${getApiBaseUrl()}/auth/refresh`);
    expect(refreshInit.method).toBe('POST');
    expect(refreshInit.credentials).toBe('include');

    const [retryUrl, retryInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(retryUrl).toBe(`${getApiBaseUrl()}/organizations/${orgOne}/events/stream`);
    expect(retryUrl).not.toContain('rotated-fresh-token');
    expect((retryInit.headers as Record<string, string>).Authorization).toBe(
      'Bearer rotated-fresh-token',
    );

    unmount();
  });

  it('transitions to offline and triggers onUnauthorized when refresh fails after 401', async () => {
    const onUnauthorized = vi.fn();
    apiClient.setOnUnauthorized(onUnauthorized);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'expired' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'revoked' }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('hook-status')).toHaveTextContent('offline');
    expect(apiClient.getAccessToken()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    apiClient.setOnUnauthorized(null);
    unmount();
  });

  it('stops reconnecting without infinite retry on repeated 401 after refresh', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'still-rejected-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness options={{ initialBackoffMs: 20, maxBackoffMs: 40 }} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    await new Promise((r) => setTimeout(r, 80));

    // Must NOT loop infinitely after the single refresh retry fails with 401
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('hook-status')).toHaveTextContent('offline');

    unmount();
  });

  it('deduplicates concurrent refresh attempts across SSE and apiClient', async () => {
    const sseRecovered = createControlledSseStream();
    let resolveRefresh!: (res: Response) => void;
    const refreshPromise = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });

    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith('/auth/refresh')) {
        return refreshPromise;
      }
      if (url.includes('/events/stream')) {
        const streamCalls = fetchMock.mock.calls.filter(([u]) =>
          String(u).includes('/events/stream'),
        ).length;
        if (streamCalls === 1) {
          return Promise.resolve(new Response('{}', { status: 401 }));
        }
        return Promise.resolve(sseRecovered.response);
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh')).length).toBe(
        1,
      );
    });

    // Trigger a concurrent refresh from REST client while SSE refresh is still in-flight
    const concurrentRefresh = apiClient.refreshAccessToken();

    resolveRefresh(
      new Response(JSON.stringify({ accessToken: 'shared-single-flight-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const tokenFromRest = await concurrentRefresh;
    expect(tokenFromRest).toBe('shared-single-flight-token');

    await waitFor(() => {
      expect(screen.getByTestId('hook-status')).toHaveTextContent('connected');
    });

    const refreshCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh'));
    expect(refreshCalls).toHaveLength(1);

    unmount();
  });

  it('transitions to offline on HTTP 403 without invoking POST /auth/refresh', async () => {
    const onUnauthorized = vi.fn();
    apiClient.setOnUnauthorized(onUnauthorized);

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'No access' } }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeHarness options={{ initialBackoffMs: 20, maxBackoffMs: 40 }} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    await new Promise((r) => setTimeout(r, 80));

    expect(screen.getByTestId('hook-status')).toHaveTextContent('offline');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const refreshCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh'));
    expect(refreshCalls).toHaveLength(0);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(apiClient.getAccessToken()).toBe('test-jwt-access-token');

    apiClient.setOnUnauthorized(null);
    unmount();
  });
});

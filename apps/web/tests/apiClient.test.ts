import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, isConcurrencyConflict } from '@/lib/apiClient';

function jsonResponse(body: unknown, status = 200, requestId = 'req-test-1'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
    },
  });
}

describe('ApiClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches Bearer token, credentials include, and captures X-Request-Id', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 200, 'req-header-42'));

    const client = new ApiClient('http://localhost:4000/api/v1');
    client.setAccessToken('access-token-1');

    const res = await client.get<{ ok: boolean }>('/organizations');
    expect(res).toEqual({ ok: true });
    expect(client.getLastRequestId()).toBe('req-header-42');

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://localhost:4000/api/v1/organizations');
    expect(init?.credentials).toBe('include');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer access-token-1');
  });

  it('automatically refreshes token on 401 and retries the original request once', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: 'TOKEN_EXPIRED', message: 'Expired', requestId: 'req-1' } },
          401,
          'req-1',
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ accessToken: 'new-access-token' }, 200, 'req-2'))
      .mockResolvedValueOnce(jsonResponse({ projects: [] }, 200, 'req-3'));

    const client = new ApiClient('http://localhost:4000/api/v1');
    client.setAccessToken('stale-token');

    const data = await client.get<{ projects: unknown[] }>('/organizations/org-1/projects');
    expect(data).toEqual({ projects: [] });
    expect(client.getAccessToken()).toBe('new-access-token');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://localhost:4000/api/v1/auth/refresh');
  });

  it('throws structured ApiError on 409 OPTIMISTIC_CONCURRENCY_CONFLICT', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: 'OPTIMISTIC_CONCURRENCY_CONFLICT',
            message: 'Task was updated by another request',
            requestId: 'req-409',
          },
        },
        409,
        'req-409',
      ),
    );

    const client = new ApiClient('http://localhost:4000/api/v1');

    try {
      await client.patch('/organizations/org-1/tasks/t-1', { version: 1, status: 'DONE' });
      expect.fail('Expected ApiError to be thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect(isConcurrencyConflict(err)).toBe(true);
      expect((err as ApiError).requestId).toBe('req-409');
    }
  });
});

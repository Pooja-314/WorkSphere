import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from '@/lib/apiClient';
import { safeNextPath } from '@/lib/nextPath';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const unauthorized = () => json({ error: { code: 'UNAUTHORIZED', message: 'Sign in' } }, 401);

describe('Session renewal', () => {
  const onUnauthorized = vi.fn();
  let client: ApiClient;

  beforeEach(() => {
    onUnauthorized.mockClear();
    client = new ApiClient('http://api.test/api/v1');
    client.setOnUnauthorized(onUnauthorized);
    client.setAccessToken('expired');
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps the person signed in when the network drops during a renewal', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(unauthorized())
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await expect(client.get('/organizations')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('signs the person out when the server says the session is over', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => unauthorized());
    await expect(client.get('/organizations')).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('renews once for simultaneous requests and holds the cross-tab lock while doing it', async () => {
    const request = vi.fn((_name: string, task: () => Promise<unknown>) => task());
    vi.stubGlobal('navigator', { ...navigator, locks: { request } });
    let renewals = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/auth/refresh')) {
        renewals += 1;
        return json({ user: { id: 'u' }, accessToken: 'fresh' });
      }
      const sent = (init?.headers as Record<string, string>).Authorization;
      return sent === 'Bearer fresh' ? json({ ok: true }) : unauthorized();
    });

    await expect(Promise.all([client.get('/a'), client.get('/b')])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(renewals).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toBe('worksphere:refresh');
    vi.unstubAllGlobals();
  });

  it('retries a file upload after renewing an expired token', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(json({ user: { id: 'u' }, accessToken: 'fresh' }))
      .mockResolvedValueOnce(json({ attachment: { id: 'a' } }, 201));
    const file = new File(['x'], 'नोट्स.txt', { type: 'text/plain' });

    await expect(client.uploadFile('/tasks/1/attachments', file)).resolves.toEqual({
      attachment: { id: 'a' },
    });
    const last = fetchMock.mock.calls[2]![1]!;
    expect(last.body).toBe(file);
    expect((last.headers as Record<string, string>)['X-File-Name']).toBe(
      encodeURIComponent('नोट्स.txt'),
    );
  });
});

describe('safeNextPath', () => {
  it.each([
    ['/tasks?state=overdue', '/tasks?state=overdue'],
    ['/invitations/accept', '/invitations/accept'],
    [null, '/dashboard'],
    ['https://evil.test/x', '/dashboard'],
    ['//evil.test/x', '/dashboard'],
    ['/\\evil.test/x', '/dashboard'],
    ['/\t/evil.test/x', '/dashboard'],
    ['javascript:alert(1)', '/dashboard'],
  ])('%s goes to %s', (raw, expected) => {
    expect(safeNextPath(raw)).toBe(expected);
  });
});

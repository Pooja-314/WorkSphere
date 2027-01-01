import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ForgetDataOnSignOut } from '@/components/AppProviders';
import { apiClient } from '@/lib/apiClient';
import { useAuth, type AuthContextValue } from '@/lib/authContext';
import { safeNextPath } from '@/lib/nextPath';
import { getAll } from '@/lib/queries';

vi.mock('@/lib/authContext', () => ({ useAuth: vi.fn(), AuthProvider: () => null }));
afterEach(() => vi.restoreAllMocks());

describe('Return address after sign-in', () => {
  it.each([
    '//evil.test',
    '/.//evil.test',
    '/x/..//evil.test',
    '/\\\\evil.test',
    'https://evil.test',
    'javascript:alert(1)',
  ])('%s cannot lead to another site', (raw) => {
    expect(safeNextPath(raw)).toBe('/dashboard');
  });

  it('keeps an ordinary page with its filters', () => {
    expect(safeNextPath('/tasks?state=overdue')).toBe('/tasks?state=overdue');
  });
});

describe('Data kept in the browser', () => {
  it('is forgotten when the person signed in changes', () => {
    const client = new QueryClient();
    const as = (id: string | null) =>
      vi.mocked(useAuth).mockReturnValue({ user: id && { id } } as unknown as AuthContextValue);
    const tree = () => (
      <QueryClientProvider client={client}>
        <ForgetDataOnSignOut />
      </QueryClientProvider>
    );
    as('a');
    const view = render(tree());
    client.setQueryData(['notifications', 'org'], 'for a');
    view.rerender(tree());
    expect(client.getQueryData(['notifications', 'org'])).toBe('for a');
    as(null);
    view.rerender(tree());
    expect(client.getQueryData(['notifications', 'org'])).toBeUndefined();
  });
});

describe('Long lists', () => {
  it('are read to the end', async () => {
    const all = Array.from({ length: 230 }, (_, i) => i);
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      const offset = Number(new URL(path, 'http://x').searchParams.get('offset') ?? 0);
      return { items: all.slice(offset, offset + 100), pagination: { total: 230 } } as never;
    });
    expect((await getAll<'items', number>('/list?a=1', 'items')).items).toEqual(all);
  });
});

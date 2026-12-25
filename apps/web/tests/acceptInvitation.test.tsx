import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AcceptInvitationPage from '@/app/invitations/accept/page';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth, type AuthContextValue } from '@/lib/authContext';

const replace = vi.fn();
let params = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => params,
}));
const router = { replace };
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/lib/authContext', () => ({ useAuth: vi.fn() }));

const switchOrganization = vi.fn();

function signedIn(user: { email: string } | null) {
  vi.mocked(useAuth).mockReturnValue({
    user,
    isLoading: false,
    sessionError: null,
    reloadOrganizations: vi.fn(),
    switchOrganization,
    logout: vi.fn(),
  } as unknown as AuthContextValue);
}

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AcceptInvitationPage />
    </QueryClientProvider>,
  );
}

describe('Accepting an invitation', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    params = new URLSearchParams('token=a-secret-invitation-token');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    replace.mockClear();
    switchOrganization.mockClear();
  });

  it('takes the token out of the address bar and sends new people to sign in', async () => {
    signedIn(null);
    renderPage();
    expect(await screen.findByRole('link', { name: 'Create an account' })).toHaveAttribute(
      'href',
      '/register?next=%2Finvitations%2Faccept',
    );
    expect(replace).toHaveBeenCalledWith('/invitations/accept');
  });

  it('joins, opens that organization and forgets the token', async () => {
    signedIn({ email: 'new@acme.test' });
    const post = vi.spyOn(apiClient, 'post').mockImplementation(async (path) =>
      path === '/invitations/validate'
        ? {
            invitation: {
              email: 'new@acme.test',
              organizationId: 'org-1',
              role: 'TEAM_MEMBER',
              expiresAt: '2026-12-30T00:00:00.000Z',
            },
          }
        : {},
    );
    renderPage();
    expect(await screen.findByText('Team member')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Join organization' }));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dashboard'));
    expect(post).toHaveBeenCalledWith('/invitations/accept', {
      token: 'a-secret-invitation-token',
    });
    expect(switchOrganization).toHaveBeenCalledWith('org-1');
    expect(window.sessionStorage).toHaveLength(0);
  });

  it('explains when the invitation belongs to another address', async () => {
    signedIn({ email: 'someone@else.test' });
    vi.spyOn(apiClient, 'post').mockRejectedValue(
      new ApiError({ status: 403, code: 'INVITATION_EMAIL_MISMATCH', message: 'x' }),
    );
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(/different email address/);
    expect(screen.getByRole('button', { name: 'Use another account' })).toBeInTheDocument();
  });
});

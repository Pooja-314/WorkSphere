import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreateOrganizationForm,
  generateOrganizationSlug,
} from '@/components/CreateOrganizationForm';
import { apiClient, ApiError } from '@/lib/apiClient';
import { AuthProvider, useAuth } from '@/lib/authContext';

const pushMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: vi.fn(),
  }),
}));

function renderWithQuery(ui: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return {
    queryClient,
    ...render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>),
  };
}

function AuthCreateHarness() {
  const { activeOrganization, activeRole, organizations, isLoading } = useAuth();
  if (isLoading) {
    return <div>Loading auth...</div>;
  }
  return (
    <div>
      <div data-testid="org-count">{organizations.length}</div>
      <div data-testid="active-org-id">{activeOrganization?.id ?? 'none'}</div>
      <div data-testid="active-org-role">{activeRole ?? 'none'}</div>
      <CreateOrganizationForm />
    </div>
  );
}

describe('CreateOrganizationForm & AuthProvider.createOrganization', () => {
  beforeEach(() => {
    pushMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('generates clean lowercase slugs from organization names', () => {
    expect(generateOrganizationSlug('Acme Engineering Corp!')).toBe('acme-engineering-corp');
    expect(generateOrganizationSlug('  My   Team 2026  ')).toBe('my-team-2026');
    expect(generateOrganizationSlug('---Alpha___Beta---')).toBe('alpha-beta');
  });

  it('auto-populates slug from name and stops auto-updating once slug is manually edited', async () => {
    const user = userEvent.setup();
    vi.spyOn(apiClient, 'post').mockRejectedValueOnce(
      new ApiError({ status: 401, code: 'UNAUTHORIZED', message: 'Not signed in' }),
    );

    renderWithQuery(
      <AuthProvider>
        <AuthCreateHarness />
      </AuthProvider>,
    );

    const nameInput = await screen.findByLabelText(/organization name/i);
    const slugInput = screen.getByLabelText(/organization slug/i);

    await user.type(nameInput, 'Acme Labs');
    expect(slugInput).toHaveValue('acme-labs');

    await user.clear(slugInput);
    await user.type(slugInput, 'custom-slug');
    await user.type(nameInput, ' Inc');

    expect(slugInput).toHaveValue('custom-slug');
  });

  it('displays client-side validation errors for invalid name and slug without calling the API', async () => {
    const user = userEvent.setup();
    const postSpy = vi
      .spyOn(apiClient, 'post')
      .mockRejectedValueOnce(
        new ApiError({ status: 401, code: 'UNAUTHORIZED', message: 'Not signed in' }),
      );

    renderWithQuery(
      <AuthProvider>
        <AuthCreateHarness />
      </AuthProvider>,
    );

    const nameInput = await screen.findByLabelText(/organization name/i);
    const slugInput = screen.getByLabelText(/organization slug/i);

    await user.type(nameInput, 'A');
    await user.clear(slugInput);
    await user.type(slugInput, 'Invalid_Slug!');
    await user.click(screen.getByRole('button', { name: /create organization/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/validation errors/i);
    expect(screen.getByText(/organization name must be at least 2 characters/i)).toBeInTheDocument();
    expect(
      screen.getByText(/slug must contain only lowercase letters, numbers, and hyphens/i),
    ).toBeInTheDocument();

    // Only the initial /auth/refresh call should have been made
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('creates an organization via POST /organizations, updates AuthContext with OWNER role, and redirects to /dashboard', async () => {
    const user = userEvent.setup();
    const createdOrg = {
      id: '20000000-0000-4000-8000-000000000099',
      name: 'Nova Robotics',
      slug: 'nova-robotics',
      planTier: 'FREE',
      role: 'OWNER' as const,
      joinedAt: '2026-12-09T00:00:00.000Z',
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };

    const postSpy = vi.spyOn(apiClient, 'post').mockImplementation(async (path) => {
      if (path === '/auth/refresh') {
        return {
          user: {
            id: '10000000-0000-4000-8000-000000000001',
            email: 'founder@nova.test',
            fullName: 'Nova Founder',
            isPlatformAdmin: false,
            isActive: true,
            createdAt: '2026-12-09T00:00:00.000Z',
          },
          accessToken: 'jwt-token',
        };
      }
      if (path === '/organizations') {
        return { organization: createdOrg, requestId: 'req-1' };
      }
      throw new Error(`Unexpected POST ${path}`);
    });

    const getSpy = vi
      .spyOn(apiClient, 'get')
      .mockResolvedValueOnce({ organizations: [] })
      .mockResolvedValueOnce({ organizations: [createdOrg] });

    renderWithQuery(
      <AuthProvider>
        <AuthCreateHarness />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('org-count')).toHaveTextContent('0');
      expect(screen.getByTestId('active-org-id')).toHaveTextContent('none');
    });

    await user.type(screen.getByLabelText(/organization name/i), 'Nova Robotics');
    expect(screen.getByLabelText(/organization slug/i)).toHaveValue('nova-robotics');

    await user.click(screen.getByRole('button', { name: /create organization/i }));

    await waitFor(() => {
      expect(screen.getByTestId('org-count')).toHaveTextContent('1');
      expect(screen.getByTestId('active-org-id')).toHaveTextContent(createdOrg.id);
      expect(screen.getByTestId('active-org-role')).toHaveTextContent('OWNER');
    });

    expect(postSpy).toHaveBeenCalledWith('/organizations', {
      name: 'Nova Robotics',
      slug: 'nova-robotics',
    });
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(pushMock).toHaveBeenCalledWith('/dashboard');
  });

  it('displays a meaningful inline conflict error when the slug already exists (409)', async () => {
    const user = userEvent.setup();

    vi.spyOn(apiClient, 'post').mockImplementation(async (path) => {
      if (path === '/auth/refresh') {
        return {
          user: {
            id: '10000000-0000-4000-8000-000000000001',
            email: 'founder@nova.test',
            fullName: 'Nova Founder',
            isPlatformAdmin: false,
            isActive: true,
            createdAt: '2026-12-09T00:00:00.000Z',
          },
          accessToken: 'jwt-token',
        };
      }
      if (path === '/organizations') {
        throw new ApiError({
          status: 409,
          code: 'ORGANIZATION_SLUG_EXISTS',
          message: 'An organization with this slug already exists',
        });
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    vi.spyOn(apiClient, 'get').mockResolvedValue({ organizations: [] });

    renderWithQuery(
      <AuthProvider>
        <AuthCreateHarness />
      </AuthProvider>,
    );

    const nameInput = await screen.findByLabelText(/organization name/i);
    await user.type(nameInput, 'Acme Alpha');
    await user.click(screen.getByRole('button', { name: /create organization/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /an organization with this slug already exists/i,
    );
    expect(screen.getByText(/this slug is already taken/i)).toBeInTheDocument();
    expect(pushMock).not.toHaveBeenCalled();
  });
});

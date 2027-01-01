import React from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrganizationRole } from '@worksphere/shared-types';
import OrganizationPage from '@/app/(dashboard)/organization/page';
import { Toaster } from '@/components/ui';
import { createQueryClient } from '@/lib/queryClient';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';

vi.mock('@/lib/authContext', () => ({
  useAuth: vi.fn(),
}));

const ORG_ID = '20000000-0000-4000-8000-000000000001';
const OWNER_USER_ID = '10000000-0000-4000-8000-000000000001';
const MEMBER_USER_ID = '10000000-0000-4000-8000-000000000002';
const INVITATION_ID = '30000000-0000-4000-8000-000000000001';
const TEAM_ID = '40000000-0000-4000-8000-000000000001';

const MOCK_ORG = {
  id: ORG_ID,
  name: 'Acme Alpha',
  slug: 'acme-alpha',
  planTier: 'PRO',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const MOCK_MEMBERS = [
  {
    id: 'm-1',
    organizationId: ORG_ID,
    userId: OWNER_USER_ID,
    email: 'alice@acme.test',
    fullName: 'Alice Owner',
    role: 'OWNER' as OrganizationRole,
    isActive: true,
    joinedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'm-2',
    organizationId: ORG_ID,
    userId: MEMBER_USER_ID,
    email: 'bob@acme.test',
    fullName: 'Bob Member',
    role: 'TEAM_MEMBER' as OrganizationRole,
    isActive: true,
    joinedAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
];

const MOCK_INVITATIONS = [
  {
    id: INVITATION_ID,
    organizationId: ORG_ID,
    email: 'pending@acme.test',
    role: 'PROJECT_MANAGER' as OrganizationRole,
    invitedById: OWNER_USER_ID,
    expiresAt: '2099-01-01T00:00:00.000Z',
    acceptedAt: null,
    createdAt: '2026-01-05T00:00:00.000Z',
  },
];

const MOCK_TEAMS = [
  {
    id: TEAM_ID,
    organizationId: ORG_ID,
    name: 'Core Platform',
    description: 'Backend and infrastructure',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
  },
];

function mockAuthState(role: OrganizationRole | null, hasOrg = true) {
  vi.mocked(useAuth).mockReturnValue({
    user: {
      id: OWNER_USER_ID,
      email: 'alice@acme.test',
      fullName: 'Alice Owner',
      isPlatformAdmin: false,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    organizations: hasOrg
      ? [
          {
            id: ORG_ID,
            name: 'Acme Alpha',
            slug: 'acme-alpha',
            role: role ?? 'TEAM_MEMBER',
          },
        ]
      : [],
    activeOrganization: hasOrg
      ? {
          id: ORG_ID,
          name: 'Acme Alpha',
          slug: 'acme-alpha',
          role: role ?? 'TEAM_MEMBER',
        }
      : null,
    activeRole: hasOrg ? role : null,
    isLoading: false,
    isAuthenticated: true,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    createOrganization: vi.fn(),
    switchOrganization: vi.fn(),
    refreshSession: vi.fn(),
    sessionError: null,
    reloadOrganizations: vi.fn().mockResolvedValue(undefined),
    updateProfile: vi.fn(),
  });
}

function mockDefaultGetEndpoints(overrides?: {
  org?: typeof MOCK_ORG;
  members?: typeof MOCK_MEMBERS;
  invitations?: typeof MOCK_INVITATIONS;
  teams?: typeof MOCK_TEAMS;
}) {
  return vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
    if (path === `/organizations/${ORG_ID}`) {
      return { organization: overrides?.org ?? MOCK_ORG };
    }
    if (path === `/organizations/${ORG_ID}/members`) {
      return { members: overrides?.members ?? MOCK_MEMBERS };
    }
    if (path === `/organizations/${ORG_ID}/invitations`) {
      return { invitations: overrides?.invitations ?? MOCK_INVITATIONS };
    }
    if (path.startsWith(`/organizations/${ORG_ID}/teams?`)) {
      return {
        teams: overrides?.teams ?? MOCK_TEAMS,
        pagination: { total: (overrides?.teams ?? MOCK_TEAMS).length, limit: 25, offset: 0 },
      };
    }
    throw new Error(`Unexpected GET path: ${path}`);
  });
}

function renderPage() {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  return render(
    <QueryClientProvider client={queryClient}>
      <OrganizationPage />
      <Toaster />
    </QueryClientProvider>,
  );
}

describe('OrganizationPage (A01 Organization, Members, Invitations & Teams)', () => {
  beforeEach(() => {
    mockAuthState('OWNER');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows OWNER to view and update organization settings', async () => {
    const user = userEvent.setup();
    mockDefaultGetEndpoints();
    const patchSpy = vi.spyOn(apiClient, 'patch').mockResolvedValueOnce({
      organization: { ...MOCK_ORG, name: 'Acme Renamed' },
    });

    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId('org-name-display')).toHaveTextContent('Acme Alpha');
    });
    expect(screen.getByTestId('org-slug-display')).toHaveTextContent('acme-alpha');
    expect(screen.getByTestId('org-plan-display')).toHaveTextContent('Pro');

    const nameInput = screen.getByLabelText(/Update Organization Name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Acme Renamed');
    await user.click(screen.getByRole('button', { name: /Save Name/i }));

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}`, {
        name: 'Acme Renamed',
      });
    });
    expect(screen.getByText(/Organization name saved/i)).toBeInTheDocument();
  });

  it('allows OWNER to update member role and remove members, and surfaces 409 LAST_OWNER_PROTECTED', async () => {
    const user = userEvent.setup();
    mockDefaultGetEndpoints();
    const patchSpy = vi.spyOn(apiClient, 'patch').mockResolvedValueOnce({
      member: { ...MOCK_MEMBERS[1], role: 'PROJECT_MANAGER' },
    });
    const deleteSpy = vi
      .spyOn(apiClient, 'delete')
      .mockResolvedValueOnce({ message: 'Member removed from organization' });
    vi.spyOn(apiClient, 'post').mockRejectedValueOnce(
      new ApiError({
        status: 409,
        code: 'LAST_OWNER_PROTECTED',
        message: 'Cannot leave organization as the last active owner',
      }),
    );

    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Bob Member')).toBeInTheDocument();
    });

    // Change Bob's role to PROJECT_MANAGER
    const bobRoleSelect = screen.getByLabelText('Role for Bob Member');
    await user.selectOptions(bobRoleSelect, 'PROJECT_MANAGER');

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/members/${MEMBER_USER_ID}`, {
        role: 'PROJECT_MANAGER',
      });
    });

    // The last owner tries to leave -> surfaces 409 LAST_OWNER_PROTECTED
    // Nobody removes themselves by accident: that is what leaving is for
    expect(screen.queryByRole('button', { name: 'Remove Alice Owner' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Leave organization' }));
    await user.click(screen.getAllByRole('button', { name: 'Leave organization' })[1]!);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Cannot leave organization as the last active owner',
      );
    });

    // Remove Bob succeeds
    await user.click(screen.getByRole('button', { name: 'Remove Bob Member' }));
    await user.click(screen.getByRole('button', { name: 'Remove member' }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/members/${MEMBER_USER_ID}`);
    });
    expect(screen.getByText(/Member removed from organization/i)).toBeInTheDocument();
  });

  it('allows OWNER to list, create, and revoke invitations', async () => {
    const user = userEvent.setup();
    mockDefaultGetEndpoints();
    const postSpy = vi.spyOn(apiClient, 'post').mockResolvedValueOnce({
      invitation: {
        id: '30000000-0000-4000-8000-000000000002',
        organizationId: ORG_ID,
        email: 'newbie@acme.test',
        role: 'AUDITOR',
        invitedById: OWNER_USER_ID,
        expiresAt: '2099-01-01T00:00:00.000Z',
        acceptedAt: null,
        createdAt: '2026-01-06T00:00:00.000Z',
      },
    });
    const deleteSpy = vi
      .spyOn(apiClient, 'delete')
      .mockResolvedValueOnce({ message: 'Invitation revoked successfully' });

    renderPage();

    await waitFor(() => {
      expect(screen.getByText('pending@acme.test')).toBeInTheDocument();
    });

    await user.type(screen.getByLabelText(/Invite Email/i), 'Newbie@Acme.Test');
    await user.selectOptions(screen.getByLabelText(/^Role$/i), 'AUDITOR');
    await user.click(screen.getByRole('button', { name: /Send Invite/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/invitations`, {
        email: 'newbie@acme.test',
        role: 'AUDITOR',
      });
    });

    await user.click(
      screen.getByRole('button', { name: 'Revoke invitation for pending@acme.test' }),
    );
    await user.click(screen.getByRole('button', { name: 'Withdraw invitation' }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(
        `/organizations/${ORG_ID}/invitations/${INVITATION_ID}`,
      );
    });
  });

  it('allows OWNER and PROJECT_MANAGER to create and delete teams', async () => {
    const user = userEvent.setup();
    mockAuthState('PROJECT_MANAGER');
    const getSpy = mockDefaultGetEndpoints();
    const postSpy = vi.spyOn(apiClient, 'post').mockResolvedValueOnce({
      team: {
        id: '40000000-0000-4000-8000-000000000002',
        organizationId: ORG_ID,
        name: 'Security Engineering',
        description: 'AppSec & compliance',
        createdAt: '2026-01-06T00:00:00.000Z',
        updatedAt: '2026-01-06T00:00:00.000Z',
      },
    });
    const deleteSpy = vi
      .spyOn(apiClient, 'delete')
      .mockResolvedValueOnce({ message: 'Team deleted successfully' });

    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Core Platform')).toBeInTheDocument();
    });

    // PROJECT_MANAGER must not call owner-only invitations endpoint
    expect(getSpy).not.toHaveBeenCalledWith(`/organizations/${ORG_ID}/invitations`);

    await user.type(screen.getByLabelText(/Team Name/i), 'Security Engineering');
    await user.type(screen.getByLabelText(/Description/i), 'AppSec & compliance');
    await user.click(screen.getByRole('button', { name: /Create Team/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/teams`, {
        name: 'Security Engineering',
        description: 'AppSec & compliance',
      });
    });

    await user.click(screen.getByRole('button', { name: 'Delete team Core Platform' }));
    await user.click(screen.getByRole('button', { name: 'Delete team' }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/teams/${TEAM_ID}`);
    });
  });

  it('enforces TEAM_MEMBER read-only boundaries and never calls owner-only invitation endpoints', async () => {
    mockAuthState('TEAM_MEMBER');
    const getSpy = mockDefaultGetEndpoints();

    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId('org-name-display')).toHaveTextContent('Acme Alpha');
      expect(screen.getByText('Bob Member')).toBeInTheDocument();
      expect(screen.getByText('Core Platform')).toBeInTheDocument();
    });

    expect(getSpy).not.toHaveBeenCalledWith(`/organizations/${ORG_ID}/invitations`);
    expect(screen.queryByRole('button', { name: /Save Name/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Role for Bob Member')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Bob Member' })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Invitations$/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create Team/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Delete team Core Platform' }),
    ).not.toBeInTheDocument();
  });

  it('shows Zod validation errors for invalid org name, invitation email, and team name', async () => {
    const user = userEvent.setup();
    mockDefaultGetEndpoints();
    const patchSpy = vi.spyOn(apiClient, 'patch');
    const postSpy = vi.spyOn(apiClient, 'post');

    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId('org-name-display')).toBeInTheDocument();
    });

    // Org name too short
    const orgInput = screen.getByLabelText(/Update Organization Name/i);
    await user.clear(orgInput);
    await user.type(orgInput, 'A');
    await user.click(screen.getByRole('button', { name: /Save Name/i }));
    expect(
      screen.getByText(/Organization name must be at least 2 characters/i),
    ).toBeInTheDocument();
    expect(patchSpy).not.toHaveBeenCalled();

    // Invalid invitation email
    await user.type(screen.getByLabelText(/Invite Email/i), 'not-an-email');
    await user.click(screen.getByRole('button', { name: /Send Invite/i }));
    expect(screen.getByText(/Valid email address is required/i)).toBeInTheDocument();

    // Team name too short
    await user.type(screen.getByLabelText(/Team Name/i), 'X');
    await user.click(screen.getByRole('button', { name: /Create Team/i }));
    expect(screen.getByText(/Team name must be at least 2 characters/i)).toBeInTheDocument();
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('renders loading, empty, and error states appropriately', async () => {
    // 1. Loading state
    vi.spyOn(apiClient, 'get').mockImplementation(() => new Promise(() => {}));
    const { unmount } = renderPage();
    expect(screen.getByText(/Loading organization settings/i)).toBeInTheDocument();
    expect(screen.getByText(/Loading organization members/i)).toBeInTheDocument();
    expect(screen.getByText(/Loading invitations/i)).toBeInTheDocument();
    expect(screen.getByText(/Loading teams/i)).toBeInTheDocument();
    unmount();

    // 2. Empty states
    vi.restoreAllMocks();
    mockAuthState('OWNER');
    mockDefaultGetEndpoints({ members: [], invitations: [], teams: [] });
    const emptyRender = renderPage();
    await waitFor(() => {
      expect(screen.getByText(/No members found/i)).toBeInTheDocument();
      expect(screen.getByText(/No invitations yet/i)).toBeInTheDocument();
      expect(screen.getByText(/No teams yet/i)).toBeInTheDocument();
    });
    emptyRender.unmount();

    // 3. Error state
    vi.restoreAllMocks();
    mockAuthState('OWNER');
    vi.spyOn(apiClient, 'get').mockRejectedValue(
      new ApiError({ status: 500, code: 'INTERNAL_ERROR', message: 'Backend unavailable' }),
    );
    const errorRender = renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Failed to load organization/i)).toBeInTheDocument();
      expect(screen.getByText(/Failed to load members/i)).toBeInTheDocument();
    });
    errorRender.unmount();

    // 4. No active organization
    vi.restoreAllMocks();
    mockAuthState(null, false);
    renderPage();
    expect(screen.getByText(/No active organization/i)).toBeInTheDocument();
  });
});

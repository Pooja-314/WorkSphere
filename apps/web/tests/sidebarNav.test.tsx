import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SidebarNav } from '@/components/SidebarNav';
import type { OrganizationRole, OrganizationSummary, SafeUser } from '@/lib/types';

function buildUser(overrides: Partial<SafeUser> = {}): SafeUser {
  return {
    id: 'user-1',
    email: 'member@acme.test',
    fullName: 'Taylor Dev',
    isPlatformAdmin: false,
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildOrg(role: OrganizationRole): OrganizationSummary {
  return {
    id: 'org-1',
    name: 'Acme Engineering',
    slug: 'acme-engineering',
    role,
  };
}

describe('SidebarNav role-aware visibility', () => {
  it('hides Workflows, Webhooks, Audit Logs, and Platform Admin for TEAM_MEMBER', () => {
    const org = buildOrg('TEAM_MEMBER');
    render(
      <SidebarNav
        user={buildUser()}
        organizations={[org]}
        activeOrganization={org}
        activeRole="TEAM_MEMBER"
        pathname="/dashboard"
        onSwitchOrganization={vi.fn()}
        onLogout={vi.fn()}
      />,
    );

    expect(screen.getByRole('link', { name: /dashboard/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /projects/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /tasks/i })).toBeInTheDocument();
    expect(screen.getByTestId('active-role-badge')).toHaveTextContent('Team member');

    expect(screen.queryByRole('link', { name: /workflows/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /webhooks/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /audit log/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /platform admin/i })).not.toBeInTheDocument();
  });

  it('shows Audit Logs and read-only Webhooks for AUDITOR without Platform Admin', () => {
    const org = buildOrg('AUDITOR');
    render(
      <SidebarNav
        user={buildUser()}
        organizations={[org]}
        activeOrganization={org}
        activeRole="AUDITOR"
        pathname="/audit"
        onSwitchOrganization={vi.fn()}
        onLogout={vi.fn()}
      />,
    );

    expect(screen.getByRole('link', { name: /audit log/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /webhooks/i })).toHaveTextContent('Read only');
    expect(screen.queryByRole('link', { name: /platform admin/i })).not.toBeInTheDocument();
  });

  it('shows Platform Admin console when user.isPlatformAdmin is true', () => {
    const org = buildOrg('OWNER');
    render(
      <SidebarNav
        user={buildUser({ isPlatformAdmin: true })}
        organizations={[org]}
        activeOrganization={org}
        activeRole="OWNER"
        pathname="/platform"
        onSwitchOrganization={vi.fn()}
        onLogout={vi.fn()}
      />,
    );

    expect(screen.getByRole('link', { name: /platform admin/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /audit log/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /webhooks/i })).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-new-org-link')).toHaveAttribute(
      'href',
      '/organizations/new',
    );
  });

  it('shows a prominent Create Organization button when the user has zero organizations', () => {
    render(
      <SidebarNav
        user={buildUser()}
        organizations={[]}
        activeOrganization={null}
        activeRole={null}
        pathname="/dashboard"
        onSwitchOrganization={vi.fn()}
        onLogout={vi.fn()}
      />,
    );

    const switcher = screen.getByLabelText(/organization/i);
    expect(switcher).toBeDisabled();
    expect(switcher).toHaveTextContent('No organizations');

    const cta = screen.getByTestId('sidebar-create-org-cta');
    expect(cta).toBeInTheDocument();
    expect(cta).toHaveTextContent('Create organization');
    expect(cta).toHaveAttribute('href', '/organizations/new');
  });
});

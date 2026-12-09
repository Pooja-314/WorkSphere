'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Mail, Plus, Trash2, UserPlus, Users } from 'lucide-react';
import { z } from 'zod';
import { ORGANIZATION_ROLES, type OrganizationRole } from '@worksphere/shared-types';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';

interface OrganizationDto {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  createdAt: string;
  updatedAt: string;
}

interface MembershipDto {
  id: string;
  organizationId: string;
  userId: string;
  email: string;
  fullName: string;
  role: OrganizationRole;
  isActive: boolean;
  joinedAt: string;
  updatedAt: string;
}

interface SafeInvitationDto {
  id: string;
  organizationId: string;
  email: string;
  role: OrganizationRole;
  invitedById: string;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
}

interface TeamDto {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

const updateOrgSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Organization name must be at least 2 characters')
    .max(120, 'Organization name must be at most 120 characters'),
});

const createInvitationSchema = z.object({
  email: z
    .string()
    .trim()
    .min(3, 'Valid email address is required')
    .max(254, 'Email address is too long')
    .email('Valid email address is required')
    .transform((v) => v.toLowerCase()),
  role: z.enum(ORGANIZATION_ROLES),
});

const createTeamSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Team name must be at least 2 characters')
    .max(100, 'Team name must be at most 100 characters'),
  description: z
    .string()
    .trim()
    .max(500, 'Team description must be at most 500 characters')
    .optional(),
});

function formatRoleLabel(role: OrganizationRole): string {
  return role.replace(/_/g, ' ');
}

function getSafeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

function getInvitationStatus(invitation: SafeInvitationDto): 'ACCEPTED' | 'EXPIRED' | 'PENDING' {
  if (invitation.acceptedAt) {
    return 'ACCEPTED';
  }
  if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
    return 'EXPIRED';
  }
  return 'PENDING';
}

export default function OrganizationPage() {
  const { activeOrganization, activeRole, user } = useAuth();
  const orgId = activeOrganization?.id ?? null;
  const isOwner = activeRole === 'OWNER';
  const canManageTeams = activeRole === 'OWNER' || activeRole === 'PROJECT_MANAGER';
  const queryClient = useQueryClient();

  // Organization settings form state
  const [orgName, setOrgName] = useState(activeOrganization?.name ?? '');
  const [orgFormError, setOrgFormError] = useState<string | null>(null);
  const [orgSuccess, setOrgSuccess] = useState<string | null>(null);

  // Members feedback state
  const [memberError, setMemberError] = useState<string | null>(null);
  const [memberSuccess, setMemberSuccess] = useState<string | null>(null);

  // Invitations form & feedback state
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<OrganizationRole>('TEAM_MEMBER');
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteSuccess, setInviteSuccess] = useState<string | null>(null);

  // Teams form & feedback state
  const [teamName, setTeamName] = useState('');
  const [teamDescription, setTeamDescription] = useState('');
  const [teamError, setTeamError] = useState<string | null>(null);
  const [teamSuccess, setTeamSuccess] = useState<string | null>(null);

  // 1. Organization query
  const {
    data: orgRes,
    isLoading: orgLoading,
    error: orgQueryError,
    refetch: refetchOrg,
  } = useQuery({
    queryKey: ['organization', orgId],
    queryFn: () => apiClient.get<{ organization: OrganizationDto }>(`/organizations/${orgId}`),
    enabled: Boolean(orgId),
  });

  const organization = orgRes?.organization ?? null;

  useEffect(() => {
    if (organization?.name) {
      setOrgName(organization.name);
    } else if (activeOrganization?.name) {
      setOrgName(activeOrganization.name);
    }
  }, [organization?.name, activeOrganization?.name]);

  // 2. Members query
  const {
    data: membersRes,
    isLoading: membersLoading,
    error: membersQueryError,
    refetch: refetchMembers,
  } = useQuery({
    queryKey: ['organization-members', orgId],
    queryFn: () => apiClient.get<{ members: MembershipDto[] }>(`/organizations/${orgId}/members`),
    enabled: Boolean(orgId),
  });

  const members = membersRes?.members ?? [];

  // 3. Invitations query (OWNER only — never called for non-owners)
  const {
    data: invitationsRes,
    isLoading: invitationsLoading,
    error: invitationsQueryError,
    refetch: refetchInvitations,
  } = useQuery({
    queryKey: ['organization-invitations', orgId],
    queryFn: () =>
      apiClient.get<{ invitations: SafeInvitationDto[] }>(`/organizations/${orgId}/invitations`),
    enabled: Boolean(orgId) && isOwner,
  });

  const invitations = invitationsRes?.invitations ?? [];

  // 4. Teams query
  const {
    data: teamsRes,
    isLoading: teamsLoading,
    error: teamsQueryError,
    refetch: refetchTeams,
  } = useQuery({
    queryKey: ['organization-teams', orgId],
    queryFn: () =>
      apiClient.get<{
        teams: TeamDto[];
        pagination?: { total: number; limit: number; offset: number };
      }>(`/organizations/${orgId}/teams`),
    enabled: Boolean(orgId),
  });

  const teams = teamsRes?.teams ?? [];

  // Mutations
  const updateOrgMutation = useMutation({
    mutationFn: (payload: { name: string }) =>
      apiClient.patch<{ organization: OrganizationDto }>(`/organizations/${orgId}`, payload),
    onSuccess: async (data) => {
      queryClient.setQueryData(['organization', orgId], data);
      await queryClient.invalidateQueries({ queryKey: ['organization', orgId] });
      setOrgFormError(null);
      setOrgSuccess('Organization settings updated.');
    },
    onError: (err) => {
      setOrgSuccess(null);
      setOrgFormError(getSafeErrorMessage(err, 'Failed to update organization settings'));
    },
  });

  const updateMemberRoleMutation = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: OrganizationRole }) =>
      apiClient.patch<{ member: MembershipDto }>(`/organizations/${orgId}/members/${userId}`, {
        role,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['organization-members', orgId] });
      setMemberError(null);
      setMemberSuccess('Member role updated.');
    },
    onError: (err) => {
      setMemberSuccess(null);
      setMemberError(getSafeErrorMessage(err, 'Failed to update member role'));
    },
  });

  const removeMemberMutation = useMutation({
    mutationFn: (userId: string) =>
      apiClient.delete<{ message: string }>(`/organizations/${orgId}/members/${userId}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['organization-members', orgId] });
      setMemberError(null);
      setMemberSuccess('Member removed from organization.');
    },
    onError: (err) => {
      setMemberSuccess(null);
      setMemberError(getSafeErrorMessage(err, 'Failed to remove member'));
    },
  });

  const createInvitationMutation = useMutation({
    mutationFn: (payload: { email: string; role: OrganizationRole }) =>
      apiClient.post<{ invitation: SafeInvitationDto }>(
        `/organizations/${orgId}/invitations`,
        payload,
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['organization-invitations', orgId] });
      setInviteEmail('');
      setInviteRole('TEAM_MEMBER');
      setInviteError(null);
      setInviteSuccess('Invitation sent.');
    },
    onError: (err) => {
      setInviteSuccess(null);
      setInviteError(getSafeErrorMessage(err, 'Failed to create invitation'));
    },
  });

  const revokeInvitationMutation = useMutation({
    mutationFn: (invitationId: string) =>
      apiClient.delete<{ message: string }>(`/organizations/${orgId}/invitations/${invitationId}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['organization-invitations', orgId] });
      setInviteError(null);
      setInviteSuccess('Invitation revoked.');
    },
    onError: (err) => {
      setInviteSuccess(null);
      setInviteError(getSafeErrorMessage(err, 'Failed to revoke invitation'));
    },
  });

  const createTeamMutation = useMutation({
    mutationFn: (payload: { name: string; description?: string }) =>
      apiClient.post<{ team: TeamDto }>(`/organizations/${orgId}/teams`, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['organization-teams', orgId] });
      setTeamName('');
      setTeamDescription('');
      setTeamError(null);
      setTeamSuccess('Team created.');
    },
    onError: (err) => {
      setTeamSuccess(null);
      setTeamError(getSafeErrorMessage(err, 'Failed to create team'));
    },
  });

  const deleteTeamMutation = useMutation({
    mutationFn: (teamId: string) =>
      apiClient.delete<{ message: string }>(`/organizations/${orgId}/teams/${teamId}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['organization-teams', orgId] });
      setTeamError(null);
      setTeamSuccess('Team deleted.');
    },
    onError: (err) => {
      setTeamSuccess(null);
      setTeamError(getSafeErrorMessage(err, 'Failed to delete team'));
    },
  });

  // Form handlers
  const handleUpdateOrg = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setOrgSuccess(null);
    const parsed = updateOrgSchema.safeParse({ name: orgName });
    if (!parsed.success) {
      setOrgFormError(parsed.error.issues[0]?.message ?? 'Invalid organization name');
      return;
    }
    setOrgFormError(null);
    updateOrgMutation.mutate(parsed.data);
  };

  const handleCreateInvitation = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setInviteSuccess(null);
    const parsed = createInvitationSchema.safeParse({
      email: inviteEmail,
      role: inviteRole,
    });
    if (!parsed.success) {
      setInviteError(parsed.error.issues[0]?.message ?? 'Invalid invitation details');
      return;
    }
    setInviteError(null);
    createInvitationMutation.mutate(parsed.data);
  };

  const handleCreateTeam = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setTeamSuccess(null);
    const parsed = createTeamSchema.safeParse({
      name: teamName,
      description: teamDescription.trim() ? teamDescription : undefined,
    });
    if (!parsed.success) {
      setTeamError(parsed.error.issues[0]?.message ?? 'Invalid team details');
      return;
    }
    setTeamError(null);
    createTeamMutation.mutate(parsed.data);
  };

  if (!orgId) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Organization</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Manage workspace settings, members, invitations, and teams.
          </p>
        </div>
        <EmptyState
          title="No active organization"
          description="Create your first organization or select one from the workspace switcher to view and manage settings."
          action={
            <Link
              href="/organizations/new"
              className="inline-flex items-center gap-2 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-slate-900"
            >
              <Plus className="h-4 w-4" aria-hidden={true} />
              Create Organization
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Organization</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Manage organization settings, member roles, invitations, and teams.
          </p>
        </div>
        {activeRole && (
          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Your role:</span>
            <StatusBadge value={activeRole} />
          </div>
        )}
      </div>

      {/* 1. Organization Settings */}
      <section
        aria-labelledby="org-settings-heading"
        className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex items-center gap-2.5">
          <Building2 className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden={true} />
          <h2
            id="org-settings-heading"
            className="text-lg font-semibold text-slate-900 dark:text-slate-100"
          >
            Organization Settings
          </h2>
        </div>

        <div className="mt-4">
          {orgLoading ? (
            <LoadingState label="Loading organization settings..." />
          ) : orgQueryError ? (
            <ErrorState
              title="Failed to load organization"
              message={getSafeErrorMessage(orgQueryError, 'Unable to load organization settings')}
              onRetry={() => void refetchOrg()}
            />
          ) : !organization ? (
            <EmptyState
              title="Organization details unavailable"
              description="Organization metadata could not be found."
            />
          ) : (
            <div className="space-y-5">
              <dl className="grid gap-4 sm:grid-cols-3">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-950/40">
                  <dt className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Organization Name
                  </dt>
                  <dd
                    data-testid="org-name-display"
                    className="mt-1 text-sm font-semibold text-slate-900 dark:text-slate-100"
                  >
                    {organization.name}
                  </dd>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-950/40">
                  <dt className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Slug
                  </dt>
                  <dd
                    data-testid="org-slug-display"
                    className="mt-1 font-mono text-sm text-slate-800 dark:text-slate-200"
                  >
                    {organization.slug}
                  </dd>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-950/40">
                  <dt className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Plan Tier
                  </dt>
                  <dd data-testid="org-plan-display" className="mt-1">
                    <StatusBadge value={organization.planTier} />
                  </dd>
                </div>
              </dl>

              {isOwner && (
                <form
                  onSubmit={handleUpdateOrg}
                  noValidate
                  className="border-t border-slate-200 pt-5 dark:border-slate-800"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label
                        htmlFor="org-name-input"
                        className="block text-sm font-medium text-slate-700 dark:text-slate-300"
                      >
                        Update Organization Name
                      </label>
                      <input
                        id="org-name-input"
                        type="text"
                        value={orgName}
                        onChange={(e) => setOrgName(e.target.value)}
                        className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                        placeholder="Organization name"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={updateOrgMutation.isPending}
                      className="inline-flex items-center justify-center rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50"
                    >
                      {updateOrgMutation.isPending ? 'Saving...' : 'Save Name'}
                    </button>
                  </div>
                  {orgFormError && (
                    <p
                      role="alert"
                      className="mt-2 text-sm font-medium text-red-600 dark:text-red-400"
                    >
                      {orgFormError}
                    </p>
                  )}
                  {orgSuccess && (
                    <p
                      role="status"
                      className="mt-2 text-sm font-medium text-emerald-700 dark:text-emerald-400"
                    >
                      {orgSuccess}
                    </p>
                  )}
                </form>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 2. Members & Role Management */}
      <section
        aria-labelledby="org-members-heading"
        className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Users className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden={true} />
            <h2
              id="org-members-heading"
              className="text-lg font-semibold text-slate-900 dark:text-slate-100"
            >
              Members &amp; Role Management
            </h2>
          </div>
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            {members.length} {members.length === 1 ? 'member' : 'members'}
          </span>
        </div>

        {memberError && (
          <div
            role="alert"
            className="mt-4 rounded-md border border-red-300 bg-red-50 px-3.5 py-2.5 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200"
          >
            {memberError}
          </div>
        )}
        {memberSuccess && (
          <div
            role="status"
            className="mt-4 rounded-md border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
          >
            {memberSuccess}
          </div>
        )}

        <div className="mt-4">
          {membersLoading ? (
            <LoadingState label="Loading organization members..." />
          ) : membersQueryError ? (
            <ErrorState
              title="Failed to load members"
              message={getSafeErrorMessage(
                membersQueryError,
                'Unable to load organization members',
              )}
              onRetry={() => void refetchMembers()}
            />
          ) : members.length === 0 ? (
            <EmptyState
              title="No members found"
              description="Invite teammates to collaborate in this organization."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-sm dark:divide-slate-800">
                <thead>
                  <tr className="text-left text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th scope="col" className="py-2.5 pr-4">
                      Member
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Role
                    </th>
                    {isOwner && (
                      <th scope="col" className="py-2.5 pl-4 text-right">
                        Actions
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {members.map((member) => {
                    const isSelf = user?.id === member.userId;
                    return (
                      <tr key={member.id}>
                        <td className="py-3 pr-4">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {member.fullName}
                            {isSelf && (
                              <span className="ml-2 text-xs font-normal text-slate-500 dark:text-slate-400">
                                (You)
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {member.email}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge value={member.role} />
                        </td>
                        {isOwner && (
                          <td className="py-3 pl-4 text-right">
                            <div className="inline-flex items-center justify-end gap-2">
                              <label htmlFor={`member-role-${member.userId}`} className="sr-only">
                                Role for {member.fullName}
                              </label>
                              <select
                                id={`member-role-${member.userId}`}
                                aria-label={`Role for ${member.fullName}`}
                                value={member.role}
                                disabled={updateMemberRoleMutation.isPending}
                                onChange={(e) => {
                                  setMemberError(null);
                                  setMemberSuccess(null);
                                  updateMemberRoleMutation.mutate({
                                    userId: member.userId,
                                    role: e.target.value as OrganizationRole,
                                  });
                                }}
                                className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
                              >
                                {ORGANIZATION_ROLES.map((r) => (
                                  <option key={r} value={r}>
                                    {formatRoleLabel(r)}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                aria-label={`Remove ${member.fullName}`}
                                disabled={removeMemberMutation.isPending}
                                onClick={() => {
                                  setMemberError(null);
                                  setMemberSuccess(null);
                                  removeMemberMutation.mutate(member.userId);
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-red-200 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/50"
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden={true} />
                                Remove
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* 3. Invitations (OWNER only) */}
      {isOwner && (
        <section
          aria-labelledby="org-invitations-heading"
          className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="flex items-center gap-2.5">
            <Mail className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden={true} />
            <h2
              id="org-invitations-heading"
              className="text-lg font-semibold text-slate-900 dark:text-slate-100"
            >
              Invitations
            </h2>
          </div>

          <form
            onSubmit={handleCreateInvitation}
            noValidate
            className="mt-4 grid gap-3 rounded-lg border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/40 sm:grid-cols-12 sm:items-end"
          >
            <div className="sm:col-span-6">
              <label
                htmlFor="invite-email-input"
                className="block text-sm font-medium text-slate-700 dark:text-slate-300"
              >
                Invite Email
              </label>
              <input
                id="invite-email-input"
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="teammate@company.com"
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
            <div className="sm:col-span-3">
              <label
                htmlFor="invite-role-select"
                className="block text-sm font-medium text-slate-700 dark:text-slate-300"
              >
                Role
              </label>
              <select
                id="invite-role-select"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as OrganizationRole)}
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {ORGANIZATION_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {formatRoleLabel(r)}
                  </option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-3">
              <button
                type="submit"
                disabled={createInvitationMutation.isPending}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50"
              >
                <UserPlus className="h-4 w-4" aria-hidden={true} />
                {createInvitationMutation.isPending ? 'Sending...' : 'Send Invite'}
              </button>
            </div>
          </form>

          {inviteError && (
            <div
              role="alert"
              className="mt-3 rounded-md border border-red-300 bg-red-50 px-3.5 py-2.5 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200"
            >
              {inviteError}
            </div>
          )}
          {inviteSuccess && (
            <div
              role="status"
              className="mt-3 rounded-md border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
            >
              {inviteSuccess}
            </div>
          )}

          <div className="mt-4">
            {invitationsLoading ? (
              <LoadingState label="Loading invitations..." />
            ) : invitationsQueryError ? (
              <ErrorState
                title="Failed to load invitations"
                message={getSafeErrorMessage(invitationsQueryError, 'Unable to load invitations')}
                onRetry={() => void refetchInvitations()}
              />
            ) : invitations.length === 0 ? (
              <EmptyState
                title="No invitations yet"
                description="Send an invitation above to add new members to your organization."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-sm dark:divide-slate-800">
                  <thead>
                    <tr className="text-left text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      <th scope="col" className="py-2.5 pr-4">
                        Email
                      </th>
                      <th scope="col" className="px-4 py-2.5">
                        Role
                      </th>
                      <th scope="col" className="px-4 py-2.5">
                        Status
                      </th>
                      <th scope="col" className="py-2.5 pl-4 text-right">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {invitations.map((inv) => {
                      const status = getInvitationStatus(inv);
                      const isPending = status === 'PENDING';
                      return (
                        <tr key={inv.id}>
                          <td className="py-3 pr-4 font-medium text-slate-900 dark:text-slate-100">
                            {inv.email}
                          </td>
                          <td className="px-4 py-3">
                            <StatusBadge value={inv.role} />
                          </td>
                          <td className="px-4 py-3">
                            <StatusBadge value={status} />
                          </td>
                          <td className="py-3 pl-4 text-right">
                            {isPending ? (
                              <button
                                type="button"
                                aria-label={`Revoke invitation for ${inv.email}`}
                                disabled={revokeInvitationMutation.isPending}
                                onClick={() => {
                                  setInviteError(null);
                                  setInviteSuccess(null);
                                  revokeInvitationMutation.mutate(inv.id);
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-red-200 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/50"
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden={true} />
                                Revoke
                              </button>
                            ) : (
                              <span className="text-xs text-slate-400">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 4. Teams */}
      <section
        aria-labelledby="org-teams-heading"
        className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Users className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden={true} />
            <h2
              id="org-teams-heading"
              className="text-lg font-semibold text-slate-900 dark:text-slate-100"
            >
              Teams
            </h2>
          </div>
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            {teams.length} {teams.length === 1 ? 'team' : 'teams'}
          </span>
        </div>

        {canManageTeams && (
          <form
            onSubmit={handleCreateTeam}
            noValidate
            className="mt-4 grid gap-3 rounded-lg border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/40 sm:grid-cols-12 sm:items-end"
          >
            <div className="sm:col-span-4">
              <label
                htmlFor="team-name-input"
                className="block text-sm font-medium text-slate-700 dark:text-slate-300"
              >
                Team Name
              </label>
              <input
                id="team-name-input"
                type="text"
                value={teamName}
                onChange={(e) => setTeamName(e.target.value)}
                placeholder="Platform Engineering"
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
            <div className="sm:col-span-5">
              <label
                htmlFor="team-description-input"
                className="block text-sm font-medium text-slate-700 dark:text-slate-300"
              >
                Description (optional)
              </label>
              <input
                id="team-description-input"
                type="text"
                value={teamDescription}
                onChange={(e) => setTeamDescription(e.target.value)}
                placeholder="Core infrastructure and API services"
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
            <div className="sm:col-span-3">
              <button
                type="submit"
                disabled={createTeamMutation.isPending}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50"
              >
                <Plus className="h-4 w-4" aria-hidden={true} />
                {createTeamMutation.isPending ? 'Creating...' : 'Create Team'}
              </button>
            </div>
          </form>
        )}

        {teamError && (
          <div
            role="alert"
            className="mt-3 rounded-md border border-red-300 bg-red-50 px-3.5 py-2.5 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200"
          >
            {teamError}
          </div>
        )}
        {teamSuccess && (
          <div
            role="status"
            className="mt-3 rounded-md border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
          >
            {teamSuccess}
          </div>
        )}

        <div className="mt-4">
          {teamsLoading ? (
            <LoadingState label="Loading teams..." />
          ) : teamsQueryError ? (
            <ErrorState
              title="Failed to load teams"
              message={getSafeErrorMessage(teamsQueryError, 'Unable to load teams')}
              onRetry={() => void refetchTeams()}
            />
          ) : teams.length === 0 ? (
            <EmptyState
              title="No teams yet"
              description="Create teams to organize members and assign project ownership."
            />
          ) : (
            <ul className="divide-y divide-slate-200 dark:divide-slate-800">
              {teams.map((team) => (
                <li
                  key={team.id}
                  className="flex flex-col justify-between gap-3 py-3.5 sm:flex-row sm:items-center"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {team.name}
                    </h3>
                    {team.description && (
                      <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                        {team.description}
                      </p>
                    )}
                  </div>
                  {canManageTeams && (
                    <button
                      type="button"
                      aria-label={`Delete team ${team.name}`}
                      disabled={deleteTeamMutation.isPending}
                      onClick={() => {
                        setTeamError(null);
                        setTeamSuccess(null);
                        deleteTeamMutation.mutate(team.id);
                      }}
                      className="inline-flex items-center gap-1 self-start rounded-md border border-red-200 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/50 sm:self-auto"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden={true} />
                      Delete
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}

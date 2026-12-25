'use client';

import React from 'react';
import { PersonToken } from '@/components/PersonToken';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ORGANIZATION_ROLES, type OrganizationRole } from '@worksphere/shared-types';
import { EmptyState, ErrorState, LoadingState } from '@/components/StateViews';
import { ConfirmButton, DataTable, Panel, Select, Td, Th } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDate, humanize } from '@/lib/format';
import { useMembers } from '@/lib/queries';
import { toast } from '@/lib/toast';

export function MembersSection({ orgId, isOwner }: { orgId: string; isOwner: boolean }) {
  const { user, reloadOrganizations } = useAuth();
  const queryClient = useQueryClient();
  const { members, isPending, error, refetch } = useMembers(orgId);

  // Removing someone also unassigns their tasks, so task lists are refreshed too
  const refresh = () =>
    Promise.all(
      ['organization-members', 'tasks', 'team-members'].map((key) =>
        queryClient.invalidateQueries({ queryKey: [key, orgId] }),
      ),
    );

  const changeRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: OrganizationRole }) =>
      apiClient.patch(`/organizations/${orgId}/members/${userId}`, { role }),
    onSuccess: async (_res, { userId }) => {
      toast.success('Member role updated.');
      await refresh();
      if (userId === user?.id) await reloadOrganizations();
    },
  });
  const remove = useMutation({
    mutationFn: (userId: string) => apiClient.delete(`/organizations/${orgId}/members/${userId}`),
    onSuccess: async () => {
      toast.success('Member removed from organization.');
      await refresh();
    },
  });
  const leave = useMutation({
    mutationFn: () => apiClient.post(`/organizations/${orgId}/leave`),
    onSuccess: async () => {
      toast.success('You have left the organization.');
      await reloadOrganizations();
    },
  });

  return (
    <Panel
      title="Members"
      description={members.length > 0 ? `${members.length} in this organization` : undefined}
      flush
      actions={
        members.length > 1 && (
          <ConfirmButton
            title="Leave this organization?"
            message="You will lose access straight away, and your tasks here will become unassigned. An owner would have to invite you again."
            confirmLabel="Leave organization"
            pending={leave.isPending}
            onConfirm={() => leave.mutate()}
          >
            Leave organization
          </ConfirmButton>
        )
      }
    >
      {isPending ? (
        <LoadingState label="Loading organization members..." />
      ) : error ? (
        <div className="p-4">
          <ErrorState
            title="Failed to load members"
            message={errorMessage(error, 'Unable to load organization members')}
            onRetry={() => void refetch()}
          />
        </div>
      ) : members.length === 0 ? (
        <EmptyState title="No members found" description="Invite people to work with you here." />
      ) : (
        <div className="max-sm:[&_table]:block max-sm:[&_tbody]:block max-sm:[&_thead]:hidden">
          <DataTable
            label="Members"
            head={
              <>
                <Th>Name</Th>
                <Th className="max-md:hidden">Joined</Th>
                <Th>Role</Th>
                {isOwner && (
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                )}
              </>
            }
          >
            {members.map((member) => (
              <tr
                key={member.id}
                className="max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-center"
              >
                <Td className="w-full sm:max-w-0 max-sm:col-span-2 max-sm:pb-0">
                  <div className="flex items-center gap-3">
                    <PersonToken name={member.fullName} />
                    <div className="min-w-0">
                      <p className="truncate font-medium">
                        {member.fullName}
                        {user?.id === member.userId && (
                          <span className="font-normal text-ink-3"> (you)</span>
                        )}
                        {!member.isActive && (
                          <span className="font-normal text-ink-3"> (deactivated)</span>
                        )}
                      </p>
                      <p className="truncate text-xs text-ink-3">{member.email}</p>
                    </div>
                  </div>
                </Td>
                <Td className="whitespace-nowrap text-ink-2 max-md:hidden">
                  {formatDate(member.joinedAt)}
                </Td>
                <Td className="whitespace-nowrap">
                  {isOwner ? (
                    <Select
                      aria-label={`Role for ${member.fullName}`}
                      value={member.role}
                      disabled={changeRole.isPending}
                      onChange={(e) =>
                        changeRole.mutate({
                          userId: member.userId,
                          role: e.target.value as OrganizationRole,
                        })
                      }
                    >
                      {ORGANIZATION_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {humanize(r)}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    humanize(member.role)
                  )}
                </Td>
                {isOwner && (
                  <Td className="pl-0 text-right">
                    {user?.id !== member.userId && (
                      <ConfirmButton
                        aria-label={`Remove ${member.fullName}`}
                        title={`Remove ${member.fullName}?`}
                        message="They lose access straight away and their tasks become unassigned. Their comments and files stay."
                        confirmLabel="Remove member"
                        disabled={remove.isPending}
                        onConfirm={() => remove.mutate(member.userId)}
                      >
                        Remove
                      </ConfirmButton>
                    )}
                  </Td>
                )}
              </tr>
            ))}
          </DataTable>
        </div>
      )}
    </Panel>
  );
}

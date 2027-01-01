'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ORGANIZATION_ROLES, type OrganizationRole } from '@worksphere/shared-types';
import { z } from 'zod';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import {
  Button,
  ConfirmButton,
  DataTable,
  Field,
  Input,
  Panel,
  Select,
  Td,
  Th,
} from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { errorMessage, formatDate, humanize } from '@/lib/format';
import { toast } from '@/lib/toast';

interface InvitationDto {
  id: string;
  email: string;
  role: OrganizationRole;
  expiresAt: string;
  acceptedAt: string | null;
}

const emailSchema = z
  .string()
  .trim()
  .max(254, 'Email address is too long')
  .email('Valid email address is required')
  .transform((v) => v.toLowerCase());

function invitationStatus(invitation: InvitationDto): 'ACCEPTED' | 'EXPIRED' | 'PENDING' {
  if (invitation.acceptedAt) return 'ACCEPTED';
  return new Date(invitation.expiresAt).getTime() <= Date.now() ? 'EXPIRED' : 'PENDING';
}

/** Owners only: the API refuses everyone else, so this is never mounted for them. */
export function InvitationsSection({ orgId }: { orgId: string }) {
  const queryClient = useQueryClient();
  const queryKey = ['organization-invitations', orgId];
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<OrganizationRole>('TEAM_MEMBER');
  const [formError, setFormError] = useState<string | null>(null);

  const { data, isPending, error, refetch } = useQuery({
    queryKey,
    queryFn: () =>
      apiClient.get<{ invitations: InvitationDto[] }>(`/organizations/${orgId}/invitations`),
  });
  const invitations = data?.invitations ?? [];

  const invite = useMutation({
    mutationFn: (payload: { email: string; role: OrganizationRole }) =>
      apiClient.post<{ emailSent?: boolean }>(`/organizations/${orgId}/invitations`, payload),
    onSuccess: async (res, payload) => {
      setEmail('');
      setRole('TEAM_MEMBER');
      if (res?.emailSent === false) {
        toast.error(
          `The invitation was saved, but this server is not set up to send email, so ${payload.email} will not receive it.`,
        );
      } else {
        toast.success(`Invitation sent to ${payload.email}.`);
      }
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => setFormError(errorMessage(err, 'Failed to create invitation')),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/invitations/${id}`),
    onSuccess: async () => {
      toast.success('Invitation withdrawn.');
      await queryClient.invalidateQueries({ queryKey });
    },
  });

  return (
    <Panel title="Invitations" flush>
      <form
        noValidate
        className="grid gap-3 border-b border-line p-4 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-start"
        onSubmit={(e) => {
          e.preventDefault();
          const parsed = emailSchema.safeParse(email);
          setFormError(parsed.success ? null : parsed.error.issues[0]!.message);
          if (parsed.success) invite.mutate({ email: parsed.data, role });
        }}
      >
        <Field label="Invite email" error={formError} hint="They get a link that works for 3 days.">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="Role">
          <Select
            className="w-full"
            value={role}
            onChange={(e) => setRole(e.target.value as OrganizationRole)}
          >
            {ORGANIZATION_ROLES.map((r) => (
              <option key={r} value={r}>
                {humanize(r)}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" className="sm:mt-6" pending={invite.isPending}>
          Send invite
        </Button>
      </form>

      {isPending ? (
        <LoadingState label="Loading invitations..." rows={2} />
      ) : error ? (
        <div className="p-4">
          <ErrorState
            title="Failed to load invitations"
            message={errorMessage(error, 'Unable to load invitations')}
            onRetry={() => void refetch()}
          />
        </div>
      ) : invitations.length === 0 ? (
        <EmptyState title="No invitations yet" description="People you invite are listed here." />
      ) : (
        <DataTable
          label="Invitations"
          head={
            <>
              <Th>Email</Th>
              <Th className="max-sm:hidden">Role</Th>
              <Th>Status</Th>
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            </>
          }
        >
          {invitations.map((inv) => {
            const status = invitationStatus(inv);
            return (
              <tr key={inv.id}>
                <Td className="w-full max-w-0">
                  <p className="truncate font-medium" title={inv.email}>
                    {inv.email}
                  </p>
                  {status === 'PENDING' && (
                    <p className="text-xs text-ink-3">Open until {formatDate(inv.expiresAt)}</p>
                  )}
                </Td>
                <Td className="whitespace-nowrap max-sm:hidden">{humanize(inv.role)}</Td>
                <Td>
                  <StatusBadge value={status} />
                </Td>
                <Td className="pl-0 text-right">
                  {status === 'PENDING' && (
                    <ConfirmButton
                      aria-label={`Revoke invitation for ${inv.email}`}
                      title="Withdraw this invitation?"
                      message={`The link sent to ${inv.email} will stop working.`}
                      confirmLabel="Withdraw invitation"
                      disabled={revoke.isPending}
                      onConfirm={() => revoke.mutate(inv.id)}
                    >
                      Withdraw
                    </ConfirmButton>
                  )}
                </Td>
              </tr>
            );
          })}
        </DataTable>
      )}
    </Panel>
  );
}

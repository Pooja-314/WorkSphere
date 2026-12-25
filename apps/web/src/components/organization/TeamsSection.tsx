'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { z } from 'zod';
import { EmptyState, ErrorState, FormError, LoadingState } from '@/components/StateViews';
import {
  Button,
  ConfirmButton,
  Field,
  IconButton,
  Input,
  Pagination,
  Panel,
  Select,
} from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { errorMessage } from '@/lib/format';
import { useMembers } from '@/lib/queries';
import { toast } from '@/lib/toast';
import type { PaginationMeta, TeamDto } from '@/lib/types';

const teamSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Team name must be at least 2 characters')
    .max(100, 'Team name must be at most 100 characters'),
  description: z.string().trim().max(500, 'Team description must be at most 500 characters'),
});

interface TeamMemberDto {
  id: string;
  userId: string;
  fullName: string;
  email: string;
}

function TeamMembers({
  orgId,
  team,
  canManage,
}: {
  orgId: string;
  team: TeamDto;
  canManage: boolean;
}) {
  const queryClient = useQueryClient();
  const queryKey = ['team-members', orgId, team.id];
  const base = `/organizations/${orgId}/teams/${team.id}/members`;
  const [userId, setUserId] = useState('');
  const { activeMembers } = useMembers(orgId);
  const { data, isPending, error, refetch } = useQuery({
    queryKey,
    queryFn: () => apiClient.get<{ members: TeamMemberDto[] }>(base),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const add = useMutation({
    mutationFn: (id: string) => apiClient.post(base, { userId: id }),
    onSuccess: async () => {
      setUserId('');
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.delete(`${base}/${id}`),
    onSuccess: refresh,
  });

  if (isPending) return <LoadingState label="Loading team members..." rows={1} />;
  if (error) {
    return (
      <ErrorState
        message={errorMessage(error, 'Unable to load team members')}
        onRetry={() => void refetch()}
      />
    );
  }

  const inTeam = new Set(data.members.map((m) => m.userId));
  const available = activeMembers.filter((m) => !inTeam.has(m.userId));
  return (
    <div className="mt-3 rounded border border-line bg-canvas p-3">
      {data.members.length === 0 ? (
        <p className="text-ink-2">Nobody is in this team yet.</p>
      ) : (
        <ul aria-label={`Members of ${team.name}`}>
          {data.members.map((m) => (
            <li key={m.id} className="flex min-h-9 items-center justify-between gap-2">
              <span className="truncate">{m.fullName}</span>
              {canManage && (
                <IconButton
                  label={`Take ${m.fullName} out of ${team.name}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(m.userId)}
                >
                  <X className="h-4 w-4" aria-hidden={true} />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage && available.length > 0 && (
        <form
          className="mt-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (userId) add.mutate(userId);
          }}
        >
          <Select
            aria-label={`Add someone to ${team.name}`}
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
            className="flex-1 sm:max-w-xs"
          >
            <option value="">Choose a person</option>
            {available.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.fullName}
              </option>
            ))}
          </Select>
          <Button type="submit" variant="secondary" disabled={!userId} pending={add.isPending}>
            Add
          </Button>
        </form>
      )}
    </div>
  );
}

const PAGE_SIZE = 25;

export function TeamsSection({ orgId, canManage }: { orgId: string; canManage: boolean }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [openTeamId, setOpenTeamId] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);

  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['organization-teams', orgId, offset],
    queryFn: () =>
      apiClient.get<{ teams: TeamDto[]; pagination?: PaginationMeta }>(
        `/organizations/${orgId}/teams?limit=${PAGE_SIZE}&offset=${offset}`,
      ),
  });
  const teams = data?.teams ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['organization-teams', orgId] });

  const create = useMutation({
    mutationFn: (values: z.infer<typeof teamSchema>) =>
      apiClient.post(`/organizations/${orgId}/teams`, {
        name: values.name,
        description: values.description || undefined,
      }),
    onSuccess: async () => {
      setName('');
      setDescription('');
      toast.success('Team created.');
      await refresh();
    },
    onError: (err) => setFormError(errorMessage(err, 'Failed to create team')),
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/teams/${id}`),
    onSuccess: async () => {
      toast.success('Team deleted.');
      setOffset(0);
      await refresh();
    },
  });

  return (
    <Panel title="Teams" flush>
      {canManage && (
        <form
          noValidate
          className="space-y-3 border-b border-line p-4"
          onSubmit={(e) => {
            e.preventDefault();
            const parsed = teamSchema.safeParse({ name, description });
            setFormError(parsed.success ? null : parsed.error.issues[0]!.message);
            if (parsed.success) create.mutate(parsed.data);
          }}
        >
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] sm:items-end">
            <Field label="Team name">
              <Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Description (optional)">
              <Input
                value={description}
                maxLength={500}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
            <Button type="submit" pending={create.isPending}>
              Create team
            </Button>
          </div>
          <FormError>{formError}</FormError>
        </form>
      )}

      {isPending ? (
        <LoadingState label="Loading teams..." rows={2} />
      ) : error ? (
        <div className="p-4">
          <ErrorState
            title="Failed to load teams"
            message={errorMessage(error, 'Unable to load teams')}
            onRetry={() => void refetch()}
          />
        </div>
      ) : teams.length === 0 ? (
        <EmptyState
          title="No teams yet"
          description="Group people so a project can belong to them."
        />
      ) : (
        <ul className="divide-y divide-line">
          {teams.map((team) => {
            const isOpen = openTeamId === team.id;
            return (
              <li key={team.id} className="px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="font-medium">{team.name}</h3>
                    {team.description && <p className="text-ink-2">{team.description}</p>}
                  </div>
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      aria-expanded={isOpen}
                      onClick={() => setOpenTeamId(isOpen ? null : team.id)}
                    >
                      {isOpen ? 'Hide people' : 'Show people'}
                    </Button>
                    {canManage && (
                      <ConfirmButton
                        aria-label={`Delete team ${team.name}`}
                        title={`Delete ${team.name}?`}
                        message="The people stay in the organization. A team that still has projects cannot be deleted."
                        confirmLabel="Delete team"
                        disabled={remove.isPending}
                        onConfirm={() => remove.mutate(team.id)}
                      >
                        Delete
                      </ConfirmButton>
                    )}
                  </div>
                </div>
                {isOpen && <TeamMembers orgId={orgId} team={team} canManage={canManage} />}
              </li>
            );
          })}
        </ul>
      )}
      {data?.pagination && <Pagination {...data.pagination} onChange={setOffset} noun="Team" />}
    </Panel>
  );
}

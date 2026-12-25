'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { ErrorState, LoadingState } from '@/components/StateViews';
import { Button, Field, Input, Panel } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDate, humanize } from '@/lib/format';
import { toast } from '@/lib/toast';

interface OrganizationDto {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  createdAt: string;
}

const nameSchema = z
  .string()
  .trim()
  .min(2, 'Organization name must be at least 2 characters')
  .max(120, 'Organization name must be at most 120 characters');

function RenameForm({ orgId, currentName }: { orgId: string; currentName: string }) {
  const { reloadOrganizations } = useAuth();
  const queryClient = useQueryClient();
  const [name, setName] = useState(currentName);
  const [error, setError] = useState<string | null>(null);

  const rename = useMutation({
    mutationFn: (nextName: string) =>
      apiClient.patch(`/organizations/${orgId}`, { name: nextName }),
    onSuccess: async () => {
      toast.success('Organization name saved.');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['organization', orgId] }),
        reloadOrganizations(),
      ]);
    },
    onError: (err) => setError(errorMessage(err, 'Failed to update organization settings')),
  });

  return (
    <form
      noValidate
      className="mt-5 flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-start"
      onSubmit={(e) => {
        e.preventDefault();
        const parsed = nameSchema.safeParse(name);
        setError(parsed.success ? null : parsed.error.issues[0]!.message);
        if (parsed.success) rename.mutate(parsed.data);
      }}
    >
      <Field label="Update organization name" error={error} className="max-w-md flex-1">
        <Input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Button type="submit" className="sm:mt-6" pending={rename.isPending}>
        Save name
      </Button>
    </form>
  );
}

export function SettingsSection({ orgId, isOwner }: { orgId: string; isOwner: boolean }) {
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['organization', orgId],
    queryFn: () => apiClient.get<{ organization: OrganizationDto }>(`/organizations/${orgId}`),
  });
  const org = data?.organization;

  return (
    <Panel title="Organization settings">
      {isPending ? (
        <LoadingState label="Loading organization settings..." rows={2} />
      ) : error || !org ? (
        <ErrorState
          title="Failed to load organization"
          message={errorMessage(error, 'Unable to load organization settings')}
          onRetry={() => void refetch()}
        />
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <div>
              <dt className="text-xs text-ink-3">Name</dt>
              <dd data-testid="org-name-display" className="font-medium">
                {org.name}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-ink-3">Short name</dt>
              <dd data-testid="org-slug-display">{org.slug}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-3">Plan</dt>
              <dd data-testid="org-plan-display">{humanize(org.planTier)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-3">Created</dt>
              <dd>{formatDate(org.createdAt)}</dd>
            </div>
          </dl>
          {isOwner && <RenameForm orgId={orgId} currentName={org.name} />}
        </>
      )}
    </Panel>
  );
}

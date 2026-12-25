'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTheme } from '@/components/AppProviders';
import { Button, ConfirmButton, Field, Input, PageHeader, Panel } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { formatDate, humanize } from '@/lib/format';
import { toast } from '@/lib/toast';

export default function ProfilePage() {
  const { user, organizations, updateProfile, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [fullName, setFullName] = useState(user?.fullName ?? '');
  const [nameError, setNameError] = useState<string | null>(null);

  const saveName = useMutation({
    mutationFn: updateProfile,
    onSuccess: async () => {
      toast.success('Name saved.');
      await queryClient.invalidateQueries({ queryKey: ['organization-members'] });
    },
  });

  const signOutEverywhere = useMutation({
    mutationFn: () => apiClient.post('/auth/logout-all'),
    onSuccess: async () => {
      await logout().catch(() => undefined);
      queryClient.clear();
      router.replace('/login');
    },
  });

  if (!user) return null;

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Your profile" object="profile" />

      <Panel title="Account">
        <form
          noValidate
          className="flex flex-col gap-3 sm:flex-row sm:items-start"
          onSubmit={(e) => {
            e.preventDefault();
            const name = fullName.trim();
            if (name.length < 2 || name.length > 120) {
              setNameError('Full name must be 2 to 120 characters');
              return;
            }
            setNameError(null);
            saveName.mutate(name);
          }}
        >
          <Field label="Full name" error={nameError} className="flex-1">
            <Input
              autoComplete="name"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />
          </Field>
          <Button
            type="submit"
            className="sm:mt-6"
            pending={saveName.isPending}
            disabled={fullName.trim() === user.fullName}
          >
            Save name
          </Button>
        </form>
        <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2">
          <dt className="text-ink-3">Email</dt>
          <dd className="break-all">{user.email}</dd>
          <dt className="text-ink-3">Member since</dt>
          <dd>{formatDate(user.createdAt)}</dd>
        </dl>
      </Panel>

      <Panel title="Organizations" flush>
        <ul className="divide-y divide-line">
          {organizations.map((org) => (
            <li key={org.id} className="flex items-center justify-between gap-4 px-4 py-2.5">
              <span className="truncate font-medium">{org.name}</span>
              <span className="text-ink-2">{humanize(org.role)}</span>
            </li>
          ))}
          {organizations.length === 0 && (
            <li className="px-4 py-3 text-ink-2">You do not belong to an organization yet.</li>
          )}
        </ul>
      </Panel>

      <Panel title="Appearance">
        <div className="flex items-center justify-between gap-4">
          <p>
            This device uses{' '}
            {theme === 'dark' ? 'Midnight, the dark theme' : 'Daylight, the light theme'}.
          </p>
          <Button variant="secondary" size="sm" onClick={toggleTheme}>
            Use {theme === 'dark' ? 'Daylight' : 'Midnight'}
          </Button>
        </div>
      </Panel>

      <Panel title="Sessions">
        <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
          <p className="max-w-prose text-ink-2">
            Sign out of every browser and device, for example after losing a laptop. Other devices
            can stay open for a few more minutes.
          </p>
          <ConfirmButton
            title="Sign out everywhere?"
            message="You will need to sign in again on every device, including this one."
            confirmLabel="Sign out everywhere"
            onConfirm={() => signOutEverywhere.mutate()}
            pending={signOutEverywhere.isPending}
          >
            Sign out everywhere
          </ConfirmButton>
        </div>
      </Panel>
    </div>
  );
}

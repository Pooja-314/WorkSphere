'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AuthShell } from '@/components/AuthShell';
import { ErrorState, FormError, LoadingState } from '@/components/StateViews';
import { Button, buttonClass } from '@/components/ui';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDate, humanize } from '@/lib/format';
import { toast } from '@/lib/toast';
import type { OrganizationRole } from '@/lib/types';

const TOKEN_STORAGE_KEY = 'worksphere:invitationToken';

interface ValidatedInvitation {
  email: string;
  organizationId: string;
  role: OrganizationRole;
  expiresAt: string;
}

const PROBLEMS: Record<string, string> = {
  INVITATION_INVALID: 'This link is not valid, or the invitation was withdrawn. Ask for a new one.',
  INVITATION_EXPIRED: 'This invitation has expired. Ask for a new one.',
  INVITATION_ALREADY_ACCEPTED: 'This invitation has already been used.',
  INVITATION_EMAIL_MISMATCH:
    'This invitation was sent to a different email address. Sign in with that address to accept it.',
};

function AcceptInvitation() {
  const {
    user,
    isLoading,
    sessionError,
    refreshSession,
    reloadOrganizations,
    switchOrganization,
    logout,
  } = useAuth();
  const router = useRouter();
  const urlToken = useSearchParams().get('token');
  const [token, setToken] = useState<string | null | undefined>(undefined);

  // The token is a secret: take it out of the address bar, and keep it for this
  // tab only while the person signs in or creates an account.
  useEffect(() => {
    if (urlToken) {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, urlToken);
      setToken(urlToken);
      router.replace('/invitations/accept');
    } else {
      setToken((current) => current ?? window.sessionStorage.getItem(TOKEN_STORAGE_KEY));
    }
  }, [router, urlToken]);

  const invitation = useQuery({
    queryKey: ['invitation', token, user?.id],
    queryFn: () =>
      apiClient.post<{ invitation: ValidatedInvitation }>('/invitations/validate', { token }),
    enabled: Boolean(token && user),
    retry: false,
  });

  const accept = useMutation({
    mutationFn: () => apiClient.post('/invitations/accept', { token }),
    onSuccess: async () => {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      await reloadOrganizations();
      await switchOrganization(invitation.data!.invitation.organizationId);
      toast.success('You have joined the organization.');
      router.replace('/dashboard');
    },
    onError: () => undefined,
  });

  if (isLoading || token === undefined) {
    return <LoadingState label="Checking your invitation..." rows={2} />;
  }
  if (sessionError) {
    return <ErrorState message={sessionError} onRetry={() => void refreshSession()} />;
  }
  if (!token) {
    return <FormError>Open the link in your invitation email to join an organization.</FormError>;
  }
  if (!user) {
    const next = encodeURIComponent('/invitations/accept');
    return (
      <div className="space-y-4">
        <p className="text-ink-2">Use the email address the invitation was sent to.</p>
        <div className="flex flex-wrap gap-2">
          <Link href={`/login?next=${next}`} className={buttonClass()}>
            Sign in
          </Link>
          <Link href={`/register?next=${next}`} className={buttonClass('secondary')}>
            Create an account
          </Link>
        </div>
      </div>
    );
  }
  if (invitation.isPending) {
    return <LoadingState label="Checking your invitation..." rows={2} />;
  }

  const problem = invitation.error ?? accept.error;
  if (problem) {
    const code = problem instanceof ApiError ? problem.code : '';
    return (
      <div className="space-y-4">
        <FormError>
          {PROBLEMS[code] ?? errorMessage(problem, 'Could not open the invitation.')}
        </FormError>
        <p className="text-ink-2">Signed in as {user.email}</p>
        <div className="flex flex-wrap gap-2">
          {code === 'INVITATION_EMAIL_MISMATCH' && (
            <Button onClick={() => void logout().catch(() => undefined)}>
              Use another account
            </Button>
          )}
          <Link href="/dashboard" className={buttonClass('secondary')}>
            Go to the dashboard
          </Link>
        </div>
      </div>
    );
  }

  const details = invitation.data!.invitation;
  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2">
        <dt className="text-ink-3">Your account</dt>
        <dd className="break-all">{details.email}</dd>
        <dt className="text-ink-3">Your role</dt>
        <dd>{humanize(details.role)}</dd>
        <dt className="text-ink-3">Open until</dt>
        <dd>{formatDate(details.expiresAt)}</dd>
      </dl>
      <Button pending={accept.isPending} onClick={() => accept.mutate()}>
        Join organization
      </Button>
    </div>
  );
}

export default function AcceptInvitationPage() {
  return (
    <AuthShell title="Join an organization on WorkSphere">
      <Suspense>
        <AcceptInvitation />
      </Suspense>
    </AuthShell>
  );
}

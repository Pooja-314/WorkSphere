'use client';

import React, { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AuthShell } from '@/components/AuthShell';
import { LoginForm } from '@/components/LoginForm';
import { useAuth } from '@/lib/authContext';
import { safeNextPath } from '@/lib/nextPath';

function LoginContent() {
  const { login, isAuthenticated, isLoading } = useAuth();
  const router = useRouter();
  const next = safeNextPath(useSearchParams().get('next'));

  // Covers both an existing session and the moment sign-in succeeds
  useEffect(() => {
    if (!isLoading && isAuthenticated) {
      router.replace(next);
    }
  }, [isAuthenticated, isLoading, next, router]);

  return (
    <LoginForm
      onSubmitCredentials={login}
      registerHref={
        next === '/dashboard' ? '/register' : `/register?next=${encodeURIComponent(next)}`
      }
    />
  );
}

export default function LoginPage() {
  return (
    <AuthShell title="Sign in">
      <Suspense>
        <LoginContent />
      </Suspense>
    </AuthShell>
  );
}

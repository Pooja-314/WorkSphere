'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { z } from 'zod';
import { AuthShell } from '@/components/AuthShell';
import { FormError } from '@/components/StateViews';
import { Button, Field, Input } from '@/components/ui';
import { useAuth } from '@/lib/authContext';
import { errorMessage } from '@/lib/format';
import { safeNextPath } from '@/lib/nextPath';

const registerFormSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(120),
  email: z.string().trim().email('Please enter a valid email address'),
  password: z
    .string()
    .min(12, 'Password must be at least 12 characters long')
    .max(128, 'Password must be at most 128 characters long'),
});

type FieldErrors = Partial<Record<keyof z.infer<typeof registerFormSchema>, string[]>>;

function RegisterContent() {
  const { register, isAuthenticated, isLoading } = useAuth();
  const router = useRouter();
  const next = safeNextPath(useSearchParams().get('next'));

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isLoading && isAuthenticated) {
      router.replace(next);
    }
  }, [isAuthenticated, isLoading, next, router]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setServerError(null);
    const parsed = registerFormSchema.safeParse({ fullName, email, password });
    if (!parsed.success) {
      setFieldErrors(parsed.error.flatten().fieldErrors);
      return;
    }
    setFieldErrors({});
    setIsSubmitting(true);
    try {
      await register(parsed.data.fullName, parsed.data.email, parsed.data.password);
    } catch (err) {
      setServerError(errorMessage(err, 'Registration failed. Please try again.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      <FormError>{serverError}</FormError>
      <Field label="Full name" error={fieldErrors.fullName?.[0]}>
        <Input
          name="fullName"
          autoComplete="name"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
        />
      </Field>
      <Field label="Work email" error={fieldErrors.email?.[0]}>
        <Input
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Password" error={fieldErrors.password?.[0]} hint="At least 12 characters">
        <Input
          name="password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Button type="submit" pending={isSubmitting} className="w-full">
        {isSubmitting ? 'Creating account' : 'Create account'}
      </Button>
      <p className="text-ink-2">
        Already have an account?{' '}
        <Link
          href={next === '/dashboard' ? '/login' : `/login?next=${encodeURIComponent(next)}`}
          className="font-medium text-accent hover:underline"
        >
          Sign in
        </Link>
      </p>
    </form>
  );
}

export default function RegisterPage() {
  return (
    <AuthShell title="Create your account">
      <Suspense>
        <RegisterContent />
      </Suspense>
    </AuthShell>
  );
}

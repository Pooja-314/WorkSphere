'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { FormError } from '@/components/StateViews';
import { Button, Field, Input } from '@/components/ui';
import { ApiError } from '@/lib/apiClient';
import { errorMessage } from '@/lib/format';

export const loginFormSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

export interface LoginFormProps {
  onSubmitCredentials: (email: string, password: string) => Promise<void>;
  registerHref?: string;
}

export function LoginForm({ onSubmitCredentials, registerHref = '/register' }: LoginFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [serverError, setServerError] = useState<{ text: string; requestId?: string | null }>();
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setServerError(undefined);

    const parsed = loginFormSchema.safeParse({ email, password });
    if (!parsed.success) {
      const errors = parsed.error.flatten().fieldErrors;
      setFieldErrors({ email: errors.email?.[0], password: errors.password?.[0] });
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);
    try {
      await onSubmitCredentials(parsed.data.email, parsed.data.password);
    } catch (err) {
      setServerError({
        text: errorMessage(err, 'Unable to sign in. Please try again.'),
        requestId: err instanceof ApiError ? err.requestId : null,
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      {serverError && (
        <FormError>
          <p>{serverError.text}</p>
          {serverError.requestId && (
            <p className="mt-1 text-xs font-normal">Request ID: {serverError.requestId}</p>
          )}
        </FormError>
      )}
      <Field label="Work email" error={fieldErrors.email}>
        <Input
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Password" error={fieldErrors.password}>
        <Input
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Button type="submit" pending={isSubmitting} className="w-full">
        {isSubmitting ? 'Signing in' : 'Sign in'}
      </Button>
      <p className="text-ink-2">
        New to WorkSphere?{' '}
        <Link href={registerHref} className="font-medium text-accent hover:underline">
          Create an account
        </Link>
      </p>
    </form>
  );
}

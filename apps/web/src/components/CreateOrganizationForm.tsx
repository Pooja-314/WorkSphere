'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ArrowLeft, Building2, Loader2 } from 'lucide-react';
import { z } from 'zod';
import { ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const createOrganizationFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Organization name must be at least 2 characters')
    .max(120, 'Organization name must be at most 120 characters'),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2, 'Organization slug must be at least 2 characters')
    .max(64, 'Organization slug must be at most 64 characters')
    .regex(SLUG_REGEX, 'Slug must contain only lowercase letters, numbers, and hyphens'),
});

export function generateOrganizationSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

interface FieldErrors {
  name?: string;
  slug?: string;
}

function getApiErrorMessage(err: unknown): { formError: string; fieldErrors?: FieldErrors } {
  if (err instanceof ApiError) {
    if (err.code === 'ORGANIZATION_SLUG_EXISTS' || err.status === 409) {
      return {
        formError: err.message || 'An organization with this slug already exists.',
        fieldErrors: {
          slug: 'This slug is already taken. Please choose a different slug.',
        },
      };
    }

    if (Array.isArray(err.details) && err.details.length > 0) {
      const fieldErrors: FieldErrors = {};
      for (const detail of err.details) {
        if (detail && typeof detail === 'object') {
          const item = detail as { path?: unknown; message?: unknown };
          const path = typeof item.path === 'string' ? item.path : '';
          const message = typeof item.message === 'string' ? item.message : '';
          if (path === 'name' && message && !fieldErrors.name) {
            fieldErrors.name = message;
          }
          if (path === 'slug' && message && !fieldErrors.slug) {
            fieldErrors.slug = message;
          }
        }
      }
      return {
        formError: err.message || 'Please check the highlighted fields and try again.',
        fieldErrors: Object.keys(fieldErrors).length > 0 ? fieldErrors : undefined,
      };
    }

    return {
      formError: err.message || 'Unable to create organization. Please try again.',
    };
  }

  if (err instanceof Error && err.message) {
    return { formError: err.message };
  }

  return { formError: 'Unable to create organization. Please try again.' };
}

export function CreateOrganizationForm() {
  const { createOrganization, organizations } = useAuth();
  const router = useRouter();
  const queryClient = useQueryClient();

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleNameChange = (value: string) => {
    setName(value);
    if (fieldErrors.name) {
      setFieldErrors((prev) => ({ ...prev, name: undefined }));
    }
    if (formError) {
      setFormError(null);
    }
    if (!slugManuallyEdited) {
      setSlug(generateOrganizationSlug(value));
      if (fieldErrors.slug) {
        setFieldErrors((prev) => ({ ...prev, slug: undefined }));
      }
    }
  };

  const handleSlugChange = (value: string) => {
    setSlugManuallyEdited(true);
    setSlug(value.toLowerCase());
    if (fieldErrors.slug) {
      setFieldErrors((prev) => ({ ...prev, slug: undefined }));
    }
    if (formError) {
      setFormError(null);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    setFieldErrors({});

    const parsed = createOrganizationFormSchema.safeParse({ name, slug });
    if (!parsed.success) {
      const nextErrors: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0];
        if (key === 'name' && !nextErrors.name) {
          nextErrors.name = issue.message;
        }
        if (key === 'slug' && !nextErrors.slug) {
          nextErrors.slug = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      setFormError('Please fix the highlighted validation errors before continuing.');
      return;
    }

    setSubmitting(true);
    try {
      await createOrganization(parsed.data);
      await queryClient.invalidateQueries();
      router.push('/dashboard');
    } catch (err) {
      const mapped = getApiErrorMessage(err);
      setFormError(mapped.formError);
      if (mapped.fieldErrors) {
        setFieldErrors(mapped.fieldErrors);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-xl space-y-6">
      <div>
        <Link
          href="/dashboard"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden={true} />
          Back to Dashboard
        </Link>
      </div>

      <section
        aria-labelledby="create-org-heading"
        className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:p-8"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand-600/10 text-brand-600 dark:bg-brand-600/20 dark:text-brand-100">
            <Building2 className="h-5 w-5" aria-hidden={true} />
          </div>
          <div>
            <h1
              id="create-org-heading"
              className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100"
            >
              Create Organization
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              {organizations.length === 0
                ? 'Set up your first WorkSphere workspace. You will be assigned the OWNER role automatically.'
                : 'Create a new isolated workspace with dedicated projects, teams, and RBAC policies.'}
            </p>
          </div>
        </div>

        {formError && (
          <div
            role="alert"
            className="mt-5 flex items-start gap-2.5 rounded-lg border border-red-300 bg-red-50 px-3.5 py-3 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200"
          >
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400"
              aria-hidden={true}
            />
            <span>{formError}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-5">
          <div>
            <label
              htmlFor="create-org-name"
              className="block text-sm font-medium text-slate-700 dark:text-slate-300"
            >
              Organization Name
            </label>
            <input
              id="create-org-name"
              name="name"
              type="text"
              required
              maxLength={120}
              autoComplete="organization"
              placeholder="e.g. Acme Engineering"
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              disabled={submitting}
              aria-invalid={Boolean(fieldErrors.name)}
              aria-describedby={fieldErrors.name ? 'create-org-name-error' : 'create-org-name-hint'}
              className="mt-1.5 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            {fieldErrors.name ? (
              <p
                id="create-org-name-error"
                className="mt-1.5 text-xs font-medium text-red-600 dark:text-red-400"
              >
                {fieldErrors.name}
              </p>
            ) : (
              <p id="create-org-name-hint" className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                2–120 characters. Displayed in the workspace switcher and invitations.
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="create-org-slug"
              className="block text-sm font-medium text-slate-700 dark:text-slate-300"
            >
              Organization Slug
            </label>
            <input
              id="create-org-slug"
              name="slug"
              type="text"
              required
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              placeholder="e.g. acme-engineering"
              value={slug}
              onChange={(e) => handleSlugChange(e.target.value)}
              disabled={submitting}
              aria-invalid={Boolean(fieldErrors.slug)}
              aria-describedby={fieldErrors.slug ? 'create-org-slug-error' : 'create-org-slug-hint'}
              className="mt-1.5 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            {fieldErrors.slug ? (
              <p
                id="create-org-slug-error"
                className="mt-1.5 text-xs font-medium text-red-600 dark:text-red-400"
              >
                {fieldErrors.slug}
              </p>
            ) : (
              <p id="create-org-slug-hint" className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                Unique URL identifier (2–64 chars, lowercase letters, numbers, and hyphens only).
              </p>
            )}
          </div>

          <div className="flex flex-col-reverse gap-3 border-t border-slate-200 pt-5 dark:border-slate-800 sm:flex-row sm:justify-end">
            <Link
              href="/dashboard"
              className="inline-flex items-center justify-center rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Cancel
            </Link>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 dark:focus:ring-offset-slate-900"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden={true} />}
              {submitting ? 'Creating Organization...' : 'Create Organization'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

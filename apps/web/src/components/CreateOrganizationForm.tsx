'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { FormError } from '@/components/StateViews';
import { Button, buttonClass, Field, Input, PageHeader, Panel } from '@/components/ui';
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
    <div className="max-w-xl space-y-6">
      <PageHeader
        object="empty"
        title="Create organization"
        description={
          organizations.length === 0
            ? 'Your projects, tasks and people live inside an organization. You will be its owner.'
            : 'A new organization starts empty and shares nothing with your others. You will be its owner.'
        }
      />
      <Panel>
        <form onSubmit={handleSubmit} noValidate className="space-y-5">
          <FormError>{formError}</FormError>
          <Field label="Organization name" error={fieldErrors.name}>
            <Input
              name="name"
              maxLength={120}
              autoComplete="organization"
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              disabled={submitting}
            />
          </Field>
          <Field
            label="Organization slug"
            error={fieldErrors.slug}
            hint="A unique short name: lowercase letters, numbers and hyphens. It cannot be changed later."
          >
            <Input
              name="slug"
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              value={slug}
              onChange={(e) => handleSlugChange(e.target.value)}
              disabled={submitting}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Link href="/dashboard" className={buttonClass('secondary')}>
              Cancel
            </Link>
            <Button type="submit" pending={submitting}>
              Create organization
            </Button>
          </div>
        </form>
      </Panel>
    </div>
  );
}

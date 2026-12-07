'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, RotateCw, Trash2 } from 'lucide-react';
import { z } from 'zod';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { canReadWebhooks, canWriteWebhooks } from '@/lib/rbac';
import {
  SUPPORTED_WEBHOOK_EVENTS,
  type SupportedWebhookEvent,
  type WebhookDeliveryDto,
  type WebhookEndpointDto,
} from '@/lib/types';

const webhookFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Webhook name must be at least 2 characters')
    .max(120, 'Webhook name must be at most 120 characters'),
  targetUrl: z
    .string()
    .trim()
    .url('Webhook target URL must be a valid http:// or https:// URL')
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
      } catch {
        return false;
      }
    }, 'Webhook target URL must use http:// or https://'),
  eventTypes: z.array(z.enum(SUPPORTED_WEBHOOK_EVENTS)).min(1, 'Select at least one webhook event'),
});

type WebhookFormValues = z.infer<typeof webhookFormSchema>;
type WebhookFieldErrors = Partial<Record<keyof WebhookFormValues, string>>;

export default function WebhooksPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();

  const [selectedEndpointId, setSelectedEndpointId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [selectedEvents, setSelectedEvents] = useState<SupportedWebhookEvent[]>(['task.created']);
  const [oneTimeSecret, setOneTimeSecret] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<WebhookFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const canRead = canReadWebhooks(activeRole);
  const canWrite = canWriteWebhooks(activeRole);

  const {
    data: endpointsRes,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['webhooks', orgId],
    queryFn: () =>
      apiClient.get<{
        items: WebhookEndpointDto[];
        total: number;
        limit: number;
        offset: number;
      }>(`/organizations/${orgId}/webhooks?limit=50`),
    enabled: Boolean(orgId && canRead),
  });

  const endpoints = endpointsRes?.items ?? [];
  const activeEndpointId = selectedEndpointId ?? endpoints[0]?.id ?? null;

  type WebhookDeliveryListItem = WebhookDeliveryDto & {
    eventType?: string;
    attempts?: number;
    httpStatus?: number | null;
  };

  const { data: deliveriesRes, isLoading: deliveriesLoading } = useQuery({
    queryKey: ['webhook-deliveries', orgId, activeEndpointId],
    queryFn: () =>
      apiClient.get<{
        items: WebhookDeliveryListItem[];
        total: number;
        limit: number;
        offset: number;
      }>(`/organizations/${orgId}/webhooks/${activeEndpointId}/deliveries?limit=25`),
    enabled: Boolean(orgId && activeEndpointId && canRead),
  });

  const deliveries = deliveriesRes?.items ?? [];

  const createMutation = useMutation({
    mutationFn: (values: WebhookFormValues) =>
      apiClient.post<{ endpoint: WebhookEndpointDto; signingSecret: string }>(
        `/organizations/${orgId}/webhooks`,
        {
          name: values.name,
          url: values.targetUrl,
          subscribedEvents: values.eventTypes,
          isActive: true,
        },
      ),
    onSuccess: async (res) => {
      setName('');
      setUrl('');
      setFieldErrors({});
      setFormError(null);
      setOneTimeSecret(res.signingSecret ?? null);
      await queryClient.invalidateQueries({ queryKey: ['webhooks', orgId] });
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : 'Failed to create webhook endpoint');
    },
  });

  const rotateMutation = useMutation({
    mutationFn: (webhookId: string) =>
      apiClient.post<{ endpoint: WebhookEndpointDto; signingSecret: string }>(
        `/organizations/${orgId}/webhooks/${webhookId}/rotate-secret`,
      ),
    onSuccess: async (res) => {
      setOneTimeSecret(res.signingSecret ?? null);
      await queryClient.invalidateQueries({ queryKey: ['webhooks', orgId] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (webhookId: string) =>
      apiClient.delete(`/organizations/${orgId}/webhooks/${webhookId}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['webhooks', orgId] });
    },
  });

  const replayMutation = useMutation({
    mutationFn: (deliveryId: string) =>
      apiClient.post(`/organizations/${orgId}/webhooks/deliveries/${deliveryId}/replay`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ['webhook-deliveries', orgId, activeEndpointId],
      });
    },
  });

  if (!canRead) {
    return (
      <ErrorState
        title="Access Restricted"
        message="Outbound webhook management requires OWNER, PROJECT_MANAGER, or AUDITOR role."
      />
    );
  }

  const toggleEvent = (ev: SupportedWebhookEvent) => {
    setSelectedEvents((prev) =>
      prev.includes(ev) ? prev.filter((item) => item !== ev) : [...prev, ev],
    );
  };

  const handleCreate = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = webhookFormSchema.safeParse({
      name,
      targetUrl: url,
      eventTypes: selectedEvents,
    });
    if (!parsed.success) {
      const nextErrors: WebhookFieldErrors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof WebhookFormValues | undefined;
        if (key && !nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      setFormError(parsed.error.issues[0]?.message ?? 'Please fix the webhook form errors');
      return;
    }
    setFieldErrors({});
    setFormError(null);
    createMutation.mutate(parsed.data);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
            Outbound Webhooks
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            HMAC-SHA256 signed webhook deliveries with SSRF protection and manual replay.
          </p>
        </div>
        {!canWrite && (
          <span className="rounded-full bg-slate-200 px-3 py-1 text-xs font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-300">
            Read-Only ({activeRole})
          </span>
        )}
      </div>

      {oneTimeSecret && (
        <div
          role="alert"
          data-testid="one-time-secret-banner"
          className="rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-emerald-950 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-100"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold">
                One-Time Signing Secret — Copy Now (Will Not Be Shown Again)
              </h2>
              <code className="mt-2 block break-all rounded bg-emerald-100 px-3 py-2 font-mono text-xs dark:bg-emerald-900/70">
                {oneTimeSecret}
              </code>
            </div>
            <button
              type="button"
              onClick={() => setOneTimeSecret(null)}
              className="rounded-md border border-emerald-400 px-2.5 py-1 text-xs font-medium hover:bg-emerald-100 dark:border-emerald-700 dark:hover:bg-emerald-900"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {canWrite && (
        <form
          onSubmit={handleCreate}
          noValidate
          className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="grid gap-3 md:grid-cols-3">
            <input
              type="text"
              aria-label="Webhook name"
              aria-invalid={Boolean(fieldErrors.name)}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Endpoint name (e.g. Slack Relay)"
              className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
            <input
              type="url"
              aria-label="Webhook target URL"
              aria-invalid={Boolean(fieldErrors.targetUrl)}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://hooks.example.com/worksphere"
              className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
            <button
              type="submit"
              disabled={createMutation.isPending}
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
            >
              <Plus className="h-4 w-4" aria-hidden={true} />
              Add Endpoint
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {SUPPORTED_WEBHOOK_EVENTS.map((ev) => {
              const checked = selectedEvents.includes(ev);
              return (
                <label
                  key={ev}
                  className={`cursor-pointer rounded-full border px-2.5 py-1 text-xs font-medium ${
                    checked
                      ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-600/20 dark:text-brand-100'
                      : 'border-slate-300 text-slate-600 dark:border-slate-700 dark:text-slate-400'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleEvent(ev)}
                    className="sr-only"
                  />
                  {ev}
                </label>
              );
            })}
          </div>
          {formError && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {formError}
            </p>
          )}
        </form>
      )}

      {isLoading ? (
        <LoadingState label="Loading webhook endpoints..." />
      ) : error ? (
        <ErrorState
          message={error instanceof Error ? error.message : 'Failed to load webhooks'}
          onRetry={() => void refetch()}
        />
      ) : endpoints.length === 0 ? (
        <EmptyState
          title="No webhook endpoints configured"
          description="Register an HTTPS endpoint to receive signed event deliveries."
        />
      ) : (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-3 lg:col-span-2">
            {endpoints.map((ep) => (
              <div
                key={ep.id}
                onClick={() => setSelectedEndpointId(ep.id)}
                className={`cursor-pointer rounded-xl border p-4 transition-colors ${
                  ep.id === activeEndpointId
                    ? 'border-brand-500 bg-brand-50/40 dark:bg-brand-600/10'
                    : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="truncate text-base font-semibold text-slate-900 dark:text-slate-100">
                      {ep.name}
                    </h2>
                    <p className="truncate font-mono text-xs text-slate-500 dark:text-slate-400">
                      {ep.url}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <StatusBadge value={ep.isActive ? 'ACTIVE' : 'ARCHIVED'} />
                    {canWrite && (
                      <>
                        <button
                          type="button"
                          aria-label={`Rotate secret for ${ep.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            rotateMutation.mutate(ep.id);
                          }}
                          className="rounded-md border border-slate-300 p-1.5 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          <KeyRound className="h-4 w-4" aria-hidden={true} />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete ${ep.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteMutation.mutate(ep.id);
                          }}
                          className="rounded-md border border-red-300 p-1.5 text-red-600 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/50"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden={true} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <section
            aria-label="Webhook delivery history"
            className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
          >
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Delivery History
            </h2>
            {deliveriesLoading ? (
              <p className="mt-4 text-sm text-slate-500">Loading deliveries...</p>
            ) : deliveries.length === 0 ? (
              <p className="mt-4 text-sm text-slate-500 dark:text-slate-400">
                No deliveries recorded for this endpoint yet.
              </p>
            ) : (
              <ul className="mt-4 space-y-2.5">
                {deliveries.map((d) => {
                  const eventLabel = d.eventType ?? d.eventName;
                  const attemptCount = d.attempts ?? d.attemptCount;
                  const httpCode = d.httpStatus ?? d.httpStatusCode;
                  return (
                    <li
                      key={d.id}
                      className="rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-800"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-medium">{eventLabel}</span>
                        <StatusBadge value={d.status} />
                      </div>
                      <p className="mt-1 text-slate-500">
                        Attempts: {attemptCount} {httpCode ? `• HTTP ${httpCode}` : ''}
                      </p>
                      {canWrite && (d.status === 'FAILED' || d.status === 'DEAD_LETTER') && (
                        <button
                          type="button"
                          onClick={() => replayMutation.mutate(d.id)}
                          className="mt-2 inline-flex items-center gap-1 rounded bg-brand-600 px-2 py-1 text-xs font-semibold text-white hover:bg-brand-700"
                        >
                          <RotateCw className="h-3 w-3" aria-hidden={true} />
                          Replay
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

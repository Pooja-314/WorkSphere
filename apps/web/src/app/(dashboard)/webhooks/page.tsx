'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { z } from 'zod';
import { RunStrip } from '@/components/RunStrip';
import { Switch } from '@/components/Switch';
import {
  EmptyState,
  ErrorState,
  FormError,
  LoadingState,
  StatusBadge,
} from '@/components/StateViews';
import {
  Button,
  ConfirmButton,
  cx,
  Field,
  Input,
  PageHeader,
  Pagination,
  Panel,
} from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDateTime, humanize } from '@/lib/format';
import { canReadWebhooks, canWriteWebhooks } from '@/lib/rbac';
import { toast } from '@/lib/toast';
import {
  SUPPORTED_WEBHOOK_EVENTS,
  type PaginationMeta,
  type SupportedWebhookEvent,
  type WebhookDeliveryDto,
  type WebhookEndpointDto,
} from '@/lib/types';

const PAGE_SIZE = 25;
const DELIVERIES_PAGE_SIZE = 10;

const webhookSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Webhook name must be at least 2 characters')
    .max(120, 'Webhook name must be at most 120 characters'),
  url: z
    .string()
    .trim()
    .refine((value) => {
      try {
        return ['http:', 'https:'].includes(new URL(value).protocol);
      } catch {
        return false;
      }
    }, 'Enter a full web address, starting with https://'),
  events: z.array(z.enum(SUPPORTED_WEBHOOK_EVENTS)).min(1, 'Select at least one event'),
});

type SecretResponse = { signingSecret?: string };
type DeliveryItem = WebhookDeliveryDto & {
  eventType?: string;
  attempts?: number;
  httpStatus?: number | null;
};

function EndpointForm({ orgId, onSecret }: { orgId: string; onSecret: (secret: string) => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<SupportedWebhookEvent[]>(['task.created']);
  const [errors, setErrors] = useState<Partial<Record<'name' | 'url' | 'events', string[]>>>({});
  const [formError, setFormError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: (values: z.infer<typeof webhookSchema>) =>
      apiClient.post<SecretResponse>(`/organizations/${orgId}/webhooks`, {
        name: values.name,
        url: values.url,
        subscribedEvents: values.events,
        isActive: true,
      }),
    onSuccess: async (res) => {
      setName('');
      setUrl('');
      if (res.signingSecret) onSecret(res.signingSecret);
      await queryClient.invalidateQueries({ queryKey: ['webhooks', orgId] });
    },
    onError: (err) => setFormError(errorMessage(err, 'Failed to create webhook endpoint')),
  });

  return (
    <Panel title="New endpoint">
      <form
        noValidate
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          const parsed = webhookSchema.safeParse({ name, url, events });
          setErrors(parsed.success ? {} : parsed.error.flatten().fieldErrors);
          setFormError(null);
          if (parsed.success) create.mutate(parsed.data);
        }}
      >
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <Field label="Webhook name" error={errors.name?.[0]}>
            <Input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Webhook target URL" error={errors.url?.[0]}>
            <Input type="url" value={url} onChange={(e) => setUrl(e.target.value)} />
          </Field>
        </div>
        <fieldset>
          <legend className="mb-1 font-medium">Send when</legend>
          <div className="grid grid-cols-2 gap-x-4 sm:grid-cols-4">
            {SUPPORTED_WEBHOOK_EVENTS.map((event) => (
              <label key={event} className="flex min-h-9 cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-[rgb(var(--accent))]"
                  checked={events.includes(event)}
                  onChange={() =>
                    setEvents((prev) =>
                      prev.includes(event) ? prev.filter((e) => e !== event) : [...prev, event],
                    )
                  }
                />
                {humanize(event)}
              </label>
            ))}
          </div>
          {errors.events && <p className="text-xs font-medium text-bad">{errors.events[0]}</p>}
        </fieldset>
        <FormError>{formError}</FormError>
        <Button type="submit" pending={create.isPending}>
          <Plus className="h-4 w-4" aria-hidden={true} />
          Add endpoint
        </Button>
      </form>
    </Panel>
  );
}

function SecretNotice({ secret, onDismiss }: { secret: string; onDismiss: () => void }) {
  return (
    <div
      role="alert"
      data-testid="one-time-secret-banner"
      className="rounded-lg bg-warn-soft shadow-plate p-4"
    >
      <h2 className="font-semibold text-warn">Copy this signing secret now</h2>
      <p className="mt-1 max-w-prose">
        It is shown once. Your server uses it to check that a request really came from WorkSphere.
      </p>
      <code className="mt-3 block break-all rounded bg-surface px-3 py-2 font-mono">{secret}</code>
      <div className="mt-3 flex gap-2">
        <Button
          size="sm"
          onClick={() =>
            navigator.clipboard.writeText(secret).then(
              () => toast.success('Secret copied.'),
              () => toast.error('Copying is blocked here. Select the text and copy it yourself.'),
            )
          }
        >
          Copy secret
        </Button>
        <Button size="sm" variant="secondary" onClick={onDismiss}>
          I have saved it
        </Button>
      </div>
    </div>
  );
}

function Deliveries({
  orgId,
  endpoint,
  canWrite,
}: {
  orgId: string;
  endpoint: WebhookEndpointDto;
  canWrite: boolean;
}) {
  const queryClient = useQueryClient();
  const [offset, setOffset] = useState(0);
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['webhook-deliveries', orgId, endpoint.id, offset],
    queryFn: () =>
      apiClient.get<{ items: DeliveryItem[] } & PaginationMeta>(
        `/organizations/${orgId}/webhooks/${endpoint.id}/deliveries?limit=${DELIVERIES_PAGE_SIZE}&offset=${offset}`,
      ),
  });
  const replay = useMutation({
    mutationFn: (id: string) =>
      apiClient.post(`/organizations/${orgId}/webhooks/deliveries/${id}/replay`),
    onSuccess: async () => {
      toast.success('Sending it again.');
      await queryClient.invalidateQueries({ queryKey: ['webhook-deliveries', orgId, endpoint.id] });
    },
  });
  const items = data?.items ?? [];

  return (
    <Panel
      title="Deliveries"
      description={endpoint.name}
      aria-label="Webhook delivery history"
      flush
      actions={
        <Button variant="secondary" size="sm" onClick={() => void refetch()}>
          Refresh
        </Button>
      }
    >
      {isPending ? (
        <LoadingState label="Loading deliveries..." rows={3} />
      ) : error ? (
        <div className="p-4">
          <ErrorState
            message={errorMessage(error, 'Failed to load deliveries')}
            onRetry={() => void refetch()}
          />
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="Nothing sent yet"
          description="Requests show here once a matching event happens."
        />
      ) : (
        <>
          <RunStrip
            results={items.map((d) => ({
              id: d.id,
              ok:
                d.status === 'DELIVERED'
                  ? true
                  : d.status === 'FAILED' || d.status === 'DEAD_LETTER'
                    ? false
                    : null,
              label: `${humanize(d.eventType ?? d.eventName)}, ${formatDateTime(d.createdAt)}`,
            }))}
          />
          <ul className="divide-y divide-line">
            {items.map((d) => {
              const attempts = d.attempts ?? d.attemptCount;
              const httpStatus = d.httpStatus ?? d.httpStatusCode;
              return (
                <li key={d.id} className="px-4 py-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate font-medium">
                      {humanize(d.eventType ?? d.eventName)}
                    </span>
                    <StatusBadge value={d.status} />
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs text-ink-3">
                      {formatDateTime(d.createdAt)}, {attempts} {attempts === 1 ? 'try' : 'tries'}
                      {httpStatus ? `, HTTP ${httpStatus}` : ''}
                    </p>
                    {canWrite && (d.status === 'FAILED' || d.status === 'DEAD_LETTER') && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={replay.isPending}
                        onClick={() => replay.mutate(d.id)}
                      >
                        Send again
                      </Button>
                    )}
                  </div>
                  {d.lastError && d.status !== 'DELIVERED' && (
                    <p className="mt-1 break-words text-xs text-bad">{d.lastError}</p>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {data && <Pagination {...data} onChange={setOffset} noun="Delivery" />}
    </Panel>
  );
}

export default function WebhooksPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const canRead = canReadWebhooks(activeRole);
  const canWrite = canWriteWebhooks(activeRole);

  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['webhooks', orgId, offset],
    queryFn: () =>
      apiClient.get<{ items: WebhookEndpointDto[] } & PaginationMeta>(
        `/organizations/${orgId}/webhooks?limit=${PAGE_SIZE}&offset=${offset}`,
      ),
    enabled: Boolean(orgId && canRead),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['webhooks', orgId] });

  const toggle = useMutation({
    mutationFn: (endpoint: WebhookEndpointDto) =>
      apiClient.patch(`/organizations/${orgId}/webhooks/${endpoint.id}`, {
        isActive: !endpoint.isActive,
      }),
    onSuccess: refresh,
  });
  const rotate = useMutation({
    mutationFn: (id: string) =>
      apiClient.post<SecretResponse>(`/organizations/${orgId}/webhooks/${id}/rotate-secret`),
    onSuccess: async (res) => {
      setSecret(res.signingSecret ?? null);
      window.scrollTo({ top: 0 });
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/webhooks/${id}`),
    onSuccess: async () => {
      toast.success('Endpoint deleted.');
      setOffset(0);
      await refresh();
    },
  });

  if (!canRead) {
    return (
      <ErrorState
        title="Access restricted"
        message="Owners, project managers and auditors can see webhooks."
      />
    );
  }

  const endpoints = data?.items ?? [];
  const selected = endpoints.find((ep) => ep.id === selectedId) ?? endpoints[0];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Webhooks"
        object="webhooks"
        description="Tell another system when something happens here. Every request is signed, and failed ones are tried again."
        actions={!canWrite && <span className="text-ink-2">Read only</span>}
      />
      {secret && <SecretNotice secret={secret} onDismiss={() => setSecret(null)} />}
      {canWrite && orgId && <EndpointForm orgId={orgId} onSecret={setSecret} />}

      {error ? (
        <ErrorState
          title="Endpoints could not be loaded"
          message={errorMessage(error, 'Failed to load webhooks')}
          onRetry={() => void refetch()}
        />
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Panel title="Endpoints" flush>
            {isPending ? (
              <LoadingState label="Loading webhook endpoints..." />
            ) : endpoints.length === 0 ? (
              <EmptyState
                title="No endpoints yet"
                description="An endpoint is a web address that WorkSphere sends events to."
              />
            ) : (
              <ul className="divide-y divide-line">
                {endpoints.map((ep) => (
                  <li
                    key={ep.id}
                    className={cx('px-4 py-3', ep.id === selected?.id && 'bg-accent-soft')}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <button
                        type="button"
                        aria-pressed={ep.id === selected?.id}
                        onClick={() => setSelectedId(ep.id)}
                        className="min-w-0 flex-1 rounded-sm text-left"
                      >
                        <span className="block break-words font-medium">{ep.name}</span>
                        <span className="block break-all text-ink-2">{ep.url}</span>
                        <span className="block text-xs text-ink-3">
                          {ep.subscribedEvents.map(humanize).join(', ')}
                        </span>
                      </button>
                      {canWrite ? (
                        <Switch
                          on={ep.isActive}
                          label={`Turn ${ep.isActive ? 'off' : 'on'} ${ep.name}`}
                          disabled={toggle.isPending}
                          onClick={() => toggle.mutate(ep)}
                        />
                      ) : (
                        <span className="text-ink-2">{ep.isActive ? 'On' : 'Off'}</span>
                      )}
                    </div>
                    {canWrite && (
                      <div className="mt-2 flex flex-wrap gap-2">
                        <ConfirmButton
                          variant="secondary"
                          aria-label={`Rotate secret for ${ep.name}`}
                          title="Replace the signing secret?"
                          message="The current secret stops working straight away. Until your server has the new one, it will reject requests from WorkSphere."
                          confirmLabel="Replace secret"
                          disabled={rotate.isPending}
                          onConfirm={() => rotate.mutate(ep.id)}
                        >
                          New secret
                        </ConfirmButton>
                        <ConfirmButton
                          aria-label={`Delete ${ep.name}`}
                          title={`Delete ${ep.name}?`}
                          message="WorkSphere stops sending events to this address."
                          confirmLabel="Delete endpoint"
                          disabled={remove.isPending}
                          onConfirm={() => remove.mutate(ep.id)}
                        >
                          Delete
                        </ConfirmButton>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {data && <Pagination {...data} onChange={setOffset} noun="Endpoint" />}
          </Panel>
          {selected && orgId && (
            <Deliveries key={selected.id} orgId={orgId} endpoint={selected} canWrite={canWrite} />
          )}
        </div>
      )}
    </div>
  );
}

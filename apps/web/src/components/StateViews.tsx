'use client';

import React from 'react';
import { Button, cx } from '@/components/ui';
import { humanize } from '@/lib/format';

/** Grey rows in the shape of what is coming. The label is read out, not drawn. */
export function LoadingState({
  label = 'Loading...',
  rows = 4,
}: {
  label?: string;
  rows?: number;
}) {
  return (
    <div role="status" aria-live="polite" className="space-y-3 p-4">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex animate-pulse items-center gap-4" aria-hidden="true">
          <div className="h-4 flex-1 rounded-sm bg-sunken" />
          <div className="h-4 w-20 rounded-sm bg-sunken" />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="px-4 py-10 text-center">
      <h3 className="font-semibold text-ink">{title}</h3>
      <p className="mx-auto mt-1 max-w-md text-ink-2">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({
  title = 'Something went wrong',
  message,
  onRetry,
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start justify-between gap-3 rounded-lg border border-bad/40 bg-bad-soft p-4 text-bad sm:flex-row sm:items-center"
    >
      <div>
        <h3 className="font-semibold">{title}</h3>
        <p className="mt-0.5">{message}</p>
      </div>
      {onRetry && (
        <Button variant="secondary" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** Error line inside a form. */
export function FormError({ children }: { children: React.ReactNode }) {
  return children ? (
    <div role="alert" className="rounded bg-bad-soft px-3 py-2 font-medium text-bad">
      {children}
    </div>
  ) : null;
}

const TONES = {
  ok: 'bg-ok-soft text-ok',
  info: 'bg-info-soft text-info',
  accent: 'bg-accent-soft text-accent',
  warn: 'bg-warn-soft text-warn',
  bad: 'bg-bad-soft text-bad',
  plain: 'bg-sunken text-ink-2',
} as const;

const BADGE_TONES: Record<string, keyof typeof TONES> = {
  ACTIVE: 'ok',
  DONE: 'ok',
  SUCCEEDED: 'ok',
  DELIVERED: 'ok',
  COMPLETED: 'ok',
  ACCEPTED: 'ok',
  HEALTHY: 'ok',
  IN_PROGRESS: 'info',
  RUNNING: 'info',
  OPEN: 'info',
  IN_REVIEW: 'accent',
  PENDING: 'warn',
  ON_HOLD: 'warn',
  HIGH: 'warn',
  AT_RISK: 'warn',
  URGENT: 'bad',
  BLOCKED: 'bad',
  FAILED: 'bad',
  DEAD_LETTER: 'bad',
  CRITICAL: 'bad',
};

export function StatusBadge({ value }: { value: string }) {
  return (
    <span
      className={cx(
        'inline-flex whitespace-nowrap rounded-sm px-2 py-0.5 text-xs font-medium',
        TONES[BADGE_TONES[value] ?? 'plain'],
      )}
    >
      {humanize(value)}
    </span>
  );
}

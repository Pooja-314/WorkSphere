'use client';

import React from 'react';
import { PageObject } from '@/components/PageObject';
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
        <div key={i} className="flex items-center gap-4" aria-hidden="true">
          <div className="shimmer h-5 flex-1 rounded-sm" />
          <div className="shimmer h-5 w-20 rounded-sm" />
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
    <div className="px-4 pb-10 pt-5 text-center">
      <PageObject name="empty" className="mx-auto w-40" />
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
      className="flex flex-col items-start justify-between gap-3 rounded-lg bg-bad-soft p-4 text-bad shadow-plate sm:flex-row sm:items-center"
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
    <div role="alert" className="drop-in rounded bg-bad-soft px-3 py-2 font-medium text-bad">
      {children}
    </div>
  ) : null;
}

/** Which enamel a state gets. The word always stands beside it, so colour never carries it alone. */
const MARKS: Record<string, string> = {
  ACTIVE: '--done',
  DONE: '--done',
  SUCCEEDED: '--done',
  DELIVERED: '--done',
  COMPLETED: '--done',
  ACCEPTED: '--done',
  HEALTHY: '--done',
  IN_PROGRESS: '--progress',
  RUNNING: '--progress',
  OPEN: '--progress',
  IN_REVIEW: '--review',
  PENDING: '--review',
  ON_HOLD: '--review',
  AT_RISK: '--review',
  BLOCKED: '--blocked',
  FAILED: '--blocked',
  DEAD_LETTER: '--blocked',
  CRITICAL: '--blocked',
};

const PRIORITY_LEVELS: Record<string, number> = { LOW: 1, MEDIUM: 2, HIGH: 3, URGENT: 4 };

/** Four rising bars, filled to the level. */
function PriorityMark({ level }: { level: number }) {
  return (
    <span aria-hidden="true" className="flex h-3 items-end gap-px">
      {[1, 2, 3, 4].map((bar) => (
        <span
          key={bar}
          style={{ height: `${bar * 25}%` }}
          className={cx(
            'w-[3px] rounded-[1px]',
            bar > level ? 'bg-line-strong/35' : level === 4 ? 'bg-blocked' : 'bg-ink-2',
          )}
        />
      ))}
    </span>
  );
}

export function StatusBadge({ value }: { value: string }) {
  const level = PRIORITY_LEVELS[value];
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap text-xs font-medium text-ink-2">
      {level ? (
        <PriorityMark level={level} />
      ) : (
        <span
          aria-hidden="true"
          className="tile h-2.5 w-3 rounded-[2px]"
          style={{ '--enamel': `var(${MARKS[value] ?? '--todo'})` } as React.CSSProperties}
        />
      )}
      {humanize(value)}
    </span>
  );
}

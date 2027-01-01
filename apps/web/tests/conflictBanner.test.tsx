import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ConflictBanner } from '@/components/ConflictBanner';
import { ApiError, isConcurrencyConflict } from '@/lib/apiClient';

describe('ConflictBanner & optimistic concurrency handling', () => {
  it('renders 409 stale-edit banner with task context and triggers reload/dismiss actions', async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    const onDismiss = vi.fn();

    render(
      <ConflictBanner
        taskTitle="Migrate auth tokens"
        expectedVersion={3}
        requestId="req-409-xyz"
        onReload={onReload}
        onDismiss={onDismiss}
      />,
    );

    const banner = screen.getByTestId('concurrency-conflict-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('409 OPTIMISTIC_CONCURRENCY_CONFLICT');
    expect(banner).toHaveTextContent('Migrate auth tokens');
    expect(banner).toHaveTextContent('v3');
    expect(banner).toHaveTextContent('req-409-xyz');

    await user.click(screen.getByRole('button', { name: /reload latest/i }));
    expect(onReload).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('correctly identifies 409 OPTIMISTIC_CONCURRENCY_CONFLICT via isConcurrencyConflict', () => {
    const conflictErr = new ApiError({
      status: 409,
      code: 'OPTIMISTIC_CONCURRENCY_CONFLICT',
      message: 'Version mismatch',
      requestId: 'req-1',
    });
    const otherErr = new ApiError({
      status: 409,
      code: 'DUPLICATE_SLUG',
      message: 'Slug exists',
    });

    expect(isConcurrencyConflict(conflictErr)).toBe(true);
    expect(isConcurrencyConflict(otherErr)).toBe(false);
    expect(isConcurrencyConflict(new Error('generic'))).toBe(false);
  });
});

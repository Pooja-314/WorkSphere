'use client';

import React from 'react';
import { ErrorState } from '@/components/StateViews';

export default function DashboardError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <ErrorState
      title="This page stopped working"
      message={error.message || 'Something unexpected happened. Your saved work is not affected.'}
      onRetry={reset}
    />
  );
}

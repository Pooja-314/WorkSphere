'use client';

import React from 'react';
import Link from 'next/link';
import { Logo } from '@/components/Logo';
import { buttonClass } from '@/components/ui';

export default function NotFound() {
  return (
    <main id="main-content" className="mx-auto max-w-md px-4 pt-24">
      <Logo />
      <h1 className="mt-8 text-xl font-semibold">Page not found</h1>
      <p className="mt-2 text-ink-2">
        The address may be wrong, or the page may have moved. Nothing has been lost.
      </p>
      <Link href="/dashboard" className={`${buttonClass()} mt-6`}>
        Go to the dashboard
      </Link>
    </main>
  );
}

'use client';

import React from 'react';
import Link from 'next/link';
import { Logo } from '@/components/Logo';
import { PageObject } from '@/components/PageObject';
import { buttonClass } from '@/components/ui';

export default function NotFound() {
  return (
    <main id="main-content" className="mx-auto max-w-md px-4 pt-24">
      <Logo />
      <PageObject name="missing" className="-ml-6 mt-8 w-64" />
      <h1 className="mt-4 text-xl font-semibold">Page not found</h1>
      <p className="mt-2 text-ink-2">
        The address may be wrong, or the page may have moved. Nothing has been lost.
      </p>
      <Link href="/dashboard" className={`${buttonClass()} mt-6`}>
        Go to the dashboard
      </Link>
    </main>
  );
}

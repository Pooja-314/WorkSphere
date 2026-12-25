'use client';

import React from 'react';
import dynamic from 'next/dynamic';
import { Logo } from '@/components/Logo';

// Decorative and only for large screens, so it loads after the form is usable
const Figure = dynamic(() => import('@lucasmarkes/hairline/react').then((m) => m.Riffle), {
  ssr: false,
});

export function AuthShell({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <main id="main-content" className="flex flex-col px-6 py-8 sm:px-12">
        <Logo />
        <div className="my-auto w-full max-w-sm py-12">
          <h1 className="text-xl font-semibold">{title}</h1>
          {description && <p className="mt-1 text-ink-2">{description}</p>}
          <div className="mt-6">{children}</div>
        </div>
      </main>
      <aside className="hidden flex-col justify-center border-l border-line bg-sunken px-12 lg:flex">
        <div className="mx-auto w-full max-w-lg">
          <div inert className="aspect-[5/4]">
            <Figure />
          </div>
          <p className="mt-6 max-w-md text-lg">
            Every project, task and deadline in one place, kept separate for each organization you
            work with.
          </p>
        </div>
      </aside>
    </div>
  );
}

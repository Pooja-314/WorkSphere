'use client';

import React, { useState } from 'react';
import { IntroBoard } from '@/components/board/IntroBoard';
import { Logo } from '@/components/Logo';

/** How many of the form's fields hold something the browser accepts, scaled to three steps. */
function progressOf(container: HTMLElement): number {
  const fields = [...container.querySelectorAll('input')];
  const done = fields.filter((field) => field.value !== '' && field.validity.valid).length;
  if (done === 0) return 0;
  return done === fields.length ? 2 : 1;
}

export function AuthShell({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  const [step, setStep] = useState(0);
  return (
    <div className="flex min-h-screen flex-col bg-[#17454d] lg:grid lg:grid-cols-[minmax(27rem,5fr)_minmax(0,8fr)]">
      <main
        id="main-content"
        onInput={(e) => setStep(progressOf(e.currentTarget))}
        className="z-10 flex flex-1 flex-col bg-surface px-6 py-7 shadow-raised max-lg:order-2 max-lg:-mt-4 max-lg:rounded-t-[18px] sm:px-14 lg:py-10"
      >
        <div className="mx-auto w-full max-w-sm max-lg:hidden">
          <Logo />
        </div>
        <div className="page-in mx-auto w-full max-w-sm lg:my-auto lg:py-12">
          <h1 className="text-xl font-semibold sm:text-2xl">{title}</h1>
          {description && <p className="mt-1 text-ink-2">{description}</p>}
          <div className="mt-7">{children}</div>
        </div>
      </main>
      <aside
        aria-label="About WorkSphere"
        className="relative overflow-hidden text-[#f4f6f2] max-lg:order-1"
      >
        <IntroBoard step={step} />
        <div className="pointer-events-none relative px-6 pt-6 sm:px-14 lg:pt-14">
          <div className="mb-5 lg:hidden">
            <Logo inverse />
          </div>
          <p
            style={{ fontStretch: '116%' }}
            className="max-w-[15ch] text-xl font-semibold leading-tight max-lg:max-w-none lg:text-3xl"
          >
            See where all the work stands.
          </p>
          <p className="mt-3 max-w-[46ch] text-[#cfdedd] lg:mt-5 lg:text-base">
            Every project, task and deadline in one place, kept separate for each organization you
            work with.
          </p>
        </div>
        <img
          src="/art/board.webp"
          width={1200}
          height={420}
          alt=""
          className="h-40 w-full object-cover object-[60%_50%] sm:h-56 lg:hidden"
        />
        <p className="pointer-events-none absolute bottom-10 left-14 text-[#cfdedd] max-lg:hidden">
          Each tile is a task. Click one to move it on.
        </p>
      </aside>
    </div>
  );
}

import React from 'react';

/** The wordmark sits over a small status rail: the same marks the app uses for work. */
export function Logo() {
  return (
    <span className="inline-flex w-fit flex-col gap-1">
      <span className="text-base font-semibold leading-none text-ink">WorkSphere</span>
      <span aria-hidden="true" className="flex h-1 gap-0.5">
        <span className="grow-[4] rounded-sm bg-ok" />
        <span className="grow-[2] rounded-sm bg-accent" />
        <span className="grow-[3] rounded-sm bg-info" />
        <span className="grow rounded-sm bg-line-strong" />
      </span>
    </span>
  );
}

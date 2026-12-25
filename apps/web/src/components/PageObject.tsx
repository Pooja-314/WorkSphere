import React from 'react';

export type ObjectName =
  | 'tasks'
  | 'projects'
  | 'analytics'
  | 'notifications'
  | 'workflows'
  | 'webhooks'
  | 'organization'
  | 'audit'
  | 'profile'
  | 'platform'
  | 'empty'
  | 'missing';

/** A rendered object from public/art (made by art/render.mjs). It drifts a little with the pointer. */
export function PageObject({ name, className }: { name: ObjectName; className?: string }) {
  return (
    <span aria-hidden="true" data-drift className={`object block shrink-0 ${className ?? ''}`}>
      {(['light', 'dark'] as const).map((theme) => (
        // Small, already compressed and different per theme, so next/image has nothing to add
        <img
          key={theme}
          src={`/art/${name}-${theme}.webp`}
          width={440}
          height={330}
          alt=""
          loading={theme === 'light' ? 'eager' : 'lazy'}
          draggable={false}
          className={`h-auto w-full ${theme === 'light' ? 'dark:hidden' : 'hidden dark:block'}`}
        />
      ))}
    </span>
  );
}

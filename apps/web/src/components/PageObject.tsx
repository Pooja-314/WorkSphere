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
      {/* Small and already compressed, so next/image has nothing to add */}
      <img
        src={`/art/${name}.webp`}
        width={440}
        height={330}
        alt=""
        draggable={false}
        className="h-auto w-full"
      />
    </span>
  );
}

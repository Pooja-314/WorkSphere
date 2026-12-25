import React from 'react';
import { cx } from '@/components/ui';

function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = words.length > 1 ? [words[0], words.at(-1)] : [words[0]];
  return letters.map((word) => [...(word ?? '')][0] ?? '').join('');
}

/** A person as a counter with their initials. Stone, not colour: colour means task status. */
export function PersonToken({ name, small = false }: { name: string; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'key pointer-events-none inline-flex shrink-0 items-center justify-center rounded-full font-semibold uppercase text-ink-2',
        small ? 'h-6 w-6 text-[10px]' : 'h-9 w-9 text-xs',
      )}
    >
      {initials(name)}
    </span>
  );
}

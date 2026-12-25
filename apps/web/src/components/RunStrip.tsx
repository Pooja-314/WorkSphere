import React from 'react';
import { cx } from '@/components/ui';

/** Results in a row, newest on the right: one tile each, sunk and red where it failed. */
export function RunStrip({
  results,
}: {
  results: Array<{ id: string; ok: boolean | null; label: string }>;
}) {
  if (results.length < 2) return null;
  return (
    <div aria-hidden="true" className="flex items-end gap-1 border-b border-line px-4 pb-3 pt-3.5">
      {[...results].reverse().map((result, i) => (
        <span
          key={result.id}
          data-tip={result.label}
          style={{ animationDelay: `${i * 25}ms` }}
          className={cx(
            'tile drop-in max-w-6 flex-1 rounded-[3px]',
            result.ok === false
              ? 'h-3 [--enamel:var(--blocked)]'
              : result.ok
                ? 'h-6 [--enamel:var(--done)]'
                : 'h-4 [--enamel:var(--review)]',
          )}
        />
      ))}
    </div>
  );
}

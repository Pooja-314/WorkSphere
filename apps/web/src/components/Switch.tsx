import React from 'react';
import { cx } from '@/components/ui';

/** A slide switch. `label` says what pressing it does, for example "Turn off Night alerts". */
export function Switch({
  on,
  label,
  disabled,
  onClick,
}: {
  on: boolean;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      data-tip={label}
      disabled={disabled}
      onClick={onClick}
      className="group inline-flex h-8 shrink-0 items-center gap-2 rounded text-xs font-medium text-ink-2 disabled:cursor-not-allowed disabled:opacity-55"
    >
      {on ? 'On' : 'Off'}
      <span
        aria-hidden="true"
        className={cx(
          'well relative h-6 w-11 !rounded-full transition-colors duration-200',
          on && '!bg-done',
        )}
      >
        <span
          className={cx(
            'key absolute left-[3px] top-[2px] h-[18px] w-[18px] rounded-full !transition-transform !duration-200 group-active:scale-90',
            on && 'translate-x-5',
          )}
        />
      </span>
    </button>
  );
}

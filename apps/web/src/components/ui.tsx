'use client';

import React, { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Loader2, Search, X } from 'lucide-react';
import type { TaskStatus } from '@/lib/types';
import { PageObject, type ObjectName } from '@/components/PageObject';
import { humanize } from '@/lib/format';
import { motionAllowed } from '@/lib/motion';
import { MARKS, STATUS_TONES, type Tone } from '@/lib/status';
import { dismissToast, useToasts } from '@/lib/toast';

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'key key-main',
  secondary: 'key text-ink',
  quiet: 'text-ink-2 transition-colors hover:bg-sunken hover:text-ink',
  danger: 'key key-bad',
};

/** Shared by buttons and by links that look like buttons. */
export function buttonClass(variant: ButtonVariant = 'primary', size: 'sm' | 'md' = 'md'): string {
  return cx(
    'inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded font-medium',
    'disabled:cursor-not-allowed disabled:opacity-55',
    size === 'sm' ? 'h-8 px-3 text-xs' : 'h-9 px-4 text-sm',
    BUTTON_VARIANTS[variant],
  );
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md';
  pending?: boolean;
}

export function Button({
  variant,
  size,
  pending = false,
  disabled,
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      className={cx(buttonClass(variant, size), className)}
    >
      {pending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden={true} />}
      {children}
    </button>
  );
}

export function IconButton({
  label,
  danger = false,
  className,
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; danger?: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      data-tip={label}
      className={cx(
        'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-ink-2 transition duration-150 active:scale-90',
        'disabled:cursor-not-allowed disabled:opacity-55',
        danger ? 'hover:bg-bad-soft hover:text-bad' : 'hover:bg-sunken hover:text-ink',
        className,
      )}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Form controls
// ---------------------------------------------------------------------------

const CONTROL =
  'well field text-sm text-ink transition-[background-color,box-shadow] duration-150 placeholder:text-ink-3 focus:bg-surface disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:shadow-[inset_0_0_0_2px_rgb(var(--bad))]';

export const Input = React.forwardRef<HTMLInputElement, React.ComponentPropsWithoutRef<'input'>>(
  function Input({ className, ...rest }, ref) {
    return (
      <input ref={ref} {...rest} className={cx(CONTROL, 'h-9 w-full min-w-0 px-3', className)} />
    );
  },
);

export function Textarea({ className, ...rest }: React.ComponentPropsWithoutRef<'textarea'>) {
  return <textarea rows={3} {...rest} className={cx(CONTROL, 'w-full px-3 py-2', className)} />;
}

export function Select({ className, ...rest }: React.ComponentPropsWithoutRef<'select'>) {
  return (
    <select {...rest} className={cx(CONTROL, 'h-9 min-w-0 max-w-full pl-2 pr-1', className)} />
  );
}

interface FieldControlProps {
  id?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}

/** Ties a label, hint and error to the one control inside it. */
export function Field({
  label,
  error,
  hint,
  className,
  children,
}: {
  label: string;
  error?: string | null;
  hint?: React.ReactNode;
  className?: string;
  children: React.ReactElement<FieldControlProps>;
}) {
  const generatedId = useId();
  const id = children.props.id ?? generatedId;
  const noteId = `${id}-note`;
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1 block font-medium text-ink">
        {label}
      </label>
      {React.cloneElement(children, {
        id,
        'aria-invalid': Boolean(error),
        'aria-describedby': error || hint ? noteId : undefined,
      })}
      {(error || hint) && (
        <p
          id={noteId}
          className={cx('mt-1 text-xs', error ? 'font-medium text-bad' : 'text-ink-3')}
        >
          {error || hint}
        </p>
      )}
    </div>
  );
}

/** Reports the text once typing pauses, so each keystroke is not a request. */
export function SearchInput({
  label,
  value,
  onSearch,
  className,
}: {
  label: string;
  value: string;
  onSearch: (value: string) => void;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  const latest = useRef({ value, onSearch });
  latest.current = { value, onSearch };

  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    const timer = setTimeout(() => {
      const next = draft.trim();
      if (next !== latest.current.value) {
        latest.current.onSearch(next);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [draft]);

  return (
    <div className={cx('relative', className)}>
      <Search
        className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-ink-3"
        aria-hidden={true}
      />
      <Input
        type="search"
        aria-label={label}
        placeholder={label}
        maxLength={100}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        className="pl-9"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page structure
// ---------------------------------------------------------------------------

export function PageHeader({
  title,
  description,
  actions,
  object,
}: {
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  /** The page's own object, from public/art. */
  object?: ObjectName;
}) {
  return (
    <div className="flex items-end gap-4">
      <div className="min-w-0 flex-1">
        <h1 className="break-words text-xl font-semibold text-ink sm:text-2xl">{title}</h1>
        {description && <p className="mt-1.5 max-w-prose text-ink-2">{description}</p>}
        {actions && <div className="mt-4 flex flex-wrap items-center gap-2.5">{actions}</div>}
      </div>
      {object && (
        <PageObject
          name={object}
          className="-mb-5 -mt-3 w-28 self-end max-[360px]:hidden sm:-mb-7 sm:-mt-6 sm:w-48"
        />
      )}
    </div>
  );
}

export function Panel({
  title,
  description,
  actions,
  flush = false,
  className,
  children,
  ...rest
}: {
  title?: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  /** Rows or a table that should touch the panel's edges. */
  flush?: boolean;
  className?: string;
  children: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLElement>, 'title'>) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={title && !rest['aria-label'] ? headingId : undefined}
      {...rest}
      className={cx('plate min-w-0', className)}
    >
      {title && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <h2 id={headingId} className="font-semibold text-ink">
              {title}
            </h2>
            {description && <p className="mt-0.5 text-xs text-ink-3">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      <div className={flush ? cx('overflow-hidden', title ? 'rounded-b-lg' : 'rounded-lg') : 'p-4'}>
        {children}
      </div>
    </section>
  );
}

/** Table that scrolls inside its panel instead of widening the page. */
export function DataTable({
  label,
  head,
  children,
}: {
  label: string;
  head: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="relative overflow-x-auto">
      <table className="w-full border-collapse text-left" aria-label={label}>
        <thead className="border-b border-line text-xs text-ink-3">
          <tr>{head}</tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}

export function Th({ className, ...rest }: React.ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      scope="col"
      {...rest}
      className={cx('whitespace-nowrap px-4 py-2 font-medium', className)}
    />
  );
}

export function Td({ className, ...rest }: React.TdHTMLAttributes<HTMLTableCellElement>) {
  return <td {...rest} className={cx('px-4 py-2.5 align-middle', className)} />;
}

export function Pagination({
  total,
  limit,
  offset,
  onChange,
  noun,
}: {
  total: number;
  limit: number;
  offset: number;
  onChange: (offset: number) => void;
  noun: string;
}) {
  if (total <= limit && offset === 0) {
    return null;
  }
  return (
    <nav
      aria-label={`${noun} pages`}
      className="flex items-center justify-between gap-3 border-t border-line px-4 py-2 text-ink-2"
    >
      <span>
        {Math.min(offset + 1, total)}–{Math.min(offset + limit, total)} of {total}
      </span>
      <span className="flex">
        <IconButton
          label="Previous page"
          disabled={offset === 0}
          onClick={() => onChange(Math.max(0, offset - limit))}
        >
          <ChevronLeft className="h-4 w-4" aria-hidden={true} />
        </IconButton>
        <IconButton
          label="Next page"
          disabled={offset + limit >= total}
          onClick={() => onChange(offset + limit)}
        >
          <ChevronRight className="h-4 w-4" aria-hidden={true} />
        </IconButton>
      </span>
    </nav>
  );
}

// ---------------------------------------------------------------------------
// Status rail: WorkSphere's one signature, always drawn from real task counts
// ---------------------------------------------------------------------------

/** An enamel tile: a status as a colour and a mark. Always put the word near it too. */
export function Tile({
  tone,
  marked = true,
  className,
  style,
  children,
  ...rest
}: Omit<React.HTMLAttributes<HTMLSpanElement>, 'color'> & {
  tone: Tone;
  /** Leave the mark off only where the tile is too small to show it. */
  marked?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      {...rest}
      className={cx('tile inline-flex items-center justify-center', className)}
      style={{ '--enamel': `var(--${tone})`, ...style } as React.CSSProperties}
    >
      {marked && (
        <svg viewBox="0 0 16 16" className="mark">
          <path d={MARKS[tone]} />
        </svg>
      )}
      {children}
    </span>
  );
}

const RAIL_ORDER = Object.keys(STATUS_TONES) as TaskStatus[];

export function StatusRail({
  counts,
  legend = false,
  label,
}: {
  counts: Partial<Record<string, number>>;
  legend?: boolean;
  label: string;
}) {
  const parts = RAIL_ORDER.map((status) => ({ status, count: counts[status] ?? 0 }));
  const total = parts.reduce((sum, part) => sum + part.count, 0);
  const summary =
    total === 0
      ? 'no tasks'
      : parts
          .filter((part) => part.count > 0)
          .map((part) => `${part.count} ${humanize(part.status).toLowerCase()}`)
          .join(', ');
  return (
    <div>
      <div
        role="img"
        aria-label={`${label}: ${summary}`}
        className={cx('well flex gap-0.5', legend ? 'h-9 p-1.5 pb-2' : 'h-3.5 p-0.5 pb-1')}
      >
        {parts.map(
          ({ status, count }, i) =>
            count > 0 && (
              <Tile
                key={status}
                tone={STATUS_TONES[status]}
                marked={legend}
                data-tip={`${humanize(status)}: ${count} of ${total} (${Math.round((count / total) * 100)}%)`}
                className="grow-x min-w-0 overflow-hidden rounded-sm"
                style={{ flexGrow: count, animationDelay: `${i * 60}ms` }}
              />
            ),
        )}
      </div>
      {legend && (
        <ul className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
          {parts.map(({ status, count }) => (
            <li key={status} className="flex items-center gap-2 text-ink-2">
              <Tile tone={STATUS_TONES[status]} className="h-4 w-5 rounded-[3px]" />
              {humanize(status)}
              <span className="font-semibold text-ink">{count}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dialogs: native <dialog> brings the focus trap, Escape and inert background
// ---------------------------------------------------------------------------

const DialogClose = createContext<() => void>(() => undefined);
/** Closes the dialog around this component, with its closing movement. */
export const useDialogClose = () => useContext(DialogClose);

const DIALOG_SHAPES = {
  center:
    '!m-auto max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg rounded-lg [--enter-y:14px]',
  right: '!my-0 !ml-auto !mr-0 h-dvh max-h-none w-full max-w-2xl [--enter-x:40px]',
  left: '!my-0 !ml-0 !mr-auto h-dvh max-h-none w-72 max-w-[85vw] [--enter-x:-40px]',
} as const;

export function Dialog({
  label,
  shape = 'center',
  onClose,
  dismissOnBackdrop = true,
  children,
}: {
  label: string;
  shape?: keyof typeof DIALOG_SHAPES;
  onClose: () => void;
  dismissOnBackdrop?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  // Leaves the way it came in, then tells the page. Without motion it closes at once.
  const close = () => {
    const dialog = ref.current;
    if (!dialog || dialog.dataset.closing !== undefined) return;
    if (!motionAllowed()) {
      onClose();
      return;
    }
    dialog.dataset.closing = '';
    setTimeout(onClose, 150);
  };

  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement) {
        opener.focus();
      }
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
      onMouseDown={(e) => {
        if (dismissOnBackdrop && e.target === ref.current) {
          close();
        }
      }}
      className={cx(
        'overflow-y-auto border-0 bg-surface p-0 text-ink shadow-raised',
        DIALOG_SHAPES[shape],
      )}
    >
      <DialogClose.Provider value={close}>{children}</DialogClose.Provider>
    </dialog>
  );
}

export function DialogHeader({ title }: { title: string }) {
  const close = useDialogClose();
  return (
    <div className="flex items-center justify-between gap-4 border-b border-line py-2 pl-4 pr-2">
      <h2 className="text-base font-semibold">{title}</h2>
      <IconButton label="Close" onClick={close}>
        <X className="h-4 w-4" aria-hidden={true} />
      </IconButton>
    </div>
  );
}

/** A button that asks before doing something hard to undo. */
export function ConfirmButton({
  title,
  message,
  confirmLabel,
  onConfirm,
  iconLabel,
  children,
  ...rest
}: Omit<ButtonProps, 'onClick' | 'title'> & {
  title: string;
  message: React.ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  /** Renders an icon button with this accessible name instead of a text button. */
  iconLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {iconLabel ? (
        <IconButton label={iconLabel} danger disabled={rest.disabled} onClick={() => setOpen(true)}>
          {children}
        </IconButton>
      ) : (
        <Button variant="danger" size="sm" {...rest} onClick={() => setOpen(true)}>
          {children}
        </Button>
      )}
      {open && (
        <Dialog label={title} onClose={() => setOpen(false)}>
          <div className="p-5">
            <h2 className="text-base font-semibold">{title}</h2>
            <div className="mt-2 text-ink-2">{message}</div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  setOpen(false);
                  onConfirm();
                }}
              >
                {confirmLabel}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

export function Toaster() {
  const messages = useToasts();
  const ref = useRef<HTMLDivElement>(null);

  // Popovers share the top layer with modal dialogs, so a message is never hidden behind one
  useEffect(() => {
    const element = ref.current;
    if (!element?.showPopover) return;
    if (element.matches(':popover-open')) element.hidePopover();
    if (messages.length > 0) element.showPopover();
  }, [messages]);

  return (
    <div
      ref={ref}
      popover="manual"
      aria-live="polite"
      className="fixed inset-auto bottom-4 right-4 m-0 w-[calc(100vw-2rem)] max-w-sm space-y-2 overflow-visible bg-transparent p-0"
    >
      {messages.map((message) => (
        <div
          key={message.id}
          role={message.kind === 'error' ? 'alert' : 'status'}
          className={cx(
            'drop-in flex items-start justify-between gap-3 rounded-lg border bg-surface py-2 pl-4 pr-2 shadow-raised',
            message.kind === 'error' ? 'border-bad text-bad' : 'border-line text-ink',
          )}
        >
          <span className="flex min-w-0 items-start gap-3">
            <Tile
              tone={message.kind === 'error' ? 'blocked' : 'done'}
              className="mt-1.5 h-5 w-6 shrink-0 rounded-[4px]"
            />
            <p className="min-w-0 py-1.5">{message.text}</p>
          </span>
          <IconButton label="Dismiss message" onClick={() => dismissToast(message.id)}>
            <X className="h-4 w-4" aria-hidden={true} />
          </IconButton>
        </div>
      ))}
    </div>
  );
}

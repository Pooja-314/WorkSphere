import { ApiError } from './apiClient';

const LABELS: Record<string, string> = {
  TODO: 'To do',
  TASK_CREATED: 'Task created',
  AT_RISK: 'At risk',
  DEAD_LETTER: 'Gave up',
  FREE: 'Free',
};

/** `IN_PROGRESS` becomes `In progress`. */
export function humanize(value: string): string {
  const known = LABELS[value];
  if (known) {
    return known;
  }
  const words = value.replace(/[_.]/g, ' ').toLowerCase().trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export const formatDate = (iso: string): string => dateFormat.format(new Date(iso));
export const formatDateTime = (iso: string): string => dateTimeFormat.format(new Date(iso));

const startOfDay = (date: Date): number =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** How a due date reads today, in the viewer's own time zone. */
export function describeDue(
  iso: string,
  done: boolean,
  now = new Date(),
): { text: string; tone: 'late' | 'soon' | 'normal' } {
  const due = new Date(iso);
  if (done) {
    return { text: formatDate(iso), tone: 'normal' };
  }
  const days = Math.round((startOfDay(due) - startOfDay(now)) / 86_400_000);
  if (due.getTime() < now.getTime()) {
    return {
      text: days === 0 ? 'Overdue today' : `${-days} ${days === -1 ? 'day' : 'days'} late`,
      tone: 'late',
    };
  }
  if (days === 0) return { text: 'Today', tone: 'soon' };
  if (days === 1) return { text: 'Tomorrow', tone: 'soon' };
  if (days < 7) return { text: `In ${days} days`, tone: 'normal' };
  return { text: formatDate(iso), tone: 'normal' };
}

/** Local calendar date for `<input type="date">`. */
export function toDateInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A due date means "by the end of that day" where the person is. */
export function fromDateInput(value: string): string | null {
  return value ? new Date(`${value}T23:59:59`).toISOString() : null;
}

export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError || (error instanceof Error && error.message)) {
    return error.message;
  }
  return fallback;
}

import type { TaskStatus } from '@/lib/types';

/** A status colour in globals.css, for example "done" for --done. */
export type Tone = 'todo' | 'progress' | 'blocked' | 'review' | 'done';

export const STATUS_TONES: Record<TaskStatus, Tone> = {
  DONE: 'done',
  IN_REVIEW: 'review',
  IN_PROGRESS: 'progress',
  BLOCKED: 'blocked',
  TODO: 'todo',
};

/**
 * The mark engraved in each tile, so a status can be read without its colour. Strokes in a 16 by 16
 * box, shared by the page and the 3D board.
 */
export const MARKS: Record<Tone, string> = {
  todo: 'M8 3.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 0 0 0-9z',
  progress: 'M5.5 3.5L10.5 8L5.5 12.5',
  blocked: 'M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75',
  review: 'M1.75 8Q8 1 14.25 8Q8 15 1.75 8ZM8 7.9V8.1',
  done: 'M3.25 8.5L6.5 11.75L12.75 4.75',
};

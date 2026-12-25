import { useSyncExternalStore } from 'react';

export interface ToastMessage {
  id: number;
  kind: 'success' | 'error';
  text: string;
}

let messages: ToastMessage[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function set(next: ToastMessage[]): void {
  messages = next;
  listeners.forEach((listener) => listener());
}

function push(kind: ToastMessage['kind'], text: string): void {
  const id = nextId++;
  set([...messages.slice(-2), { id, kind, text }]);
  // Errors stay until dismissed, so nobody misses that something failed
  if (kind === 'success') {
    setTimeout(() => dismissToast(id), 5000);
  }
}

export const toast = {
  success: (text: string) => push('success', text),
  error: (text: string) => push('error', text),
};

export function dismissToast(id: number): void {
  set(messages.filter((message) => message.id !== id));
}

export function clearToasts(): void {
  set([]);
}

const EMPTY: ToastMessage[] = [];

export function useToasts(): ToastMessage[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => messages,
    () => EMPTY,
  );
}

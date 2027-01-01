import crypto from 'node:crypto';

const DISPOSABLE = /^ws_(restore|release)_test_[0-9a-f]{8}(_\d+)?$/;

/** A name that no other database can have, so creating and dropping it cannot hurt anything. */
export function disposablePrefix(purpose: 'restore' | 'release'): string {
  return `ws_${purpose}_test_${crypto.randomBytes(4).toString('hex')}`;
}

/** Call this right before creating, changing or dropping a database. */
export function assertDisposable(name: string): string {
  if (!DISPOSABLE.test(name)) {
    throw new Error(`REFUSED: "${name}" is not a database that a test created.`);
  }
  return name;
}

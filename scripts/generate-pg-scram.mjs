#!/usr/bin/env node
/**
 * Zero-dependency PostgreSQL SCRAM-SHA-256 verifier generator (RFC 7677).
 *
 * Usage (offline, no secrets in CLI args or files):
 *   1. Generate a 192-bit printable-ASCII password directly into a shell variable:
 *        PW="$(node scripts/generate-pg-scram.mjs --generate-password)"
 *   2. Compute the PostgreSQL SCRAM-SHA-256 verifier via stdin:
 *        HASH="$(printf '%s' "$PW" | node scripts/generate-pg-scram.mjs)"
 *   3. Store $PW only in Render's encrypted runtime environment variables,
 *      export $HASH for 01-init-roles-supabase.sql, then `unset PW`.
 */

import crypto from 'node:crypto';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const SCRAM_DEFAULT_ITERATIONS = 4096;
export const SCRAM_SALT_BYTES = 16;
export const MIN_PASSWORD_LENGTH = 16;

// Matches PostgreSQL's SCRAM-SHA-256$<iter>:<base64(salt)>$<base64(32B StoredKey)>:<base64(32B ServerKey)>
export const SCRAM_VERIFIER_REGEX =
  /^SCRAM-SHA-256\$([1-9][0-9]*):([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]{43}=):([A-Za-z0-9+/]{43}=)$/;

// Printable non-whitespace ASCII (0x21..0x7E) avoids all RFC 4013 SASLprep ambiguity.
const PRINTABLE_ASCII_REGEX = /^[\x21-\x7E]+$/;

/**
 * Validate that a password is a non-empty printable ASCII string of sufficient length.
 * Never includes the password value in thrown error messages.
 */
export function validateAsciiPassword(password) {
  if (typeof password !== 'string') {
    throw new TypeError('Password must be a string.');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new RangeError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`);
  }
  if (!PRINTABLE_ASCII_REGEX.test(password)) {
    throw new RangeError(
      'Password must contain only printable ASCII characters (0x21-0x7E, no whitespace or control characters).',
    );
  }
}

/**
 * Generate a cryptographically random printable-ASCII password (default: 24 bytes = 48 hex chars / 192 bits).
 */
export function generateAsciiPassword(byteLength = 24) {
  if (!Number.isInteger(byteLength) || byteLength < 16 || byteLength > 64) {
    throw new RangeError('byteLength must be an integer between 16 and 64.');
  }
  return crypto.randomBytes(byteLength).toString('hex');
}

/**
 * Compute a PostgreSQL-compatible SCRAM-SHA-256 verifier string.
 *
 * Format: SCRAM-SHA-256$<iterations>:<base64_salt>$<base64_stored_key>:<base64_server_key>
 */
export function buildPgScramVerifier(password, options = {}) {
  validateAsciiPassword(password);

  const iterations = options.iterations ?? SCRAM_DEFAULT_ITERATIONS;
  if (!Number.isInteger(iterations) || iterations < SCRAM_DEFAULT_ITERATIONS) {
    throw new RangeError(`iterations must be an integer >= ${SCRAM_DEFAULT_ITERATIONS}.`);
  }

  const salt = options.salt ?? crypto.randomBytes(SCRAM_SALT_BYTES);
  if (!Buffer.isBuffer(salt) || salt.length !== SCRAM_SALT_BYTES) {
    throw new RangeError(`salt must be a ${SCRAM_SALT_BYTES}-byte Buffer.`);
  }

  const saltedPassword = crypto.pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    salt,
    iterations,
    32,
    'sha256',
  );
  const clientKey = crypto.createHmac('sha256', saltedPassword).update('Client Key').digest();
  const storedKey = crypto.createHash('sha256').update(clientKey).digest();
  const serverKey = crypto.createHmac('sha256', saltedPassword).update('Server Key').digest();

  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * Validate whether a string is a well-formed PostgreSQL SCRAM-SHA-256 verifier.
 */
export function isValidPgScramVerifier(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const match = SCRAM_VERIFIER_REGEX.exec(value);
  if (!match) {
    return false;
  }
  const iterations = Number.parseInt(match[1], 10);
  if (!Number.isInteger(iterations) || iterations < SCRAM_DEFAULT_ITERATIONS) {
    return false;
  }
  const saltBuf = Buffer.from(match[2], 'base64');
  const storedKeyBuf = Buffer.from(match[3], 'base64');
  const serverKeyBuf = Buffer.from(match[4], 'base64');

  return saltBuf.length >= 8 && storedKeyBuf.length === 32 && serverKeyBuf.length === 32;
}

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

async function runCli(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      [
        'PostgreSQL SCRAM-SHA-256 Verifier Generator (Zero-Dependency)',
        '',
        'Usage:',
        '  printf "%s" "$PW" | node scripts/generate-pg-scram.mjs',
        '  PW="$(node scripts/generate-pg-scram.mjs --generate-password)"',
        '',
        'Options:',
        '  --generate-password  Generate a 192-bit printable-ASCII password to non-TTY stdout.',
        '  --help, -h           Show this help text.',
        '',
        'Security: Never pass passwords as CLI arguments; stdin is required for hashing.',
        '',
      ].join('\n'),
    );
    return;
  }

  if (argv.length === 1 && argv[0] === '--generate-password') {
    if (process.stdout.isTTY) {
      throw new Error(
        'Refusing to print a plaintext password to an interactive terminal. Capture stdout into a shell variable instead (e.g. PW="$(node scripts/generate-pg-scram.mjs --generate-password)").',
      );
    }
    process.stdout.write(generateAsciiPassword(24));
    return;
  }

  if (argv.length > 0) {
    throw new Error(
      'Passing passwords or unknown flags as CLI arguments is forbidden. Pipe the password via stdin instead.',
    );
  }

  if (process.stdin.isTTY) {
    throw new Error(
      'Refusing to read plaintext password from an interactive TTY. Pipe the password via stdin (e.g. printf "%s" "$PW" | node scripts/generate-pg-scram.mjs).',
    );
  }

  const password = await readStdinUtf8();
  const verifier = buildPgScramVerifier(password);
  process.stdout.write(`${verifier}\n`);
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runCli(process.argv.slice(2)).catch((error) => {
    const message = error instanceof Error ? error.message : 'Unexpected SCRAM generation error.';
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}

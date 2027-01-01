import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildPgScramVerifier,
  generateAsciiPassword,
  isValidPgScramVerifier,
  SCRAM_VERIFIER_REGEX,
  validateAsciiPassword,
} from './generate-pg-scram.mjs';

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'generate-pg-scram.mjs',
);

// Deterministic test vector (RFC 7677 / PostgreSQL 16 SCRAM-SHA-256)
// Salt = 0x000102030405060708090a0b0c0d0e0f -> base64 "AAECAwQFBgcICQoLDA0ODw=="
test('buildPgScramVerifier matches independent RFC 7677 / PostgreSQL SCRAM-SHA-256 derivation', () => {
  const password = 'WorkSphere-Test-Vector-2026!';
  const salt = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');

  const verifier = buildPgScramVerifier(password, { salt, iterations: 4096 });

  // Independently compute expected components
  const salted = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 4096, 32, 'sha256');
  const clientKey = crypto.createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = crypto.createHash('sha256').update(clientKey).digest();
  const serverKey = crypto.createHmac('sha256', salted).update('Server Key').digest();
  const expected = `SCRAM-SHA-256$4096:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;

  assert.equal(verifier, expected);
  assert.equal(isValidPgScramVerifier(verifier), true);
  assert.match(verifier, SCRAM_VERIFIER_REGEX);

  // Confirm decoded byte lengths match PostgreSQL expectations
  const [, iterPart, rest] = verifier.split('$');
  const [iterStr, saltB64] = iterPart.split(':');
  const [storedB64, serverB64] = rest.split(':');
  assert.equal(iterStr, '4096');
  assert.equal(Buffer.from(saltB64, 'base64').length, 16);
  assert.equal(Buffer.from(storedB64, 'base64').length, 32);
  assert.equal(Buffer.from(serverB64, 'base64').length, 32);
});

test('generateAsciiPassword produces 192-bit printable ASCII passwords accepted by buildPgScramVerifier', () => {
  const pw1 = generateAsciiPassword();
  const pw2 = generateAsciiPassword();

  assert.equal(pw1.length, 48);
  assert.notEqual(pw1, pw2);
  assert.match(pw1, /^[0-9a-f]{48}$/);

  const verifier = buildPgScramVerifier(pw1);
  assert.equal(isValidPgScramVerifier(verifier), true);
  assert.ok(!verifier.includes(pw1));
});

test('rejects short, non-ASCII, whitespace, and malformed passwords without leaking password text', () => {
  const badInputs = [
    '',
    'short-pw',
    'contains whitespace 123456',
    'contains\nnewline12345678',
    'non-ascii-pässwörd-12345',
  ];

  for (const bad of badInputs) {
    assert.throws(
      () => validateAsciiPassword(bad),
      (err) => {
        assert.ok(err instanceof Error);
        if (bad.length > 0) {
          assert.ok(!err.message.includes(bad), 'Error message must not leak password input');
        }
        return true;
      },
    );
  }
});

test('isValidPgScramVerifier rejects plaintext passwords and malformed SCRAM strings', () => {
  const invalidVerifiers = [
    '',
    'plaintext-password-value',
    'md5d41d8cd98f00b204e9800998ecf8427e',
    'SCRAM-SHA-256$100:AAECAwQFBgcICQoLDA0ODw==$invalid:invalid',
    'SCRAM-SHA-256$0:AAECAwQFBgcICQoLDA0ODw==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
    'SCRAM-SHA-256$4096:short$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
  ];

  for (const candidate of invalidVerifiers) {
    assert.equal(isValidPgScramVerifier(candidate), false);
  }
});

test('CLI accepts stdin password, never echoes plaintext, and rejects CLI arguments', () => {
  const secret = 'SuperSecret-ASCII-Password-987654321';

  // Valid stdin pipe
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH], {
    input: `${secret}\n`,
    encoding: 'utf8',
  }).trim();

  assert.equal(isValidPgScramVerifier(stdout), true);
  assert.ok(!stdout.includes(secret));

  // Passing password as CLI argument must fail closed without echoing the argument
  let failed = false;
  try {
    execFileSync(process.execPath, [SCRIPT_PATH, secret], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (err) {
    failed = true;
    const stderr = String(err.stderr ?? '');
    assert.ok(stderr.includes('CLI arguments is forbidden'));
    assert.ok(!stderr.includes(secret), 'stderr must never echo supplied CLI secret');
  }
  assert.equal(failed, true);

  // --generate-password works when captured (non-TTY pipe)
  const generated = execFileSync(process.execPath, [SCRIPT_PATH, '--generate-password'], {
    encoding: 'utf8',
  });
  assert.match(generated, /^[0-9a-f]{48}$/);
});

#!/usr/bin/env node
/**
 * Idempotent local `.env` generator & validator for WorkSphere.
 * - Preserves all existing `.env` keys and values (never regenerates existing DB credentials).
 * - Never duplicates keys on repeated runs.
 * - Uses atomic write-to-temp + fsync + rename so `.env` is never partially written.
 * - Restricts file mode to `0o600` on POSIX systems.
 * - Never prints secret values to stdout or stderr.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT_DIR = process.cwd();
const ENV_PATH = path.join(ROOT_DIR, '.env');
const EXAMPLE_PATH = path.join(ROOT_DIR, '.env.example');

const REQUIRED_KEYS = [
  'POSTGRES_DB',
  'POSTGRES_BOOTSTRAP_USER',
  'POSTGRES_BOOTSTRAP_PASSWORD',
  'POSTGRES_ADMIN_USER',
  'POSTGRES_ADMIN_PASSWORD',
  'POSTGRES_APP_USER',
  'POSTGRES_APP_PASSWORD',
  'POSTGRES_AUTHENTICATOR_USER',
  'POSTGRES_AUTHENTICATOR_PASSWORD',
  'POSTGRES_PLATFORM_AUDITOR_USER',
  'POSTGRES_PLATFORM_AUDITOR_PASSWORD',
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'DATABASE_AUTH_URL',
  'DATABASE_PLATFORM_AUDIT_URL',
  'SEED_DEFAULT_PASSWORD',
];

function randSecret(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function parseEnv(content) {
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    map.set(line.slice(0, eqIdx), line.slice(eqIdx + 1));
  }
  return map;
}

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // Windows NTFS manages per-user ACLs rather than POSIX mode bits.
  }
}

function ensureLocalEnv() {
  if (!fs.existsSync(ENV_PATH)) {
    const template = fs.readFileSync(EXAMPLE_PATH, 'utf8');
    const bootPw = randSecret(24);
    const adminPw = randSecret(24);
    const appPw = randSecret(24);
    const authPw = randSecret(24);
    const auditorPw = randSecret(24);
    const minioUser = `ws_minio_${randSecret(8)}`;
    const minioPw = randSecret(24);
    const seedPw = `DevSeed!${randSecret(12)}`;

    const generated = template
      .replaceAll('replace_with_random_bootstrap_password', bootPw)
      .replaceAll('replace_with_random_admin_password', adminPw)
      .replaceAll('replace_with_random_app_password', appPw)
      .replaceAll('replace_with_random_authenticator_password', authPw)
      .replaceAll('replace_with_random_platform_auditor_password', auditorPw)
      .replaceAll('replace_with_32_plus_char_random_secret_for_local_dev', randSecret(32))
      .replaceAll('replace_with_32_plus_char_random_cookie_secret', randSecret(32))
      .replaceAll('replace_with_shared_internal_service_token', randSecret(32))
      .replaceAll('replace_with_local_minio_access_key', minioUser)
      .replaceAll('replace_with_local_minio_secret_key', minioPw)
      .replaceAll('replace_with_hmac_webhook_signing_secret', randSecret(32))
      .replaceAll('replace_with_local_dev_seed_password', seedPw)
      .replace(/\r\n/g, '\n');

    writeFileAtomic(ENV_PATH, generated);
  } else {
    const existingRaw = fs.readFileSync(ENV_PATH, 'utf8').replace(/\r\n/g, '\n');
    const existing = parseEnv(existingRaw);
    const additions = [];

    // Fail safely if an existing role username is defined without its saved password (never regenerate silently)
    const existingPairs = [
      ['POSTGRES_BOOTSTRAP_USER', 'POSTGRES_BOOTSTRAP_PASSWORD'],
      ['POSTGRES_ADMIN_USER', 'POSTGRES_ADMIN_PASSWORD'],
      ['POSTGRES_APP_USER', 'POSTGRES_APP_PASSWORD'],
      ['POSTGRES_AUTHENTICATOR_USER', 'POSTGRES_AUTHENTICATOR_PASSWORD'],
      ['POSTGRES_PLATFORM_AUDITOR_USER', 'POSTGRES_PLATFORM_AUDITOR_PASSWORD'],
    ];
    for (const [userKey, passKey] of existingPairs) {
      if (existing.has(userKey) && !existing.get(passKey)) {
        console.error(
          `Refusing to regenerate password: ${userKey} exists in .env without ${passKey}.`,
        );
        process.exit(1);
      }
    }

    const authUser = existing.get('POSTGRES_AUTHENTICATOR_USER') || 'worksphere_authenticator';
    const authPw = existing.get('POSTGRES_AUTHENTICATOR_PASSWORD') || randSecret(24);
    const auditorUser =
      existing.get('POSTGRES_PLATFORM_AUDITOR_USER') || 'worksphere_platform_auditor';
    const auditorPw = existing.get('POSTGRES_PLATFORM_AUDITOR_PASSWORD') || randSecret(24);
    const dbName = existing.get('POSTGRES_DB') || 'worksphere';

    const candidates = [
      ['POSTGRES_AUTHENTICATOR_USER', authUser],
      ['POSTGRES_AUTHENTICATOR_PASSWORD', authPw],
      ['POSTGRES_PLATFORM_AUDITOR_USER', auditorUser],
      ['POSTGRES_PLATFORM_AUDITOR_PASSWORD', auditorPw],
      [
        'DATABASE_AUTH_URL',
        `postgresql://${authUser}:${authPw}@127.0.0.1:5432/${dbName}?schema=public`,
      ],
      [
        'DATABASE_PLATFORM_AUDIT_URL',
        `postgresql://${auditorUser}:${auditorPw}@127.0.0.1:5432/${dbName}?schema=public`,
      ],
      ['SEED_DEFAULT_PASSWORD', `DevSeed!${randSecret(12)}`],
    ];

    for (const [key, value] of candidates) {
      if (!existing.has(key)) {
        additions.push(`${key}=${value}`);
      }
    }

    if (additions.length > 0) {
      const suffix = `${existingRaw.endsWith('\n') ? '' : '\n'}${additions.join('\n')}\n`;
      writeFileAtomic(ENV_PATH, existingRaw + suffix);
    }
  }

  // Final validation (never logs secret values)
  const finalMap = parseEnv(fs.readFileSync(ENV_PATH, 'utf8'));
  const missing = [];
  const placeholderKeys = [];
  for (const key of REQUIRED_KEYS) {
    const val = finalMap.get(key);
    if (!val) {
      missing.push(key);
    } else if (val.includes('replace_with_')) {
      placeholderKeys.push(key);
    }
  }

  if (missing.length > 0 || placeholderKeys.length > 0) {
    console.error('Local .env validation failed:', { missing, placeholderKeys });
    process.exit(1);
  }

  const expectedDbName = finalMap.get('POSTGRES_DB');
  const urlBindings = [
    ['DATABASE_URL', 'POSTGRES_APP_USER', 'POSTGRES_APP_PASSWORD'],
    ['DATABASE_MIGRATION_URL', 'POSTGRES_ADMIN_USER', 'POSTGRES_ADMIN_PASSWORD'],
    ['DATABASE_AUTH_URL', 'POSTGRES_AUTHENTICATOR_USER', 'POSTGRES_AUTHENTICATOR_PASSWORD'],
    [
      'DATABASE_PLATFORM_AUDIT_URL',
      'POSTGRES_PLATFORM_AUDITOR_USER',
      'POSTGRES_PLATFORM_AUDITOR_PASSWORD',
    ],
  ];

  for (const [urlKey, userKey, passKey] of urlBindings) {
    const parsed = new URL(finalMap.get(urlKey));
    const expectedUser = finalMap.get(userKey);
    const expectedPass = finalMap.get(passKey);
    const actualDb = parsed.pathname.replace(/^\//, '');
    if (
      parsed.hostname !== '127.0.0.1' ||
      parsed.port !== '5432' ||
      actualDb !== expectedDbName ||
      decodeURIComponent(parsed.username) !== expectedUser ||
      decodeURIComponent(parsed.password) !== expectedPass
    ) {
      console.error(
        `Credential/URL consistency check failed for ${urlKey} against ${userKey}/${passKey}/POSTGRES_DB`,
      );
      process.exit(1);
    }
  }

  console.warn(
    'Local .env validated successfully (all 16 required keys & 4 DATABASE_* URL bindings consistent, zero secrets printed).',
  );
}

ensureLocalEnv();

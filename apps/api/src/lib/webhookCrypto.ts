import crypto from 'node:crypto';

export interface WebhookEncryptionKeyring {
  readonly activeVersion: number;
  readonly keys: ReadonlyMap<number, Buffer>;
}

const ENVELOPE_PREFIX = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DERIVED_KEY_BYTES = 32;
const MIN_RAW_KEY_LENGTH = 32;

function deriveVersionedAesKey(rawSecret: string, version: number): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(rawSecret, 'utf8'),
      Buffer.from(`worksphere-webhook-enc-v${version}`, 'utf8'),
      Buffer.from('worksphere-webhook-secret', 'utf8'),
      DERIVED_KEY_BYTES,
    ),
  );
}

/**
 * Parses and validates the versioned local AES-256-GCM keyring:
 *   WEBHOOK_ENCRYPTION_KEYS="1:<32+char-secret>,2:<32+char-secret>"
 *   WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION=1
 *
 * Fails closed on malformed entries, duplicate versions, short keys, or an
 * active version not present in the keyring.
 */
export function parseWebhookEncryptionKeyring(
  rawKeys: string,
  activeVersion: number,
  options?: { allowPlaceholders?: boolean },
): WebhookEncryptionKeyring {
  if (!Number.isInteger(activeVersion) || activeVersion < 1) {
    throw new Error('WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION must be a positive integer');
  }

  const entries = rawKeys
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    throw new Error('WEBHOOK_ENCRYPTION_KEYS must contain at least one versioned key');
  }

  const keys = new Map<number, Buffer>();
  for (const entry of entries) {
    const sepIdx = entry.indexOf(':');
    if (sepIdx <= 0) {
      throw new Error('Each WEBHOOK_ENCRYPTION_KEYS entry must follow "<version>:<secret>" format');
    }
    const rawVersion = entry.slice(0, sepIdx).trim();
    const rawSecret = entry.slice(sepIdx + 1).trim();

    if (!/^\d+$/.test(rawVersion)) {
      throw new Error(`Invalid webhook encryption key version "${rawVersion}"`);
    }
    const version = Number.parseInt(rawVersion, 10);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new Error(`Webhook encryption key version must be >= 1, got "${rawVersion}"`);
    }
    if (keys.has(version)) {
      throw new Error(`Duplicate webhook encryption key version ${version}`);
    }
    if (rawSecret.length < MIN_RAW_KEY_LENGTH) {
      throw new Error(
        `Webhook encryption key v${version} must be at least ${MIN_RAW_KEY_LENGTH} characters long`,
      );
    }
    if (
      !options?.allowPlaceholders &&
      (/replace_with/i.test(rawSecret) || /^(.)\1+$/.test(rawSecret))
    ) {
      throw new Error(
        `Webhook encryption key v${version} must not use a placeholder or repeated-character value`,
      );
    }

    keys.set(version, deriveVersionedAesKey(rawSecret, version));
  }

  if (!keys.has(activeVersion)) {
    throw new Error(
      `WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION (${activeVersion}) is not present in WEBHOOK_ENCRYPTION_KEYS`,
    );
  }

  return { activeVersion, keys };
}

export function generateWebhookSigningSecret(): { secret: string; prefix: string } {
  const secret = `whsec_${crypto.randomBytes(32).toString('base64url')}`;
  return { secret, prefix: secret.slice(0, 14) };
}

/**
 * Encrypts a webhook signing secret using the keyring's active key version.
 * Envelope format: v1:<keyVersion>:<12B-iv-hex>:<16B-tag-hex>:<ciphertext-hex>
 * AAD is bound to `${organizationId}:${endpointId}` to prevent cross-tenant/cross-row transplant.
 */
export function encryptWebhookSecret(
  plaintextSecret: string,
  organizationId: string,
  endpointId: string,
  keyring: WebhookEncryptionKeyring,
): { ciphertext: string; keyVersion: number } {
  const version = keyring.activeVersion;
  const key = keyring.keys.get(version);
  if (!key) {
    throw new Error(`Active webhook encryption key version ${version} is unavailable`);
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(`${organizationId}:${endpointId}`, 'utf8'));

  const encrypted = Buffer.concat([cipher.update(plaintextSecret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const ciphertext = [
    ENVELOPE_PREFIX,
    String(version),
    iv.toString('hex'),
    authTag.toString('hex'),
    encrypted.toString('hex'),
  ].join(':');

  return { ciphertext, keyVersion: version };
}

/**
 * Decrypts a stored webhook signing secret using the exact key version recorded
 * on the endpoint row. Fails closed if the envelope version mismatches the row's
 * `secret_key_version`, if the key version is absent from the keyring, or if
 * GCM authentication / AAD verification fails.
 */
export function decryptWebhookSecret(
  ciphertext: string,
  expectedKeyVersion: number,
  organizationId: string,
  endpointId: string,
  keyring: WebhookEncryptionKeyring,
): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 5 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Error('Malformed webhook secret ciphertext envelope');
  }

  const envelopeVersion = Number.parseInt(parts[1]!, 10);
  if (!Number.isSafeInteger(envelopeVersion) || envelopeVersion !== expectedKeyVersion) {
    throw new Error(
      `Webhook secret key version mismatch: row=${expectedKeyVersion}, envelope=${parts[1]}`,
    );
  }

  const key = keyring.keys.get(expectedKeyVersion);
  if (!key) {
    throw new Error(
      `Webhook decryption key version ${expectedKeyVersion} is missing or retired from keyring`,
    );
  }

  const iv = Buffer.from(parts[2]!, 'hex');
  const authTag = Buffer.from(parts[3]!, 'hex');
  const payload = Buffer.from(parts[4]!, 'hex');
  if (iv.length !== IV_BYTES || authTag.length !== TAG_BYTES) {
    throw new Error('Malformed webhook secret IV or authentication tag length');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(`${organizationId}:${endpointId}`, 'utf8'));
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(payload), decipher.final()]);
  return decrypted.toString('utf8');
}

export function signWebhookPayload(
  signingSecret: string,
  rawBody: string,
  timestampSeconds: number,
): string {
  const mac = crypto
    .createHmac('sha256', signingSecret)
    .update(`${timestampSeconds}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifyWebhookSignature(
  signingSecret: string,
  rawBody: string,
  signatureHeader: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): boolean {
  const parts = Object.fromEntries(
    signatureHeader
      .split(',')
      .map((kv) => kv.trim().split('='))
      .filter((pair): pair is [string, string] => pair.length === 2),
  );

  const tsRaw = parts.t;
  const sigHex = parts.v1;
  if (!tsRaw || !sigHex || !/^\d+$/.test(tsRaw) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return false;
  }

  const ts = Number.parseInt(tsRaw, 10);
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha256', signingSecret)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(sigHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

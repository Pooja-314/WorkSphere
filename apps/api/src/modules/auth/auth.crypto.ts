import crypto from 'node:crypto';
import argon2 from 'argon2';
import jwt, { type SignOptions } from 'jsonwebtoken';

// Precomputed valid Argon2id hash used for constant-time verification when an email is not found
let dummyArgon2HashPromise: Promise<string> | null = null;

function getDummyArgon2Hash(): Promise<string> {
  if (!dummyArgon2HashPromise) {
    dummyArgon2HashPromise = argon2.hash('worksphere-constant-time-dummy-password', {
      type: argon2.argon2id,
    });
  }
  return dummyArgon2HashPromise;
}

export async function hashPassword(plainPassword: string): Promise<string> {
  return argon2.hash(plainPassword, {
    type: argon2.argon2id,
  });
}

export async function verifyPassword(hash: string, plainPassword: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plainPassword);
  } catch {
    return false;
  }
}

export async function verifyDummyPassword(plainPassword: string): Promise<void> {
  const dummyHash = await getDummyArgon2Hash();
  await verifyPassword(dummyHash, plainPassword);
}

/**
 * Generates a 32-byte (256-bit) cryptographically random opaque refresh token.
 */
export function generateRefreshToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Computes the SHA-256 hex digest stored in `public.refresh_tokens.token_hash`.
 */
export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export interface SignAccessTokenInput {
  userId: string;
  isPlatformAdmin: boolean;
}

/**
 * Signs a short-lived HS256 JWT access token.
 * Claims are strictly limited to `sub`, `isPlatformAdmin`, `jti`, `iat`, and `exp`.
 * Organization IDs and membership roles are NEVER embedded in access JWTs.
 */
export function signAccessToken(
  input: SignAccessTokenInput,
  secret: string,
  expiresIn: string,
): { token: string; jti: string } {
  const jti = crypto.randomUUID();
  const payload = {
    sub: input.userId,
    isPlatformAdmin: input.isPlatformAdmin,
    jti,
  };
  const token = jwt.sign(payload, secret, {
    algorithm: 'HS256',
    expiresIn: expiresIn as SignOptions['expiresIn'],
  });
  return { token, jti };
}

import fs from 'node:fs';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect } from '@playwright/test';

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1'
).replace(/\/+$/, '');

export const SEED_IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    alphaAuditor: '10000000-0000-4000-8000-000000000014',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
    betaMigration: '40000000-0000-4000-8000-000000000003',
  },
} as const;

export const SEED_EMAILS = {
  alphaOwner: 'owner.alpha@worksphere.local',
  alphaPm: 'pm.alpha@worksphere.local',
  alphaMember: 'member.alpha@worksphere.local',
  alphaAuditor: 'auditor.alpha@worksphere.local',
  betaOwner: 'owner.beta@worksphere.local',
} as const;

let cachedSeedPassword: string | null = null;

/**
 * Loads SEED_DEFAULT_PASSWORD from process.env or the repository root .env file
 * without ever hardcoding or printing the secret.
 */
export function getSeedPassword(): string {
  if (cachedSeedPassword) {
    return cachedSeedPassword;
  }
  if (process.env.SEED_DEFAULT_PASSWORD) {
    cachedSeedPassword = process.env.SEED_DEFAULT_PASSWORD;
    return cachedSeedPassword;
  }
  const envPath = path.resolve(process.cwd(), '../../.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('SEED_DEFAULT_PASSWORD=')) {
        const value = trimmed
          .slice('SEED_DEFAULT_PASSWORD='.length)
          .trim()
          .replace(/^["']|["']$/g, '');
        if (value) {
          cachedSeedPassword = value;
          return cachedSeedPassword;
        }
      }
    }
  }
  throw new Error('SEED_DEFAULT_PASSWORD is required to run live Playwright E2E tests');
}

export function uniqueTag(prefix: string): string {
  return `[E2E-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}]`;
}

export async function loginViaUi(
  page: Page,
  email: string,
  password = getSeedPassword(),
): Promise<void> {
  await page.goto('/login');
  await page.getByLabel(/work email/i).fill(email);
  await page.getByLabel(/password/i).fill(password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
}

export async function apiLogin(
  request: APIRequestContext,
  email: string,
  password = getSeedPassword(),
): Promise<{ accessToken: string; user: { id: string; email: string; fullName: string } }> {
  const res = await request.post(`${API_BASE_URL}/auth/login`, {
    data: { email, password },
  });
  expect(res.status(), `API login failed for ${email}`).toBe(200);
  const body = (await res.json()) as {
    accessToken: string;
    user: { id: string; email: string; fullName: string };
  };
  return body;
}

export function authHeaders(accessToken: string): Record<string, string> {
  return { Authorization: `Bearer ${accessToken}` };
}

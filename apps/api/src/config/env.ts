import { z } from 'zod';
import { parseWebhookEncryptionKeyring } from '../lib/webhookCrypto.js';

const DEV_ANALYTICS_SERVICE_TOKEN = 'dev-local-analytics-service-token-change-in-prod';

const FORBIDDEN_RUNTIME_DB_USERS = new Set([
  'worksphere_bootstrap',
  'worksphere_admin',
  'worksphere_auth_definer',
  'postgres',
  'neondb_owner',
  'neon_superuser',
]);

const SUPAVISOR_PROJECT_REF_REGEX = /^[a-z0-9]{15,32}$/;
const VALID_MANAGED_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);

function isSupavisorPoolerHost(hostname: string): boolean {
  return hostname.toLowerCase().endsWith('.pooler.supabase.com');
}

function isNeonHost(hostname: string): boolean {
  return hostname.toLowerCase().endsWith('.neon.tech');
}

function extractSupavisorProjectRef(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const username = decodeURIComponent(parsed.username);
    const parts = username.split('.');
    const candidateRef = parts[1];
    if (
      parts.length === 2 &&
      candidateRef !== undefined &&
      SUPAVISOR_PROJECT_REF_REGEX.test(candidateRef)
    ) {
      return candidateRef;
    }
  } catch {
    // URL errors are reported by validatePostgresRoleUrl
  }
  return null;
}

function validatePostgresRoleUrl(
  rawUrl: string,
  expectedUser: string,
  envVarName: string,
  ctx: z.RefinementCtx,
): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must be a valid PostgreSQL connection URL`,
    });
    return;
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must use postgresql:// or postgres:// protocol`,
    });
    return;
  }

  const username = decodeURIComponent(parsed.username);
  if (!username) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must authenticate as "${expectedUser}", got "<empty>"`,
    });
    return;
  }

  const dotParts = username.split('.');
  if (dotParts.length > 2) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} has a malformed database username "${username}"`,
    });
    return;
  }

  const baseRole = dotParts[0] ?? '';
  const projectRef = dotParts[1];
  if (FORBIDDEN_RUNTIME_DB_USERS.has(baseRole)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} MUST NOT use privileged or migration role "${username}" at runtime`,
    });
    return;
  }

  if (dotParts.length === 1) {
    if (baseRole !== expectedUser) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${envVarName} must authenticate as "${expectedUser}", got "${username}"`,
      });
    }
  } else {
    if (baseRole !== expectedUser) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${envVarName} must authenticate as "${expectedUser}" (or "${expectedUser}.<project-ref>" on Supavisor), got "${username}"`,
      });
    } else if (!projectRef || !SUPAVISOR_PROJECT_REF_REGEX.test(projectRef)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${envVarName} has an invalid Supavisor project reference in username "${username}"`,
      });
    } else if (!isSupavisorPoolerHost(parsed.hostname)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${envVarName} may only use Supavisor "<role>.<project-ref>" usernames with a *.pooler.supabase.com host`,
      });
    }
  }

  if (!parsed.password) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must include a non-empty password`,
    });
  }

  if (!parsed.pathname || parsed.pathname === '/') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must specify a target database name`,
    });
  }

  if (isNeonHost(parsed.hostname)) {
    const sslmode = (parsed.searchParams.get('sslmode') ?? '').toLowerCase();
    if (!VALID_MANAGED_SSL_MODES.has(sslmode)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${envVarName} targeting Neon must enforce TLS via sslmode=require, verify-ca, or verify-full`,
      });
    }
  }
}

function validateStrongSecret(secret: string, envVarName: string, ctx: z.RefinementCtx): void {
  if (secret.length < 32) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must be at least 32 characters long`,
    });
    return;
  }
  if (/replace_with/i.test(secret) || /^(.)\1+$/.test(secret)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must not use a placeholder or repeated-character value`,
    });
  }
}

const booleanStringSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((val) => val === 'true');

const corsOriginsSchema = z
  .string()
  .min(1, 'CORS_ORIGINS must specify at least one allowed origin')
  .transform((raw) =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  .superRefine((origins, ctx) => {
    if (origins.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CORS_ORIGINS must contain at least one origin',
      });
      return;
    }
    for (const origin of origins) {
      if (origin === '*') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'CORS_ORIGINS must not contain wildcard "*" when credentials are enabled',
        });
        continue;
      }
      try {
        const parsed = new URL(origin);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `CORS origin "${origin}" must use http:// or https://`,
          });
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `CORS origin "${origin}" is not a valid URL`,
        });
      }
    }
  });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    CORS_ORIGINS: corsOriginsSchema,

    DATABASE_URL: z
      .string()
      .min(1)
      .superRefine((val, ctx) =>
        validatePostgresRoleUrl(val, 'worksphere_app', 'DATABASE_URL', ctx),
      ),
    DATABASE_AUTH_URL: z
      .string()
      .min(1)
      .superRefine((val, ctx) =>
        validatePostgresRoleUrl(val, 'worksphere_authenticator', 'DATABASE_AUTH_URL', ctx),
      ),
    DATABASE_PLATFORM_AUDIT_URL: z
      .string()
      .min(1)
      .superRefine((val, ctx) =>
        validatePostgresRoleUrl(
          val,
          'worksphere_platform_auditor',
          'DATABASE_PLATFORM_AUDIT_URL',
          ctx,
        ),
      ),
    SUPABASE_PROJECT_REF: z
      .preprocess(
        (val) => (val === '' || val === undefined ? undefined : val),
        z
          .string()
          .regex(
            SUPAVISOR_PROJECT_REF_REGEX,
            'SUPABASE_PROJECT_REF must be 15-32 lowercase alphanumeric characters',
          )
          .optional(),
      )
      .optional(),

    JWT_ACCESS_SECRET: z
      .string()
      .min(1)
      .superRefine((val, ctx) => validateStrongSecret(val, 'JWT_ACCESS_SECRET', ctx)),
    JWT_ACCESS_TTL: z.string().min(2).default('15m'),
    JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),

    COOKIE_SECRET: z
      .string()
      .min(1)
      .superRefine((val, ctx) => validateStrongSecret(val, 'COOKIE_SECRET', ctx)),
    COOKIE_DOMAIN: z.string().min(1).default('localhost'),
    COOKIE_SECURE: booleanStringSchema,

    EMAIL_PROVIDER: z.enum(['smtp', 'resend', 'memory']).default('smtp'),
    SMTP_HOST: z.string().min(1).default('127.0.0.1'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
    RESEND_API_KEY: z.string().default(''),
    SMTP_USER: z.string().default(''),
    SMTP_PASS: z.string().default(''),
    EMAIL_FROM: z.string().email().default('noreply@worksphere.local'),

    STORAGE_ENDPOINT: z.string().url().default('http://127.0.0.1:9000'),
    STORAGE_REGION: z.string().min(1).default('us-east-1'),
    STORAGE_BUCKET: z.string().min(1).default('worksphere-attachments'),
    STORAGE_ACCESS_KEY: z.string().default(''),
    STORAGE_SECRET_KEY: z.string().default(''),
    STORAGE_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((val) => val === 'true'),
    ATTACHMENT_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(50 * 1024 * 1024)
      .default(10 * 1024 * 1024),

    /** Proxies in front of the API. Too few and everyone shares one rate limit; too many and clients can fake their address. */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).default(300),
    AUTH_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).default(20),

    WEBHOOK_ENCRYPTION_KEYS: z.string().optional(),
    WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION: z.coerce.number().int().min(1).default(1),

    ANALYTICS_SERVICE_URL: z.string().url().default('http://127.0.0.1:8000'),
    ANALYTICS_SERVICE_TOKEN: z.string().min(1).default(DEV_ANALYTICS_SERVICE_TOKEN),

    REDIS_URL: z
      .string()
      .min(1)
      .default('redis://127.0.0.1:6379')
      .superRefine((rawUrl, ctx) => {
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'REDIS_URL must be a valid Redis URL',
          });
          return;
        }
        if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'REDIS_URL must use redis:// or rediss:// protocol',
          });
        }
      }),
  })
  .superRefine((data, ctx) => {
    const dbRefs = [
      { key: 'DATABASE_URL' as const, ref: extractSupavisorProjectRef(data.DATABASE_URL) },
      {
        key: 'DATABASE_AUTH_URL' as const,
        ref: extractSupavisorProjectRef(data.DATABASE_AUTH_URL),
      },
      {
        key: 'DATABASE_PLATFORM_AUDIT_URL' as const,
        ref: extractSupavisorProjectRef(data.DATABASE_PLATFORM_AUDIT_URL),
      },
    ];
    const expectedRef =
      data.SUPABASE_PROJECT_REF ?? dbRefs.find((entry) => entry.ref !== null)?.ref ?? null;
    if (expectedRef) {
      for (const entry of dbRefs) {
        if (entry.ref !== null && entry.ref !== expectedRef) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [entry.key],
            message: `${entry.key} Supavisor project reference "${entry.ref}" does not match expected project reference "${expectedRef}"`,
          });
        }
      }
    }
    if (data.NODE_ENV === 'production' && !data.COOKIE_SECURE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SECURE'],
        message: 'COOKIE_SECURE must be true when NODE_ENV=production',
      });
    }
    if (data.EMAIL_PROVIDER === 'resend' && data.RESEND_API_KEY === '') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['RESEND_API_KEY'],
        message: 'RESEND_API_KEY is required when EMAIL_PROVIDER=resend',
      });
    }
    if (data.NODE_ENV === 'production' && !data.WEBHOOK_ENCRYPTION_KEYS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['WEBHOOK_ENCRYPTION_KEYS'],
        message: 'WEBHOOK_ENCRYPTION_KEYS is required when NODE_ENV=production',
      });
    }
    if (
      data.NODE_ENV === 'production' &&
      data.ANALYTICS_SERVICE_TOKEN === DEV_ANALYTICS_SERVICE_TOKEN
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ANALYTICS_SERVICE_TOKEN'],
        message:
          'ANALYTICS_SERVICE_TOKEN must not use the development fallback when NODE_ENV=production',
      });
    }
    if (data.WEBHOOK_ENCRYPTION_KEYS) {
      try {
        parseWebhookEncryptionKeyring(
          data.WEBHOOK_ENCRYPTION_KEYS,
          data.WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION,
          { allowPlaceholders: data.NODE_ENV !== 'production' },
        );
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['WEBHOOK_ENCRYPTION_KEYS'],
          message: err instanceof Error ? err.message : 'Invalid WEBHOOK_ENCRYPTION_KEYS',
        });
      }
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(rawEnv: Record<string, string | undefined>): AppEnv {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid API environment configuration: ${formatted}`);
  }
  return result.data;
}

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

export function resetEnvCacheForTesting(): void {
  cachedEnv = null;
}

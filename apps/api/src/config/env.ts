import { z } from 'zod';
import { parseWebhookEncryptionKeyring } from '../lib/webhookCrypto.js';

const DEV_ANALYTICS_SERVICE_TOKEN = 'dev-local-analytics-service-token-change-in-prod';

const FORBIDDEN_RUNTIME_DB_USERS = new Set([
  'worksphere_bootstrap',
  'worksphere_admin',
  'worksphere_auth_definer',
  'postgres',
]);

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
  if (FORBIDDEN_RUNTIME_DB_USERS.has(username)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} MUST NOT use privileged or migration role "${username}" at runtime`,
    });
    return;
  }

  if (username !== expectedUser) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${envVarName} must authenticate as "${expectedUser}", got "${username || '<empty>'}"`,
    });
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

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).default(100),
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
    if (data.NODE_ENV === 'production' && !data.COOKIE_SECURE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SECURE'],
        message: 'COOKIE_SECURE must be true when NODE_ENV=production',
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

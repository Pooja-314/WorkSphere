import { z } from 'zod';
import { parseWebhookEncryptionKeyring } from '../webhooks/webhookCrypto.js';

const FORBIDDEN_WORKER_DB_USERS = new Set([
  'worksphere_bootstrap',
  'worksphere_admin',
  'worksphere_auth_definer',
  'worksphere_authenticator',
  'worksphere_platform_auditor',
  'postgres',
]);

function validateWorkerDatabaseUrl(rawUrl: string, ctx: z.RefinementCtx): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'DATABASE_URL must be a valid PostgreSQL connection URL',
    });
    return;
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'DATABASE_URL must use postgresql:// or postgres:// protocol',
    });
    return;
  }

  const username = decodeURIComponent(parsed.username);
  if (FORBIDDEN_WORKER_DB_USERS.has(username)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Worker DATABASE_URL MUST NOT use role "${username}"`,
    });
    return;
  }

  if (username !== 'worksphere_app') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Worker DATABASE_URL must authenticate as "worksphere_app", got "${username || '<empty>'}"`,
    });
  }

  if (!parsed.password) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'DATABASE_URL must include a non-empty password',
    });
  }

  if (!parsed.pathname || parsed.pathname === '/') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'DATABASE_URL must specify a target database name',
    });
  }
}

function validateRedisUrl(rawUrl: string, ctx: z.RefinementCtx): void {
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
}

const workerEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z.string().min(1).superRefine(validateWorkerDatabaseUrl),
    REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379').superRefine(validateRedisUrl),

    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1000),
    OUTBOX_BACKOFF_BASE_MS: z.coerce.number().int().min(50).max(60_000).default(2000),
    OUTBOX_BACKOFF_MAX_MS: z.coerce.number().int().min(100).max(300_000).default(30_000),
    OUTBOX_ORG_DISCOVERY_LIMIT: z.coerce.number().int().min(1).max(100).default(50),
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(25),
    OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    BULLMQ_QUEUE_PREFIX: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/, 'BULLMQ_QUEUE_PREFIX must be alphanumeric/hyphen/underscore')
      .default('worksphere'),

    EMAIL_PROVIDER: z.enum(['smtp', 'resend', 'memory']).default('smtp'),
    SMTP_HOST: z.string().min(1).default('127.0.0.1'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
    EMAIL_FROM: z.string().email().default('noreply@worksphere.local'),

    WEBHOOK_ENCRYPTION_KEYS: z.string().optional(),
    WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION: z.coerce.number().int().min(1).default(1),
    WEBHOOK_DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5000),
    WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
    WEBHOOK_BACKOFF_BASE_MS: z.coerce.number().int().min(100).max(60_000).default(2000),

    OVERDUE_SCAN_INTERVAL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    OVERDUE_SCAN_ORG_LIMIT: z.coerce.number().int().min(1).max(100).default(50),
    WORKER_HEALTH_PORT: z
      .preprocess(
        (val) => (val === '' || val === undefined ? undefined : val),
        z.coerce.number().int().min(1).max(65535).optional(),
      )
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production' && !data.WEBHOOK_ENCRYPTION_KEYS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['WEBHOOK_ENCRYPTION_KEYS'],
        message: 'WEBHOOK_ENCRYPTION_KEYS is required when NODE_ENV=production',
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

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function parseWorkerEnv(rawEnv: Record<string, string | undefined>): WorkerEnv {
  const result = workerEnvSchema.safeParse(rawEnv);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid worker environment configuration: ${formatted}`);
  }
  return result.data;
}

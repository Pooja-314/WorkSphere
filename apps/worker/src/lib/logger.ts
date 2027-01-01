import pino, { type Logger } from 'pino';

export function createWorkerLogger(level: string, nodeEnv: string): Logger {
  return pino({
    name: 'worksphere-worker',
    level,
    base: { env: nodeEnv },
    redact: {
      paths: [
        'password',
        '*.password',
        'token',
        '*.token',
        'secret',
        '*.secret',
        'DATABASE_URL',
        'REDIS_URL',
        'connectionString',
      ],
      censor: '[REDACTED]',
    },
  });
}

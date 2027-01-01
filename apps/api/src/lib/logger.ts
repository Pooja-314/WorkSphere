import pino, { type Logger } from 'pino';

export function createLogger(level: string, nodeEnv: string): Logger {
  return pino({
    level: nodeEnv === 'test' ? 'silent' : level,
    base: { service: 'worksphere-api' },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        '*.password',
        '*.passwordHash',
        '*.token',
        '*.tokenHash',
        '*.refreshToken',
        '*.secret',
      ],
      censor: '[REDACTED]',
    },
  });
}

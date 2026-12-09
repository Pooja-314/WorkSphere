import net from 'node:net';
import type { WorkerEnv } from '../config/env.js';

export interface WorkerEmailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface WorkerMailer {
  send(message: WorkerEmailMessage): Promise<void>;
}

export class MemoryWorkerMailer implements WorkerMailer {
  public readonly sent: WorkerEmailMessage[] = [];

  public async send(message: WorkerEmailMessage): Promise<void> {
    this.sent.push(message);
  }

  public clear(): void {
    this.sent.length = 0;
  }
}

/**
 * Minimal zero-dependency RFC-5321 SMTP client for local Mailpit (`127.0.0.1:1025`).
 * Handles multiline SMTP replies, strict timeouts, and deterministic socket cleanup.
 */
export class LocalSmtpWorkerMailer implements WorkerMailer {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly from: string,
    private readonly timeoutMs = 5_000,
  ) {}

  public async send(message: WorkerEmailMessage): Promise<void> {
    const safeTo = message.to.replace(/[\r\n]/g, '');
    const safeSubject = message.subject.replace(/[\r\n]/g, '');
    const safeFrom = this.from.replace(/[\r\n]/g, '');
    const body = message.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');

    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      socket.setTimeout(this.timeoutMs);

      let settled = false;
      const cleanup = (): void => {
        socket.removeAllListeners();
        if (!socket.destroyed) {
          socket.destroy();
        }
      };
      const finishOk = (): void => {
        if (!settled) {
          settled = true;
          socket.end();
          cleanup();
          resolve();
        }
      };
      const finishErr = (err: Error): void => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      };

      const steps: Array<{ expectPrefix: string; send?: string }> = [
        { expectPrefix: '220', send: 'EHLO worksphere.local\r\n' },
        { expectPrefix: '250', send: `MAIL FROM:<${safeFrom}>\r\n` },
        { expectPrefix: '250', send: `RCPT TO:<${safeTo}>\r\n` },
        { expectPrefix: '250', send: 'DATA\r\n' },
        {
          expectPrefix: '354',
          send: [
            `From: <${safeFrom}>`,
            `To: <${safeTo}>`,
            `Subject: ${safeSubject}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            body,
            '.',
            '',
          ].join('\r\n'),
        },
        { expectPrefix: '250', send: 'QUIT\r\n' },
        { expectPrefix: '221' },
      ];

      let stepIdx = 0;
      let buffer = '';

      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        while (buffer.includes('\r\n')) {
          const idx = buffer.indexOf('\r\n');
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);

          // Multiline SMTP response (e.g., "250-PIPELINING") continues until "250 "
          if (line.length >= 4 && line[3] === '-') {
            continue;
          }

          const current = steps[stepIdx];
          if (!current) {
            finishOk();
            return;
          }

          if (!line.startsWith(current.expectPrefix)) {
            finishErr(new Error(`Unexpected SMTP reply at step ${stepIdx}: ${line.slice(0, 80)}`));
            return;
          }

          stepIdx++;
          if (current.send) {
            socket.write(current.send);
          } else {
            finishOk();
            return;
          }
        }
      });

      socket.on('timeout', () => finishErr(new Error('SMTP connection timed out')));
      socket.on('error', (err) => finishErr(err));
      socket.on('close', () => {
        if (!settled) {
          finishErr(new Error('SMTP connection closed unexpectedly'));
        }
      });
    });
  }
}

export function createWorkerMailer(env: WorkerEnv): WorkerMailer {
  if (env.EMAIL_PROVIDER === 'memory') {
    return new MemoryWorkerMailer();
  }
  return new LocalSmtpWorkerMailer(env.SMTP_HOST, env.SMTP_PORT, env.EMAIL_FROM);
}

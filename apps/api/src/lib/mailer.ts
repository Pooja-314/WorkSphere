import net from 'node:net';
import type { AppEnv } from '../config/env.js';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

/**
 * In-memory mailer used in automated tests (`EMAIL_PROVIDER=memory`) so tests can
 * inspect outbound invitation links without depending on external SMTP delivery.
 */
export class MemoryMailer implements Mailer {
  public readonly sent: EmailMessage[] = [];

  public async send(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }

  public clear(): void {
    this.sent.length = 0;
  }
}

/**
 * Minimal zero-dependency RFC-5321 SMTP client for local Mailpit (`127.0.0.1:1025`).
 * Keeps the project strictly ₹0 with zero external email SDK dependencies.
 */
export class LocalSmtpMailer implements Mailer {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly from: string,
  ) {}

  public async send(message: EmailMessage): Promise<void> {
    const safeTo = message.to.replace(/[\r\n]/g, '');
    const safeSubject = message.subject.replace(/[\r\n]/g, '');
    const safeFrom = this.from.replace(/[\r\n]/g, '');
    const body = message.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');

    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      socket.setTimeout(5_000);

      let settled = false;
      const finishOk = (): void => {
        if (!settled) {
          settled = true;
          socket.end();
          resolve();
        }
      };
      const finishErr = (err: Error): void => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(err);
        }
      };

      const commands = [
        `HELO worksphere.local\r\n`,
        `MAIL FROM:<${safeFrom}>\r\n`,
        `RCPT TO:<${safeTo}>\r\n`,
        `DATA\r\n`,
        `From: ${safeFrom}\r\nTo: ${safeTo}\r\nSubject: ${safeSubject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n.\r\n`,
        `QUIT\r\n`,
      ];
      let step = 0;
      let buffer = '';

      socket.on('timeout', () => {
        finishErr(new Error('SMTP connection timed out'));
      });
      socket.on('error', (err) => {
        finishErr(err);
      });
      socket.on('close', () => {
        if (!settled) {
          finishErr(new Error('SMTP connection closed unexpectedly before completion'));
        }
      });
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (!buffer.includes('\r\n')) {
          return;
        }
        const lines = buffer.split('\r\n');
        buffer = lines.pop() ?? '';
        const lastLine = lines.filter(Boolean).at(-1);
        if (!lastLine || lastLine.length < 3 || lastLine[3] === '-') {
          return;
        }
        const code = Number(lastLine.slice(0, 3));
        if (!Number.isInteger(code) || code >= 400) {
          finishErr(new Error(`SMTP rejected command with response: ${lastLine.slice(0, 3)}`));
          return;
        }
        if (step < commands.length) {
          socket.write(commands[step]!);
          step += 1;
        } else {
          finishOk();
        }
      });
    });
  }
}

export function createMailer(env: AppEnv): Mailer {
  if (env.EMAIL_PROVIDER === 'memory' || env.NODE_ENV === 'test') {
    return new MemoryMailer();
  }
  return new LocalSmtpMailer(env.SMTP_HOST, env.SMTP_PORT, env.EMAIL_FROM);
}

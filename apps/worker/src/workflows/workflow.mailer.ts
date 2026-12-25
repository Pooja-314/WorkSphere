import nodemailer, { type Transporter } from 'nodemailer';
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
 * SMTP delivery. Without SMTP_USER it talks to a local catcher such as Mailpit.
 * With one, it signs in and refuses to send unless the connection is encrypted.
 * Either way it encrypts when the server offers to.
 */
export class SmtpWorkerMailer implements WorkerMailer {
  private readonly transport: Transporter;

  constructor(
    options: { host: string; port: number; user: string; pass: string },
    private readonly from: string,
  ) {
    this.transport = nodemailer.createTransport({
      host: options.host,
      port: options.port,
      secure: options.port === 465,
      requireTLS: options.user !== '' && options.port !== 465,
      ...(options.user === '' ? {} : { auth: { user: options.user, pass: options.pass } }),
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 5_000,
    });
  }

  public async send(message: WorkerEmailMessage): Promise<void> {
    await this.transport.sendMail({ from: this.from, ...message });
  }
}

/** Resend HTTP API (EMAIL_PROVIDER=resend). */
export class ResendWorkerMailer implements WorkerMailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly endpoint = 'https://api.resend.com/emails',
  ) {}

  public async send(message: WorkerEmailMessage): Promise<void> {
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, ...message }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Resend rejected the email with HTTP ${res.status}`);
    }
  }
}

export function createWorkerMailer(env: WorkerEnv): WorkerMailer {
  if (env.EMAIL_PROVIDER === 'memory') {
    return new MemoryWorkerMailer();
  }
  if (env.EMAIL_PROVIDER === 'resend') {
    return new ResendWorkerMailer(env.RESEND_API_KEY, env.EMAIL_FROM);
  }
  return new SmtpWorkerMailer(
    { host: env.SMTP_HOST, port: env.SMTP_PORT, user: env.SMTP_USER, pass: env.SMTP_PASS },
    env.EMAIL_FROM,
  );
}

import nodemailer, { type Transporter } from 'nodemailer';
import type { AppEnv } from '../config/env.js';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  /** False when messages are only kept in memory, so nobody receives them. */
  readonly delivers: boolean;
  send(message: EmailMessage): Promise<void>;
}

/**
 * In-memory mailer used in automated tests (`EMAIL_PROVIDER=memory`) so tests can
 * inspect outbound invitation links without depending on external SMTP delivery.
 */
export class MemoryMailer implements Mailer {
  public readonly delivers = false;
  public readonly sent: EmailMessage[] = [];

  public async send(message: EmailMessage): Promise<void> {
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
export class SmtpMailer implements Mailer {
  public readonly delivers = true;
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

  public async send(message: EmailMessage): Promise<void> {
    await this.transport.sendMail({ from: this.from, ...message });
  }
}

/** Resend HTTP API (EMAIL_PROVIDER=resend). */
export class ResendMailer implements Mailer {
  public readonly delivers = true;

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly endpoint = 'https://api.resend.com/emails',
  ) {}

  public async send(message: EmailMessage): Promise<void> {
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

export function createMailer(env: AppEnv): Mailer {
  if (env.EMAIL_PROVIDER === 'memory' || env.NODE_ENV === 'test') {
    return new MemoryMailer();
  }
  if (env.EMAIL_PROVIDER === 'resend') {
    return new ResendMailer(env.RESEND_API_KEY, env.EMAIL_FROM);
  }
  return new SmtpMailer(
    { host: env.SMTP_HOST, port: env.SMTP_PORT, user: env.SMTP_USER, pass: env.SMTP_PASS },
    env.EMAIL_FROM,
  );
}

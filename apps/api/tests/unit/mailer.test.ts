import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { parseEnv } from '../../src/config/env.js';
import { ResendMailer, SmtpMailer } from '../../src/lib/mailer.js';

const message = { to: 'new@worksphere.local', subject: 'Invitation', text: 'Hello.\nJoin here.' };

/** Every variable the API cannot start without. Fake values, so no test depends on a local .env. */
const requiredEnv = {
  CORS_ORIGINS: 'http://localhost:3000',
  DATABASE_URL: 'postgresql://worksphere_app:test@127.0.0.1:5432/worksphere_test',
  DATABASE_AUTH_URL: 'postgresql://worksphere_authenticator:test@127.0.0.1:5432/worksphere_test',
  DATABASE_PLATFORM_AUDIT_URL:
    'postgresql://worksphere_platform_auditor:test@127.0.0.1:5432/worksphere_test',
  JWT_ACCESS_SECRET: 'unit-test-only-jwt-access-secret-not-for-production',
  COOKIE_SECRET: 'unit-test-only-cookie-secret-not-for-production',
};

/** Plain SMTP server without STARTTLS that records what the client sends. */
async function startSmtp() {
  const lines: string[] = [];
  const server = net.createServer((socket) => {
    let inData = false;
    socket.write('220 test\r\n');
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
        lines.push(line);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          }
        } else if (line === 'DATA') {
          inData = true;
          socket.write('354 go\r\n');
        } else {
          socket.write(line === 'QUIT' ? '221 bye\r\n' : '250 ok\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { lines, server, port: (server.address() as AddressInfo).port };
}

describe('Mail delivery', () => {
  it('delivers to a local catcher without credentials', async () => {
    const smtp = await startSmtp();
    await new SmtpMailer(
      { host: '127.0.0.1', port: smtp.port, user: '', pass: '' },
      'noreply@worksphere.local',
    ).send(message);
    smtp.server.close();
    expect(smtp.lines).toContain('RCPT TO:<new@worksphere.local>');
    expect(smtp.lines).toContain('Join here.');
  });

  it('never sends a password over an unencrypted connection', async () => {
    const smtp = await startSmtp();
    await expect(
      new SmtpMailer(
        { host: '127.0.0.1', port: smtp.port, user: 'mailer', pass: 'secret-value' },
        'noreply@worksphere.local',
      ).send(message),
    ).rejects.toThrow();
    smtp.server.close();
    expect(smtp.lines.some((line) => line.startsWith('AUTH') || line.startsWith('MAIL'))).toBe(
      false,
    );
  });

  it('sends through Resend and reports a rejection', async () => {
    let status = 200;
    const seen: Array<{ auth?: string; body: unknown }> = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
        res.statusCode = status;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/emails`;
    const mailer = new ResendMailer('test-key', 'noreply@worksphere.local', url);

    await mailer.send(message);
    expect(seen[0]).toEqual({
      auth: 'Bearer test-key',
      body: { from: 'noreply@worksphere.local', ...message },
    });
    status = 422;
    await expect(mailer.send(message)).rejects.toThrow('HTTP 422');
    server.close();
  });

  it('refuses to start with Resend selected and no key', () => {
    const env = { ...requiredEnv, NODE_ENV: 'test', EMAIL_PROVIDER: 'resend', RESEND_API_KEY: '' };
    expect(() => parseEnv(env)).toThrow('RESEND_API_KEY is required');
    // With a key the same environment is valid, so the missing key was the only problem
    expect(() => parseEnv({ ...env, RESEND_API_KEY: 'test-key' })).not.toThrow();
  });
});

import http from 'node:http';
import https from 'node:https';
import { validateAndResolveWebhookUrl, type SsrfValidationOptions } from './ssrfGuard.js';

export interface SignedWebhookHttpRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
  timeoutMs: number;
  ssrfOptions?: SsrfValidationOptions;
  /**
   * Runs after the DNS lookup, which can take seconds, and just before anything is sent.
   * Throwing cancels the request.
   */
  beforeSend: () => Promise<void>;
}

export interface SignedWebhookHttpResponse {
  statusCode: number;
  bodySnippet: string;
  resolvedAddress: string;
}

const MAX_RESPONSE_SNIPPET_BYTES = 512;

/**
 * Executes a single outbound webhook HTTP/HTTPS POST request with:
 * - Fresh DNS resolution & SSRF validation on every attempt
 * - Direct socket pinning to the validated IP (prevents DNS rebinding)
 * - Original Host header + TLS SNI servername preservation
 * - Strict redirect rejection (3xx never auto-followed)
 * - Strict per-attempt socket timeout
 * - A last authorization check before the connection opens
 */
export async function sendSignedWebhookRequest(
  req: SignedWebhookHttpRequest,
): Promise<SignedWebhookHttpResponse> {
  const target = await validateAndResolveWebhookUrl(req.url, req.ssrfOptions);
  await req.beforeSend();
  const isHttps = target.url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const bodyBuffer = Buffer.from(req.body, 'utf8');

  return new Promise<SignedWebhookHttpResponse>((resolve, reject) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | null = null;

    const clearDeadline = () => {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    const finishResolve = (res: SignedWebhookHttpResponse) => {
      if (!settled) {
        settled = true;
        clearDeadline();
        resolve(res);
      }
    };
    const finishReject = (err: Error) => {
      if (!settled) {
        settled = true;
        clearDeadline();
        reject(err);
      }
    };

    const requestOptions: https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: target.url.hostname,
      port: target.url.port ? Number.parseInt(target.url.port, 10) : isHttps ? 443 : 80,
      path: `${target.url.pathname}${target.url.search}`,
      method: 'POST',
      headers: {
        ...req.headers,
        Host: target.url.host,
        'Content-Type': 'application/json',
        'Content-Length': String(bodyBuffer.byteLength),
        'User-Agent': 'WorkSphere-Webhooks/1.0',
      },
      // Pin socket connection strictly to the validated resolved IP (DNS-rebinding defense).
      // Supports both Node 20+/22 `autoSelectFamily` (`options.all === true`) and standard lookup.
      lookup: (_hostname, options, callback) => {
        if (options && typeof options === 'object' && options.all) {
          (
            callback as unknown as (
              err: null,
              addresses: Array<{ address: string; family: number }>,
            ) => void
          )(null, [{ address: target.address, family: target.family }]);
          return;
        }
        callback(null, target.address, target.family);
      },
      ...(isHttps ? { servername: target.url.hostname, rejectUnauthorized: true } : {}),
    };

    const clientReq = transport.request(requestOptions, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer) => {
        if (totalBytes < MAX_RESPONSE_SNIPPET_BYTES) {
          const remaining = MAX_RESPONSE_SNIPPET_BYTES - totalBytes;
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += Math.min(chunk.length, remaining);
        }
      });

      res.on('end', () => {
        const statusCode = res.statusCode ?? 0;
        const bodySnippet = Buffer.concat(chunks).toString('utf8');
        finishResolve({
          statusCode,
          bodySnippet,
          resolvedAddress: target.address,
        });
      });

      res.on('error', (err) => {
        finishReject(err);
      });
    });

    // Hard wall-clock deadline independent of socket activity (defends against slow-loris receivers)
    deadlineTimer = setTimeout(() => {
      const deadlineErr = new Error(`Webhook request exceeded deadline of ${req.timeoutMs}ms`);
      clientReq.destroy(deadlineErr);
      finishReject(deadlineErr);
    }, req.timeoutMs);
    deadlineTimer.unref?.();

    // Preserve socket inactivity timeout as well
    clientReq.setTimeout(req.timeoutMs, () => {
      clientReq.destroy(new Error(`Webhook request timed out after ${req.timeoutMs}ms`));
    });

    clientReq.on('error', (err) => {
      finishReject(err);
    });

    clientReq.write(bodyBuffer);
    clientReq.end();
  });
}

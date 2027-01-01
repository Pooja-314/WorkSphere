import net from 'node:net';
import { ValidationError } from './errors.js';

function ipv4ToInt(ip: string): number {
  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  return ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
}

function inIpv4Cidr(ipInt: number, baseIp: string, prefixBits: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  const mask = prefixBits === 0 ? 0 : (~0 << (32 - prefixBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isLoopbackIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  if (normalized.startsWith('::ffff:')) {
    const embedded = normalized.slice(7);
    if (net.isIPv4(embedded)) return inIpv4Cidr(ipv4ToInt(embedded), '127.0.0.0', 8);
  }
  return net.isIPv4(normalized) ? inIpv4Cidr(ipv4ToInt(normalized), '127.0.0.0', 8) : false;
}

export function isBlockedIpLiteral(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  if (normalized.startsWith('::ffff:')) {
    const embedded = normalized.slice(7);
    if (net.isIPv4(embedded)) return isBlockedIpLiteral(embedded);
    return true;
  }
  if (net.isIPv4(normalized)) {
    const ipInt = ipv4ToInt(normalized);
    return (
      inIpv4Cidr(ipInt, '0.0.0.0', 8) ||
      inIpv4Cidr(ipInt, '10.0.0.0', 8) ||
      inIpv4Cidr(ipInt, '100.64.0.0', 10) ||
      inIpv4Cidr(ipInt, '127.0.0.0', 8) ||
      inIpv4Cidr(ipInt, '169.254.0.0', 16) ||
      inIpv4Cidr(ipInt, '172.16.0.0', 12) ||
      inIpv4Cidr(ipInt, '192.0.0.0', 24) ||
      inIpv4Cidr(ipInt, '192.0.2.0', 24) ||
      inIpv4Cidr(ipInt, '192.168.0.0', 16) ||
      inIpv4Cidr(ipInt, '198.18.0.0', 15) ||
      inIpv4Cidr(ipInt, '198.51.100.0', 24) ||
      inIpv4Cidr(ipInt, '203.0.113.0', 24) ||
      inIpv4Cidr(ipInt, '224.0.0.0', 4) ||
      inIpv4Cidr(ipInt, '240.0.0.0', 4)
    );
  }
  if (net.isIPv6(normalized)) {
    const addr = normalized.split('%')[0]!;
    if (addr === '::' || addr === '::1') return true;
    const firstHextet = Number.parseInt(addr.split(':')[0] || '0', 16);
    if (Number.isNaN(firstHextet)) return true;
    if (firstHextet === 0 || firstHextet === 0x0100) return true;
    if (addr.startsWith('2001:db8:') || addr.startsWith('2001:0db8:')) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xffc0) === 0xfec0) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

/**
 * Registration-time SSRF validation for webhook endpoint URLs.
 * Full DNS resolution + IP pinning is also enforced on every worker delivery attempt.
 */
export function assertSafeWebhookRegistrationUrl(
  rawUrl: string,
  options?: { allowLoopbackForTest?: boolean },
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ValidationError('Webhook URL must be a valid URL');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ValidationError('Webhook URL must use http:// or https:// protocol');
  }

  if (parsed.username || parsed.password) {
    throw new ValidationError('Webhook URL must not contain embedded credentials');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const allowLoopback = options?.allowLoopbackForTest === true && process.env.NODE_ENV === 'test';

  if (
    !allowLoopback &&
    (hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal'))
  ) {
    throw new ValidationError('Webhook URL targets a blocked local or internal hostname');
  }

  if (net.isIP(hostname) !== 0) {
    if (isBlockedIpLiteral(hostname) && !(allowLoopback && isLoopbackIp(hostname))) {
      throw new ValidationError('Webhook URL targets a blocked private or reserved IP address');
    }
  }

  return parsed.toString();
}

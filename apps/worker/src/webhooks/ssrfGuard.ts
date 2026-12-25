import dns from 'node:dns/promises';
import net from 'node:net';

export class SsrfBlockedError extends Error {
  public readonly code = 'SSRF_BLOCKED';

  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export interface ResolvedWebhookTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export interface SsrfValidationOptions {
  /**
   * Explicitly allow 127.0.0.1 / ::1 ONLY when NODE_ENV === 'test' so local
   * integration tests can exercise real HTTP delivery against an ephemeral
   * localhost receiver while still blocking all non-loopback private ranges.
   */
  allowLoopbackForTest?: boolean;
  /**
   * Optional DNS lookup override for deterministic unit testing.
   */
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

function ipv4ToInt(ip: string): number {
  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  return ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
}

function inIpv4Cidr(ipInt: number, baseIp: string, prefixBits: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  const mask = prefixBits === 0 ? 0 : (~0 << (32 - prefixBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isLoopbackIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const embedded = normalized.slice(7);
    if (net.isIPv4(embedded)) {
      return inIpv4Cidr(ipv4ToInt(embedded), '127.0.0.0', 8);
    }
  }
  if (net.isIPv4(normalized)) {
    return inIpv4Cidr(ipv4ToInt(normalized), '127.0.0.0', 8);
  }
  return false;
}

/**
 * Returns true if the given IPv4 or IPv6 address belongs to any private,
 * loopback, link-local, cloud-metadata, CGNAT, ULA, multicast, or reserved range.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();

  // Handle IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254)
  if (normalized.startsWith('::ffff:')) {
    const embedded = normalized.slice(7);
    if (net.isIPv4(embedded)) {
      return isPrivateOrReservedIp(embedded);
    }
    // Hex form e.g. ::ffff:7f00:1
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(embedded);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIp(dotted);
    }
    return true;
  }

  if (net.isIPv4(normalized)) {
    const ipInt = ipv4ToInt(normalized);
    return (
      inIpv4Cidr(ipInt, '0.0.0.0', 8) || // "This" network
      inIpv4Cidr(ipInt, '10.0.0.0', 8) || // RFC1918
      inIpv4Cidr(ipInt, '100.64.0.0', 10) || // CGNAT RFC6598
      inIpv4Cidr(ipInt, '127.0.0.0', 8) || // Loopback
      inIpv4Cidr(ipInt, '169.254.0.0', 16) || // Link-local & cloud metadata (169.254.169.254)
      inIpv4Cidr(ipInt, '172.16.0.0', 12) || // RFC1918
      inIpv4Cidr(ipInt, '192.0.0.0', 24) || // IETF Protocol Assignments
      inIpv4Cidr(ipInt, '192.0.2.0', 24) || // TEST-NET-1
      inIpv4Cidr(ipInt, '192.168.0.0', 16) || // RFC1918
      inIpv4Cidr(ipInt, '198.18.0.0', 15) || // Benchmarking
      inIpv4Cidr(ipInt, '198.51.100.0', 24) || // TEST-NET-2
      inIpv4Cidr(ipInt, '203.0.113.0', 24) || // TEST-NET-3
      inIpv4Cidr(ipInt, '224.0.0.0', 4) || // Multicast
      inIpv4Cidr(ipInt, '240.0.0.0', 4) // Reserved & Broadcast
    );
  }

  if (net.isIPv6(normalized)) {
    // Strip zone index if present
    const addr = normalized.split('%')[0]!;
    if (addr === '::' || addr === '::1') {
      return true;
    }
    // Expand first hextet to classify IPv6 ranges safely
    const firstPart = addr.split(':')[0] || '0';
    const firstHextet = Number.parseInt(firstPart, 16);
    if (Number.isNaN(firstHextet)) {
      return true;
    }
    // Unspecified / loopback / IPv4-compatible / IPv4-mapped (0000::/16)
    if (firstHextet === 0) return true;
    // Discard-Only (0100::/64)
    if (firstHextet === 0x0100) return true;
    // Documentation (2001:db8::/32)
    if (addr.startsWith('2001:db8:') || addr.startsWith('2001:0db8:')) return true;
    // Unique Local Addresses fc00::/7
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    // Link-Local fe80::/10
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    // Site-Local (deprecated) fec0::/10
    if ((firstHextet & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((firstHextet & 0xff00) === 0xff00) return true;

    return false;
  }

  // Unrecognized address format -> fail closed
  return true;
}

/**
 * Validates a webhook target URL and resolves its DNS records, rejecting any
 * private, loopback, link-local, metadata, or reserved IPv4/IPv6 addresses.
 * Returns the validated resolved IP address so the HTTP client can connect
 * directly to the validated IP (preventing DNS rebinding).
 */
export async function validateAndResolveWebhookUrl(
  rawUrl: string,
  options?: SsrfValidationOptions,
): Promise<ResolvedWebhookTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Webhook URL is not a valid URL');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SsrfBlockedError('Webhook URL must use http:// or https:// protocol');
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('Webhook URL must not contain embedded credentials');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) {
    throw new SsrfBlockedError('Webhook URL must specify a hostname');
  }

  const allowLoopback = options?.allowLoopbackForTest === true && process.env.NODE_ENV === 'test';

  if (
    !allowLoopback &&
    (hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal'))
  ) {
    throw new SsrfBlockedError(`Webhook target hostname "${hostname}" is not allowed`);
  }

  let addresses: Array<{ address: string; family: number }>;
  if (net.isIP(hostname) !== 0) {
    addresses = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    try {
      addresses = options?.lookup
        ? await options.lookup(hostname)
        : await dns.lookup(hostname, { all: true, verbatim: true });
    } catch {
      // A failed lookup is often brief, so it is an ordinary error that gets retried
      throw new Error(`Failed to resolve webhook hostname "${hostname}"`);
    }
  }

  if (addresses.length === 0) {
    throw new SsrfBlockedError(`Webhook hostname "${hostname}" resolved to no IP addresses`);
  }

  // Reject if ANY resolved A/AAAA record points to a private/reserved address
  for (const record of addresses) {
    const blocked = isPrivateOrReservedIp(record.address);
    if (blocked && !(allowLoopback && isLoopbackIp(record.address))) {
      throw new SsrfBlockedError(
        `Webhook target resolved to blocked private or reserved IP address`,
      );
    }
  }

  const chosen = addresses[0]!;
  return {
    url: parsed,
    address: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}

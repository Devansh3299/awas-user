import { BadRequestException } from '@nestjs/common';
import * as dns from 'dns/promises';

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

const BLOCKED_METADATA_IPS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'fd00:ec2::254',
]);

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase().trim();
}

function isIpv4PrivateOrSpecial(
  ip: string,
  allowLocalhost: boolean,
  allowPrivateNetwork = false,
): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;

  // 0.0.0.0/8 (unspecified)
  if (a === 0) return true;
  // 169.254.0.0/16 (link-local & cloud metadata) — ALWAYS blocked
  if (a === 169 && b === 254) return true;
  // 100.64.0.0/10 (CGNAT / Alibaba metadata) — ALWAYS blocked
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved)
  if (a >= 224) return true;

  // 127.0.0.0/8 (loopback)
  if (a === 127) return !allowLocalhost;
  // RFC1918 private ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return !allowPrivateNetwork;
  if (a === 172 && b >= 16 && b <= 31) return !allowPrivateNetwork;
  if (a === 192 && b === 168) return !allowPrivateNetwork;

  return false;
}

function isIpv6PrivateOrSpecial(
  host: string,
  allowLocalhost: boolean,
  allowPrivateNetwork = false,
): boolean {
  const h = host.toLowerCase();
  // IPv4-mapped IPv6 (e.g. ::ffff:169.254.169.254 or ::ffff:127.0.0.1)
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice('::ffff:'.length);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) {
      return isIpv4PrivateOrSpecial(mapped, allowLocalhost, allowPrivateNetwork);
    }
    return true;
  }
  // NAT64 well-known prefix 64:ff9b::/96 & local-use 64:ff9b:1::/48
  if (h.startsWith('64:ff9b:')) {
    return true;
  }
  if (h === '::' || h === '0:0:0:0:0:0:0:0') return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return !allowLocalhost;
  // IPv4-compatible IPv6 in dotted OR Node URL hex-canonicalized form (e.g. ::127.0.0.1 -> ::7f00:1, ::169.254.169.254 -> ::a9fe:a9fe)
  if (
    h.startsWith('::') &&
    (/^\d+\.\d+\.\d+\.\d+$/.test(h.slice(2)) || /^[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/.test(h.slice(2)))
  ) {
    return true;
  }
  // Link-local fe80::/10 & multicast ff00::/8
  if (h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) {
    return true;
  }
  if (h.startsWith('ff')) return true;
  // Unique local fc00::/7 (fc.. / fd..)
  if (h.startsWith('fc') || h.startsWith('fd')) {
    return !allowPrivateNetwork;
  }
  return false;
}

export interface SsrfValidationOptions {
  allowLocalhost?: boolean;
  allowPrivateNetwork?: boolean;
  label?: string;
}

export function assertSafeHost(
  hostname: string,
  options: SsrfValidationOptions = {},
): string {
  const label = options.label || 'Host';
  const allowLocalhost = Boolean(options.allowLocalhost);
  const allowPrivateNetwork = Boolean(options.allowPrivateNetwork);
  const host = normalizeHost(hostname);

  if (!host) {
    throw new BadRequestException(`${label} is missing a valid hostname.`);
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_METADATA_IPS.has(host) || host.endsWith('.internal')) {
    throw new BadRequestException(`${label} points to a restricted internal or metadata host.`);
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!allowLocalhost) {
      throw new BadRequestException(`${label} cannot target localhost.`);
    }
    return host;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    if (isIpv4PrivateOrSpecial(host, allowLocalhost, allowPrivateNetwork)) {
      throw new BadRequestException(`${label} points to a restricted or private network address.`);
    }
  } else if (host.includes(':')) {
    if (isIpv6PrivateOrSpecial(host, allowLocalhost, allowPrivateNetwork)) {
      throw new BadRequestException(`${label} points to a restricted IPv6 network address.`);
    }
  }
  return host;
}

/**
 * Validates that a user-supplied URL is safe for server-side outbound HTTP requests.
 * Blocks non-HTTP(S) schemes, cloud metadata endpoints, link-local ranges, and
 * (unless explicitly permitted) loopback / RFC1918 private hosts.
 */
export function assertSafeExternalUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {},
): URL {
  const label = options.label || 'URL';

  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new BadRequestException(`Invalid ${label} format.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestException(`${label} must use http:// or https:// protocol.`);
  }

  if (parsed.username || parsed.password) {
    throw new BadRequestException(`${label} must not contain embedded credentials.`);
  }

  assertSafeHost(parsed.hostname, options);
  return parsed;
}

/**
 * Async DNS-verifying host check to block DNS rebinding (e.g. 127.0.0.1.nip.io -> 127.0.0.1).
 */
export async function assertSafeHostWithDns(
  hostname: string,
  options: SsrfValidationOptions = {},
): Promise<string> {
  const host = assertSafeHost(hostname, options);
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(':')
  ) {
    return host;
  }

  const label = options.label || 'Host';
  const allowLocalhost = Boolean(options.allowLocalhost);
  const allowPrivateNetwork = Boolean(options.allowPrivateNetwork);
  try {
    const records = await dns.lookup(host, { all: true });
    for (const rec of records) {
      if (BLOCKED_METADATA_IPS.has(rec.address)) {
        throw new BadRequestException(`${label} resolves to a restricted metadata IP.`);
      }
      if (rec.family === 4 && isIpv4PrivateOrSpecial(rec.address, allowLocalhost, allowPrivateNetwork)) {
        throw new BadRequestException(`${label} resolves to a restricted or private network address.`);
      }
      if (rec.family === 6 && isIpv6PrivateOrSpecial(rec.address, allowLocalhost, allowPrivateNetwork)) {
        throw new BadRequestException(`${label} resolves to a restricted IPv6 network address.`);
      }
    }
  } catch (err) {
    if (err instanceof BadRequestException) throw err;
    // Allow callers to handle normal NXDOMAIN / connectivity errors during fetch/connect
  }

  return host;
}

/**
 * Async DNS-verifying SSRF check to block DNS rebinding (e.g. 127.0.0.1.nip.io -> 127.0.0.1).
 */
export async function assertSafeExternalUrlWithDns(
  rawUrl: string,
  options: SsrfValidationOptions = {},
): Promise<URL> {
  const parsed = assertSafeExternalUrl(rawUrl, options);
  await assertSafeHostWithDns(parsed.hostname, {
    ...options,
    label: options.label || 'URL',
  });
  return parsed;
}

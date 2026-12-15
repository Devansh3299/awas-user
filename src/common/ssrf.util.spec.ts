import { BadRequestException } from '@nestjs/common';
import { assertSafeExternalUrl, assertSafeHostWithDns } from './ssrf.util';

describe('ssrf.util (assertSafeExternalUrl)', () => {
  it('allows valid public HTTPS and HTTP URLs', () => {
    expect(assertSafeExternalUrl('https://api.example.com/v1/mcp').hostname).toBe('api.example.com');
    expect(assertSafeExternalUrl('http://hooks.example.org/notify').protocol).toBe('http:');
  });

  it('blocks non-HTTP(S) schemes', () => {
    expect(() => assertSafeExternalUrl('file:///etc/passwd')).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('gopher://127.0.0.1:6379/_INFO')).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('ftp://example.com/file')).toThrow(BadRequestException);
  });

  it('always blocks cloud metadata IPs and internal hostnames even when allowLocalhost=true', () => {
    expect(() =>
      assertSafeExternalUrl('http://169.254.169.254/latest/meta-data/', { allowLocalhost: true }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSafeExternalUrl('http://metadata.google.internal/computeMetadata/v1/', { allowLocalhost: true }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSafeExternalUrl('http://[::ffff:169.254.169.254]/latest/meta-data/', { allowLocalhost: true }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSafeExternalUrl('http://100.100.100.200/latest/meta-data/', { allowLocalhost: true }),
    ).toThrow(BadRequestException);
  });

  it('blocks loopback and private RFC1918 networks by default', () => {
    expect(() => assertSafeExternalUrl('http://127.0.0.1:4111/api')).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('http://localhost:3000/auth')).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('http://10.0.0.5/internal')).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('http://192.168.1.1/admin')).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('http://172.16.0.10/db')).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('http://[::1]:4111/')).toThrow(BadRequestException);
  });

  it('permits localhost only when allowLocalhost=true', () => {
    const parsed = assertSafeExternalUrl('http://127.0.0.1:1234/v1', { allowLocalhost: true });
    expect(parsed.hostname).toBe('127.0.0.1');
    const localHost = assertSafeExternalUrl('http://localhost:8080/mcp', { allowLocalhost: true });
    expect(localHost.hostname).toBe('localhost');
  });

  it('blocks URLs with embedded credentials', () => {
    expect(() => assertSafeExternalUrl('https://user:pass@example.com/hook')).toThrow(BadRequestException);
  });

  it('blocks trailing-dot localhost/metadata hosts, NAT64, and IPv4-compatible IPv6', () => {
    expect(() => assertSafeExternalUrl('http://localhost.:4111/api')).toThrow(BadRequestException);
    expect(() =>
      assertSafeExternalUrl('http://metadata.google.internal./computeMetadata/v1/', {
        allowLocalhost: true,
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSafeExternalUrl('http://[64:ff9b::169.254.169.254]/latest/meta-data/', {
        allowLocalhost: true,
      }),
    ).toThrow(BadRequestException);
    expect(() => assertSafeExternalUrl('http://[::127.0.0.1]:4111/')).toThrow(BadRequestException);
  });

  it('blocks private/metadata raw hosts in assertSafeHostWithDns', async () => {
    await expect(assertSafeHostWithDns('169.254.169.254')).rejects.toThrow(BadRequestException);
    await expect(assertSafeHostWithDns('10.0.0.5')).rejects.toThrow(BadRequestException);
    await expect(assertSafeHostWithDns('localhost.')).rejects.toThrow(BadRequestException);
  });
});

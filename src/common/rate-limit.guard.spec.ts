import { HttpException, HttpStatus } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimitGuard, resetRateLimitBuckets } from './rate-limit.guard';

describe('RateLimitGuard', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
  });

  function createContext(ip = '127.0.0.1', userId?: string) {
    const headers: Record<string, string> = {};
    return {
      headers,
      ctx: {
        getHandler: () => ({}),
        getClass: () => ({}),
        switchToHttp: () => ({
          getRequest: () => ({
            ip,
            method: 'POST',
            path: '/auth/login',
            headers: {},
            user: userId ? { id: userId } : undefined,
          }),
          getResponse: () => ({
            setHeader: (k: string, v: string) => {
              headers[k] = v;
            },
          }),
        }),
      } as any,
    };
  }

  it('allows requests up to the configured limit and blocks subsequent ones with 429', () => {
    const reflector = {
      getAllAndOverride: () => ({ windowMs: 60_000, max: 3, keyPrefix: 'test:login' }),
    } as unknown as Reflector;
    const guard = new RateLimitGuard(reflector);

    const { ctx, headers } = createContext('10.1.2.3');
    expect(guard.canActivate(ctx)).toBe(true);
    expect(guard.canActivate(ctx)).toBe(true);
    expect(guard.canActivate(ctx)).toBe(true);
    expect(headers['X-RateLimit-Remaining']).toBe('0');

    try {
      guard.canActivate(ctx);
      fail('Expected HttpException 429');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(headers['Retry-After']).toBeDefined();
    }
  });

  it('tracks different users/IPs in independent buckets', () => {
    const reflector = {
      getAllAndOverride: () => ({ windowMs: 60_000, max: 1, keyPrefix: 'test:stream' }),
    } as unknown as Reflector;
    const guard = new RateLimitGuard(reflector);

    expect(guard.canActivate(createContext('1.1.1.1', 'user-a').ctx)).toBe(true);
    expect(guard.canActivate(createContext('1.1.1.1', 'user-b').ctx)).toBe(true);
    expect(() => guard.canActivate(createContext('1.1.1.1', 'user-a').ctx)).toThrow(HttpException);
  });
});

import { timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

export const INTERNAL_SECRET_HEADER = 'x-awas-internal-secret';

function matches(candidate: unknown, secret: string): boolean {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Rejects any request that does not carry the shared internal secret. */
export function requireInternalSecret(secret: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (matches(req.headers[INTERNAL_SECRET_HEADER], secret)) return next();
    res.status(403).json({ message: 'Forbidden' });
  };
}

/**
 * Adds the shared internal secret to every outbound request to the engine.
 * All engine calls use the global `fetch` with a URL under the engine base URL,
 * so one wrapper covers them without touching each call site.
 */
export function installEngineAuthFetch(secret: string, engineBaseUrl: string) {
  const original = globalThis.fetch;
  const engineOrigin = new URL(engineBaseUrl).origin;

  globalThis.fetch = ((input: any, init?: any) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    let isEngine = false;
    try {
      isEngine = new URL(url).origin === engineOrigin;
    } catch {
      // not an absolute URL; leave untouched
    }
    if (!isEngine) return original(input, init);

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(INTERNAL_SECRET_HEADER, secret);
    return original(input, { ...init, headers });
  }) as typeof fetch;
}

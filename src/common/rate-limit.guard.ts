import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  keyPrefix?: string;
}

export const RATE_LIMIT_KEY = 'awas_rate_limit_options';

export const RateLimit = (options: RateLimitOptions) =>
  SetMetadata(RATE_LIMIT_KEY, options);

interface Bucket {
  timestamps: number[];
  windowMs: number;
}

const MAX_BUCKETS = 20_000;
const buckets = new Map<string, Bucket>();
let lastPruneAt = Date.now();

function pruneBuckets(now: number) {
  if (now - lastPruneAt < 60_000 && buckets.size <= MAX_BUCKETS) return;
  lastPruneAt = now;
  for (const [k, b] of buckets.entries()) {
    const cutoff = now - Math.max(b.windowMs, 60_000);
    b.timestamps = b.timestamps.filter((t) => t > cutoff);
    if (b.timestamps.length === 0) buckets.delete(k);
  }
  // Hard cap to prevent unbounded memory growth under IP-flood DoS
  if (buckets.size > MAX_BUCKETS) {
    const excess = buckets.size - MAX_BUCKETS;
    let removed = 0;
    for (const k of buckets.keys()) {
      buckets.delete(k);
      if (++removed >= excess) break;
    }
  }
}

/**
 * Lightweight zero-dependency sliding-window rate limiter guard.
 * Keys requests by authenticated userId when available, otherwise Express-resolved client IP.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const opts = this.reflector.getAllAndOverride<RateLimitOptions | undefined>(
      RATE_LIMIT_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!opts || opts.max <= 0 || opts.windowMs <= 0) {
      return true;
    }

    const http = context.switchToHttp();
    const req = http.getRequest();
    const res = http.getResponse();

    const userId = req?.user?.id ? `u:${req.user.id}` : null;
    // Rely on Express req.ip (respects configured trust proxy) rather than spoofable X-Forwarded-For
    const rawIp = req?.ip || req?.socket?.remoteAddress || 'unknown';
    const identity = userId || `ip:${rawIp}`;
    const routeKey = opts.keyPrefix || `${req?.method || 'REQ'}:${req?.route?.path || req?.path || ''}`;
    const bucketKey = `${routeKey}:${identity}`;

    const now = Date.now();
    pruneBuckets(now);

    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { timestamps: [], windowMs: opts.windowMs };
      buckets.set(bucketKey, bucket);
    } else {
      bucket.windowMs = opts.windowMs;
    }

    const windowStart = now - opts.windowMs;
    bucket.timestamps = bucket.timestamps.filter((t) => t > windowStart);

    if (bucket.timestamps.length >= opts.max) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + opts.windowMs - now) / 1000));
      if (res && typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(retryAfterSec));
        res.setHeader('X-RateLimit-Limit', String(opts.max));
        res.setHeader('X-RateLimit-Remaining', '0');
      }
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          message: `Rate limit exceeded. Please retry in ${retryAfterSec}s.`,
          retryAfterSeconds: retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    bucket.timestamps.push(now);
    if (res && typeof res.setHeader === 'function') {
      res.setHeader('X-RateLimit-Limit', String(opts.max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, opts.max - bucket.timestamps.length)));
    }
    return true;
  }
}

export function resetRateLimitBuckets(): void {
  buckets.clear();
}

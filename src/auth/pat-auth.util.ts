import * as crypto from 'crypto';
import { UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface PatUserIdentity {
  id: string;
  email: string;
  role: string;
  authType: 'pat';
}

interface CachedPatEntry {
  tokenId: string;
  user: PatUserIdentity;
  expiresAtMs: number | null;
  cachedAt: number;
  lastUsedWrittenAt: number;
}

const PAT_CACHE_TTL_MS = 30_000;
const LAST_USED_DEBOUNCE_MS = 5 * 60 * 1000;
const MAX_PAT_CACHE_ENTRIES = 2_000;

const patCache = new Map<string, CachedPatEntry>();

export function hashPatToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function invalidatePatCacheByHash(tokenHash: string): void {
  patCache.delete(tokenHash);
}

export function invalidatePatCacheForUser(userId: string): void {
  for (const [hash, entry] of patCache.entries()) {
    if (entry.user.id === userId) {
      patCache.delete(hash);
    }
  }
}

export function clearPatCache(): void {
  patCache.clear();
}

function touchLastUsedDebounced(prisma: PrismaService, entry: CachedPatEntry, now: number): void {
  if (now - entry.lastUsedWrittenAt < LAST_USED_DEBOUNCE_MS) return;
  entry.lastUsedWrittenAt = now;
  prisma.apiToken
    .update({
      where: { id: entry.tokenId },
      data: { lastUsedAt: new Date(now) },
    })
    .catch(() => {});
}

/**
 * Resolves a Personal Access Token (`awas_pat_*`) with narrow Prisma projection,
 * a bounded 30s in-memory TTL cache, and 5-minute debounced `lastUsedAt` updates.
 */
export async function authenticatePatToken(
  prisma: PrismaService,
  rawToken: string,
  options: { throwOnInvalid?: boolean } = {},
): Promise<PatUserIdentity | null> {
  const { throwOnInvalid = true } = options;
  const tokenHash = hashPatToken(rawToken);
  const now = Date.now();

  const cached = patCache.get(tokenHash);
  if (cached && now - cached.cachedAt < PAT_CACHE_TTL_MS) {
    if (cached.expiresAtMs !== null && cached.expiresAtMs < now) {
      patCache.delete(tokenHash);
      if (throwOnInvalid) throw new UnauthorizedException('Personal access token expired');
      return null;
    }
    touchLastUsedDebounced(prisma, cached, now);
    return cached.user;
  }

  const record = await prisma.apiToken.findFirst({
    where: { tokenHash },
    select: {
      id: true,
      expiresAt: true,
      lastUsedAt: true,
      user: {
        select: {
          id: true,
          email: true,
          role: true,
        },
      },
    },
  });

  if (!record || !record.user) {
    patCache.delete(tokenHash);
    if (throwOnInvalid) throw new UnauthorizedException('Invalid personal access token');
    return null;
  }

  const expiresAtMs = record.expiresAt ? record.expiresAt.getTime() : null;
  if (expiresAtMs !== null && expiresAtMs < now) {
    patCache.delete(tokenHash);
    if (throwOnInvalid) throw new UnauthorizedException('Personal access token expired');
    return null;
  }

  const entry: CachedPatEntry = {
    tokenId: record.id,
    user: {
      id: record.user.id,
      email: record.user.email,
      role: record.user.role,
      authType: 'pat',
    },
    expiresAtMs,
    cachedAt: now,
    lastUsedWrittenAt: record.lastUsedAt ? record.lastUsedAt.getTime() : 0,
  };

  if (patCache.size >= MAX_PAT_CACHE_ENTRIES) {
    const oldestKey = patCache.keys().next().value;
    if (oldestKey) patCache.delete(oldestKey);
  }
  patCache.set(tokenHash, entry);

  touchLastUsedDebounced(prisma, entry, now);
  return entry.user;
}

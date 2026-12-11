import { PrismaService } from '../prisma/prisma.service';

export interface UserLlmBundle {
  connections: Array<{
    providerId: string;
    modelId: string | null;
    baseUrl: string | null;
    apiKey: string | null;
    isDefault: boolean;
  }>;
  configs: Array<{
    providerId: string;
    modelId: string | null;
    baseUrl: string | null;
    apiKey: string | null;
    isDefault: boolean;
  }>;
  defaultExecutionMode: string;
}

const USER_LLM_CACHE_TTL_MS = 30_000;
const MAX_CACHED_USERS = 500;

const cache = new Map<string, { expiresAt: number; bundle: UserLlmBundle }>();
const inFlight = new Map<string, Promise<UserLlmBundle>>();
const versions = new Map<string, number>();

export function invalidateUserLlmCache(userId?: string | null): void {
  if (!userId) return;
  const key = String(userId);
  versions.set(key, (versions.get(key) || 0) + 1);
  cache.delete(key);
  inFlight.delete(key);
}

export function clearUserLlmCache(): void {
  cache.clear();
  inFlight.clear();
  versions.clear();
}

/**
 * Loads a user's enabled LLM connections, model configs, and default execution mode
 * in a single narrow-projected parallel batch, cached for 30s with versioned invalidation.
 */
export async function getUserLlmBundle(
  prisma: PrismaService,
  userId: string,
): Promise<UserLlmBundle> {
  const key = String(userId);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.bundle;
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  const startVersion = versions.get(key) || 0;
  const promise = Promise.all([
    prisma.llmConnection.findMany({
      where: { userId, isEnabled: true },
      select: {
        providerId: true,
        modelId: true,
        baseUrl: true,
        apiKey: true,
        isDefault: true,
      },
    }),
    prisma.modelConfig.findMany({
      where: { userId, isEnabled: true },
      select: {
        providerId: true,
        modelId: true,
        baseUrl: true,
        apiKey: true,
        isDefault: true,
      },
    }),
    prisma.userSettings.findUnique({
      where: { userId },
      select: { defaultExecutionMode: true },
    }),
  ])
    .then(([connections, configs, settings]) => {
      const bundle: UserLlmBundle = {
        connections,
        configs,
        defaultExecutionMode: settings?.defaultExecutionMode || 'cloud',
      };
      // Only write back if no invalidation occurred while this query was in flight
      if ((versions.get(key) || 0) === startVersion) {
        if (cache.size >= MAX_CACHED_USERS) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        cache.set(key, { expiresAt: Date.now() + USER_LLM_CACHE_TTL_MS, bundle });
      }
      return bundle;
    })
    .finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key);
      }
    });

  inFlight.set(key, promise);
  return promise;
}

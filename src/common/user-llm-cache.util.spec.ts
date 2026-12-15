import {
  clearUserLlmCache,
  getUserLlmBundle,
  invalidateUserLlmCache,
} from './user-llm-cache.util';

describe('user-llm-cache.util', () => {
  beforeEach(() => {
    clearUserLlmCache();
  });

  it('caches user LLM bundles and deduplicates concurrent loads', async () => {
    const prisma: any = {
      llmConnection: {
        findMany: jest.fn().mockResolvedValue([
          { providerId: 'gemini', modelId: 'gemini-2.5-flash', baseUrl: null, apiKey: 'enc', isDefault: true },
        ]),
      },
      modelConfig: { findMany: jest.fn().mockResolvedValue([]) },
      userSettings: {
        findUnique: jest.fn().mockResolvedValue({ defaultExecutionMode: 'cloud' }),
      },
    };

    const [a, b] = await Promise.all([
      getUserLlmBundle(prisma, 'user-1'),
      getUserLlmBundle(prisma, 'user-1'),
    ]);
    expect(a).toEqual(b);
    expect(prisma.llmConnection.findMany).toHaveBeenCalledTimes(1);

    // Subsequent read hits cache
    const c = await getUserLlmBundle(prisma, 'user-1');
    expect(c.defaultExecutionMode).toBe('cloud');
    expect(prisma.llmConnection.findMany).toHaveBeenCalledTimes(1);
  });

  it('prevents an older in-flight fetch from overwriting cache after invalidateUserLlmCache', async () => {
    let resolveFirst!: (v: any) => void;
    const firstQuery = new Promise((r) => {
      resolveFirst = r;
    });

    const prisma: any = {
      llmConnection: {
        findMany: jest
          .fn()
          .mockImplementationOnce(() => firstQuery)
          .mockResolvedValueOnce([
            { providerId: 'groq', modelId: 'llama-3.3-70b', baseUrl: null, apiKey: 'new-key', isDefault: true },
          ]),
      },
      modelConfig: { findMany: jest.fn().mockResolvedValue([]) },
      userSettings: {
        findUnique: jest.fn().mockResolvedValue({ defaultExecutionMode: 'cloud' }),
      },
    };

    const stalePromise = getUserLlmBundle(prisma, 'user-race');
    // User updates their provider key while first fetch is still in flight
    invalidateUserLlmCache('user-race');
    // Resolve stale query AFTER invalidation
    resolveFirst([
      { providerId: 'gemini', modelId: 'old', baseUrl: null, apiKey: 'stale-key', isDefault: true },
    ]);
    await stalePromise;

    // Next read MUST NOT see the stale entry; it must re-query the fresh key
    const fresh = await getUserLlmBundle(prisma, 'user-race');
    expect(fresh.connections[0].providerId).toBe('groq');
    expect(fresh.connections[0].apiKey).toBe('new-key');
    expect(prisma.llmConnection.findMany).toHaveBeenCalledTimes(2);
  });
});

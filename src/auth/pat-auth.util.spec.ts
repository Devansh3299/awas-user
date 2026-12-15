import { UnauthorizedException } from '@nestjs/common';
import {
  authenticatePatToken,
  clearPatCache,
  hashPatToken,
  invalidatePatCacheByHash,
} from './pat-auth.util';

describe('pat-auth.util', () => {
  let prisma: any;

  beforeEach(() => {
    clearPatCache();
    prisma = {
      apiToken: {
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
    };
  });

  afterEach(() => {
    clearPatCache();
  });

  it('caches valid PAT lookups within 30s TTL and debounces lastUsedAt writes', async () => {
    const rawToken = 'awas_pat_live_token_12345';
    prisma.apiToken.findFirst.mockResolvedValue({
      id: 'tok-1',
      expiresAt: new Date(Date.now() + 60_000),
      lastUsedAt: null,
      user: { id: 'u-1', email: 'alice@example.com', role: 'user' },
    });

    const first = await authenticatePatToken(prisma, rawToken);
    const second = await authenticatePatToken(prisma, rawToken);

    expect(first).toEqual({
      id: 'u-1',
      email: 'alice@example.com',
      role: 'user',
      authType: 'pat',
    });
    expect(second).toEqual(first);
    expect(prisma.apiToken.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.apiToken.update).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached PAT immediately upon revocation', async () => {
    const rawToken = 'awas_pat_revoked_999';
    prisma.apiToken.findFirst
      .mockResolvedValueOnce({
        id: 'tok-2',
        expiresAt: null,
        lastUsedAt: new Date(),
        user: { id: 'u-2', email: 'bob@example.com', role: 'user' },
      })
      .mockResolvedValueOnce(null);

    await authenticatePatToken(prisma, rawToken);
    invalidatePatCacheByHash(hashPatToken(rawToken));

    await expect(
      authenticatePatToken(prisma, rawToken, { throwOnInvalid: true }),
    ).rejects.toThrow(UnauthorizedException);
    expect(prisma.apiToken.findFirst).toHaveBeenCalledTimes(2);
  });

  it('returns null without throwing when throwOnInvalid is false (OptionalJwtAuthGuard)', async () => {
    prisma.apiToken.findFirst.mockResolvedValue(null);
    const res = await authenticatePatToken(prisma, 'awas_pat_missing', {
      throwOnInvalid: false,
    });
    expect(res).toBeNull();
  });

  it('rejects expired PAT tokens', async () => {
    prisma.apiToken.findFirst.mockResolvedValue({
      id: 'tok-exp',
      expiresAt: new Date(Date.now() - 10_000),
      lastUsedAt: null,
      user: { id: 'u-3', email: 'exp@example.com', role: 'user' },
    });

    await expect(authenticatePatToken(prisma, 'awas_pat_expired')).rejects.toThrow(
      UnauthorizedException,
    );
  });
});

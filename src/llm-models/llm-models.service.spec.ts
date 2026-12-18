import { NotFoundException } from '@nestjs/common';
import { LlmModelsService } from './llm-models.service';
import { encryptSecret } from '../common/crypto.util';

describe('LlmModelsService', () => {
  let service: LlmModelsService;
  let prisma: any;
  let llmConnectionService: any;

  function makeUnreadableCiphertext(): string {
    const parts = encryptSecret('sk-test-original-key').split(':');
    parts[4] = Buffer.from('tampered-ciphertext').toString('base64');
    return parts.join(':');
  }

  beforeEach(() => {
    prisma = {
      modelConfig: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(),
        delete: jest.fn().mockResolvedValue({}),
      },
      llmConnection: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    llmConnectionService = {
      fetchLiveModels: jest.fn().mockResolvedValue({
        success: true,
        models: [],
        isServerRunning: false,
      }),
    };
    service = new LlmModelsService(prisma, llmConnectionService);
    jest.spyOn(service as any, 'probeOllamaModels').mockResolvedValue({
      models: [],
      reachable: false,
    });
    jest.spyOn(service as any, 'fetchLiveGeminiModels').mockResolvedValue([]);
  });

  it('handles unreadable API keys per row without throwing, never masks ciphertext, omits isActiveInMastra, and forwards LM Studio baseUrl', async () => {
    const badKey = makeUnreadableCiphertext();
    prisma.llmConnection.findMany.mockResolvedValue([
      {
        userId: 'u1',
        providerId: 'gemini',
        apiKey: badKey,
        modelId: 'google/gemini-2.5-flash',
        isEnabled: true,
        isDefault: false,
        testStatus: 'ok',
      },
      {
        userId: 'u1',
        providerId: 'lm-studio',
        baseUrl: 'http://127.0.0.1:9999/v1',
        isEnabled: true,
        isDefault: false,
      },
    ]);
    prisma.modelConfig.findMany.mockResolvedValue([
      {
        userId: 'u1',
        providerId: 'gemini',
        apiKey: badKey,
        modelId: 'google/gemini-2.5-flash',
        isEnabled: true,
        isDefault: false,
        testStatus: 'ok',
      },
    ]);

    const providers = await service.getProviders('u1');
    expect(llmConnectionService.fetchLiveModels).toHaveBeenCalledWith(
      'lm-studio',
      'http://127.0.0.1:9999/v1',
    );

    const gemini = providers.find((p) => p.providerId === 'gemini');
    expect(gemini).toBeDefined();
    expect('isActiveInMastra' in gemini!).toBe(false);
    expect(gemini!.isActive).toBe(false);
    expect(gemini!.userConfig?.hasApiKey).toBe(true);
    expect(gemini!.userConfig?.apiKeyMasked).toBeNull();
    expect(gemini!.userConfig?.apiKeyUnreadable).toBe(true);
    expect(gemini!.userConfig?.testStatus).toBe('error');
  });

  it('trims whitespace-only apiKey on saveConfig and does not crash when existing key is unreadable', async () => {
    const badKey = makeUnreadableCiphertext();
    prisma.modelConfig.upsert.mockResolvedValue({
      userId: 'u1',
      providerId: 'gemini',
      apiKey: badKey,
      isEnabled: false,
      isDefault: false,
    });

    const result = await service.saveConfig('u1', {
      providerId: 'gemini',
      apiKey: '   ',
      isEnabled: false,
    });

    const upsertArg = prisma.modelConfig.upsert.mock.calls[0][0];
    expect(upsertArg.update.apiKey).toBeUndefined();
    expect(result.hasApiKey).toBe(true);
    expect(result.apiKeyUnreadable).toBe(true);
    expect(result.apiKey).toBeNull();
  });

  it('reports unreadable saved key clearly during testConnection', async () => {
    const badKey = makeUnreadableCiphertext();
    prisma.llmConnection.findUnique.mockResolvedValue({
      userId: 'u1',
      providerId: 'gemini',
      apiKey: badKey,
    });
    prisma.modelConfig.findUnique.mockResolvedValue(null);

    const res = await service.testConnection('u1', 'gemini');
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/could not be decrypted/i);
    expect(res.message).not.toMatch(/VAULT_ENCRYPTION_KEY|Mastra|MongoDB|Prisma/i);
  });

  it('deletes llmConnection-only configs cleanly and throws 404 only when neither collection matches', async () => {
    prisma.modelConfig.findUnique.mockResolvedValueOnce(null);
    prisma.llmConnection.findUnique.mockResolvedValueOnce({ userId: 'u1', providerId: 'lm-studio' });

    await expect(service.deleteConfig('u1', 'lm-studio')).resolves.toEqual({
      deleted: true,
      providerId: 'lm-studio',
    });
    expect(prisma.modelConfig.delete).not.toHaveBeenCalled();
    expect(prisma.llmConnection.delete).toHaveBeenCalledTimes(1);

    prisma.modelConfig.findUnique.mockResolvedValueOnce(null);
    prisma.llmConnection.findUnique.mockResolvedValueOnce(null);
    await expect(service.deleteConfig('u1', 'missing')).rejects.toBeInstanceOf(NotFoundException);
  });
});

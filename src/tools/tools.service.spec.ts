import { BadRequestException } from '@nestjs/common';
import { ToolsService } from './tools.service';
import { encryptSecret } from '../common/crypto.util';

describe('ToolsService', () => {
  let service: ToolsService;
  let prisma: any;
  let envVarsService: any;

  beforeEach(() => {
    prisma = {
      toolConnection: {
        findMany: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        upsert: jest.fn(),
        delete: jest.fn(),
      },
    };
    envVarsService = {
      resolveUserEnvMap: jest.fn().mockResolvedValue({}),
      interpolatePayload: jest.fn((p) => p),
    };
    service = new ToolsService(prisma, envVarsService);
  });

  it('rejects SSRF metadata URLs in config.hostUrl on saveConnection', async () => {
    await expect(
      service.saveConnection('u-1', 'custom-mcp', {
        config: { hostUrl: 'http://169.254.169.254/latest/meta-data/' },
      } as any),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.toolConnection.upsert).not.toHaveBeenCalled();
  });

  it('encrypts databaseUrl at rest and masks it when listing connections', async () => {
    let savedRecord: any = null;
    prisma.toolConnection.findFirst.mockResolvedValue(null);
    prisma.toolConnection.upsert.mockImplementation(async ({ create }: any) => {
      savedRecord = {
        id: 'tc-1',
        userId: 'u-1',
        toolId: 'sql',
        name: 'SQL Database',
        type: 'Agent App',
        token: create.token ?? null,
        apiKey: create.apiKey ?? null,
        config: create.config ?? {},
        status: 'Configured',
        lastTested: null,
        latencyMs: null,
        updatedAt: new Date(),
      };
      return savedRecord;
    });

    const plainDbUrl = 'postgresql://user:supersecret@db.example.com:5432/prod';
    await service.saveConnection('u-1', 'sql', {
      config: { databaseUrl: plainDbUrl },
    } as any);

    expect(savedRecord.config.databaseUrl).toBeDefined();
    expect(savedRecord.config.databaseUrl).not.toContain('supersecret');

    prisma.toolConnection.findMany.mockResolvedValue([savedRecord]);
    const list = await service.listConnections('u-1');
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('sql');
    expect(list[0].hasDatabaseUrl).toBe(true);
    expect(list[0].databaseUrlMasked).toBeTruthy();
    expect(list[0].databaseUrlMasked).not.toContain('supersecret');
    expect(list[0].config.databaseUrl).toBeUndefined();
  });

  it('does not crash listConnections if a stored secret is corrupted', async () => {
    prisma.toolConnection.findMany.mockResolvedValue([
      {
        id: 'tc-corrupt',
        toolId: 'github',
        name: 'GitHub',
        type: 'Agent App',
        token: 'v1:bad:corrupted:ciphertext',
        apiKey: null,
        config: {},
        status: 'Configured',
        lastTested: null,
        latencyMs: null,
        updatedAt: new Date(),
      },
    ]);

    const list = await service.listConnections('u-1');
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('github');
  });

  it('decrypts stored config.databaseUrl before forwarding credentials in executeTool', async () => {
    const plainDbUrl = 'postgresql://analyst:topsecret@db.example.com:5432/analytics';
    prisma.toolConnection.findMany.mockResolvedValue([
      {
        id: 'tc-sql',
        userId: 'u-1',
        toolId: 'sql',
        token: null,
        apiKey: null,
        config: { databaseUrl: encryptSecret(plainDbUrl) },
      },
    ]);

    const origFetch = global.fetch;
    let forwardedBody: any = null;
    global.fetch = jest.fn(async (_url: any, init: any) => {
      forwardedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ rows: [{ count: 1 }] }),
      } as any;
    }) as any;

    try {
      const res = await service.executeTool('execute-sql', { query: 'SELECT 1' }, 'u-1');
      expect(res.rows).toEqual([{ count: 1 }]);
      expect(forwardedBody.credentials.databaseUrl).toBe(plainDbUrl);
    } finally {
      global.fetch = origFetch;
    }
  });
});

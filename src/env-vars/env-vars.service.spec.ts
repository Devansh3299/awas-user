import { ConflictException, NotFoundException } from '@nestjs/common';
import { EnvVarsService } from './env-vars.service';
import { encryptSecret } from '../common/crypto.util';

describe('EnvVarsService', () => {
  let service: EnvVarsService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      envVar: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    service = new EnvVarsService(prisma);
  });

  it('encrypts secrets on create and returns masked value only', async () => {
    prisma.envVar.findFirst.mockResolvedValue(null);
    prisma.envVar.create.mockImplementation(async ({ data }: { data: Record<string, any> }) => ({
      id: 'ev-1',
      ...data,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    }));

    const created = await service.create('user-1', {
      key: 'slack_webhook_url',
      value: 'https://hooks.slack.com/services/T000/B000/SECRET99',
      scope: 'Production',
      tags: ['slack', 'alerts'],
    });

    const createArg = prisma.envVar.create.mock.calls[0][0].data;
    expect(createArg.key).toBe('SLACK_WEBHOOK_URL');
    expect(createArg.encryptedValue).toMatch(/^enc:v1:/);
    expect(created.maskedValue).toContain('••••••••');
    expect((created as any).value).toBeUndefined();
  });

  it('rejects duplicate key + scope with ConflictException', async () => {
    prisma.envVar.findFirst.mockResolvedValue({ id: 'existing' });
    await expect(
      service.create('user-1', {
        key: 'API_KEY',
        value: 'secret123',
        scope: 'Global',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('reveals decrypted plaintext value for owned env var', async () => {
    const validId = '507f1f77bcf86cd799439011';
    prisma.envVar.findFirst.mockResolvedValue({
      id: validId,
      userId: 'user-1',
      key: 'OPENAI_API_KEY',
      encryptedValue: encryptSecret('sk-live-9876543210'),
      scope: 'Global',
      tags: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const revealed = await service.revealOne('user-1', validId);
    expect(revealed.value).toBe('sk-live-9876543210');
    expect(revealed.maskedValue).toBe('sk-l••••••••3210');
    expect(revealed.valueUnreadable).toBe(false);
  });

  it('flags unreadable encrypted env vars without throwing and skips them in resolveUserEnvMap', async () => {
    const validId = '507f1f77bcf86cd799439012';
    const tampered = encryptSecret('secret-value').split(':');
    tampered[4] = Buffer.from('corrupt').toString('base64');
    const badCiphertext = tampered.join(':');

    const row = {
      id: validId,
      userId: 'user-1',
      key: 'BROKEN_SECRET',
      encryptedValue: badCiphertext,
      scope: 'Global',
      tags: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    prisma.envVar.findMany.mockResolvedValue([row]);
    prisma.envVar.findFirst.mockResolvedValue(row);

    const listed = await service.findAll('user-1');
    expect(listed[0].maskedValue).toBe('');
    expect(listed[0].valueUnreadable).toBe(true);

    const revealed = await service.revealOne('user-1', validId);
    expect(revealed.value).toBe('');
    expect(revealed.valueUnreadable).toBe(true);

    const envMap = await service.resolveUserEnvMap('user-1');
    expect(envMap).toEqual({});
  });

  it('throws NotFoundException when revealing non-existent var', async () => {
    prisma.envVar.findFirst.mockResolvedValue(null);
    await expect(service.revealOne('user-1', 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('resolves Global variables overridden by preferred scope and interpolates nested payloads', async () => {
    prisma.envVar.findMany.mockResolvedValue([
      {
        key: 'BASE_URL',
        scope: 'Global',
        encryptedValue: encryptSecret('https://global.example.com'),
      },
      {
        key: 'BASE_URL',
        scope: 'Production',
        encryptedValue: encryptSecret('https://prod.example.com'),
      },
      {
        key: 'API_TOKEN',
        scope: 'Global',
        encryptedValue: encryptSecret('tok_abc123'),
      },
    ]);

    const envMap = await service.resolveUserEnvMap('user-1', 'Production');
    expect(envMap).toEqual({
      BASE_URL: 'https://prod.example.com',
      API_TOKEN: 'tok_abc123',
    });

    const interpolated = service.interpolatePayload(
      {
        url: '{{env.BASE_URL}}/v1/sync',
        headers: { Authorization: 'Bearer {{ env.API_TOKEN }}' },
        nested: ['{{env.UNKNOWN_VAR}}', '{{env.BASE_URL}}'],
      },
      envMap,
    );

    expect(interpolated).toEqual({
      url: 'https://prod.example.com/v1/sync',
      headers: { Authorization: 'Bearer tok_abc123' },
      nested: ['{{env.UNKNOWN_VAR}}', 'https://prod.example.com'],
    });
  });
});

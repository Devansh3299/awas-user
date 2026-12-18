import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { SettingsService } from './settings.service';

describe('SettingsService', () => {
  let service: SettingsService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      userSettings: {
        create: jest.fn(),
        findUnique: jest.fn(),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
      },
      workflow: { findMany: jest.fn().mockResolvedValue([]) },
      agent: { findMany: jest.fn().mockResolvedValue([]) },
      automation: { findMany: jest.fn().mockResolvedValue([]) },
      organization: {
        update: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      apiToken: {
        findFirst: jest.fn(),
        delete: jest.fn(),
      },
    };
    service = new SettingsService(prisma);
  });

  it('recovers gracefully from concurrent P2002 race during getSettings initialization', async () => {
    const createdSettings = {
      userId: 'u-1',
      theme: 'Dark',
      defaultExecutionMode: 'cloud',
    };
    prisma.user.findUnique.mockResolvedValue({
      id: 'u-1',
      email: 'alice@example.com',
      name: 'Alice',
      role: 'user',
      twoFactorEnabled: false,
      createdAt: new Date(),
      organization: null,
      settings: null,
      apiTokens: [],
    });
    prisma.userSettings.create.mockRejectedValue({ code: 'P2002' });
    prisma.userSettings.findUnique.mockResolvedValue(createdSettings);

    const res = await service.getSettings('u-1');
    expect(res.appearance.theme).toBe('Dark');
    expect(prisma.userSettings.findUnique).toHaveBeenCalledWith({
      where: { userId: 'u-1' },
    });
  });

  it('blocks private/metadata SSRF webhookUrl in updateNotifications', async () => {
    await expect(
      service.updateNotifications('u-1', {
        webhookUrl: 'http://169.254.169.254/latest/meta-data/',
      } as any),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
  });

  it('clears refreshToken when changing password', async () => {
    const oldHash = await bcrypt.hash('OldPass123!', 4);
    prisma.user.findUnique.mockResolvedValue({ id: 'u-1', passwordHash: oldHash });
    prisma.user.update.mockResolvedValue({ id: 'u-1' });

    const res = await service.changePassword('u-1', {
      currentPassword: 'OldPass123!',
      newPassword: 'NewStrongPassword123!',
    } as any);

    expect(res.ok).toBe(true);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'u-1' },
        data: expect.objectContaining({
          refreshToken: null,
        }),
      }),
    );
  });

  it('strips internal engine IDs, webhook secrets, and third-party installer emails on exportWorkspaceData', async () => {
    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: 'u-1',
        email: 'owner@example.com',
        name: 'Owner',
        role: 'user',
        twoFactorEnabled: false,
        createdAt: new Date(),
        organization: null,
        settings: { theme: 'Light', defaultExecutionMode: 'cloud' },
        apiTokens: [],
      })
      .mockResolvedValueOnce({
        id: 'u-1',
        email: 'owner@example.com',
        role: 'user',
        tokenBalance: 1000,
      });
    prisma.agent.findMany.mockResolvedValue([
      {
        id: 'a-1',
        name: 'Researcher',
        mastraAgentId: 'custom-researcher',
        source: 'mastra',
        installedBy: [{ userId: 'u-2', userEmail: 'other@example.com' }],
      },
    ]);
    prisma.workflow.findMany.mockResolvedValue([
      {
        id: 'w-1',
        name: 'Pipeline',
        mastraWorkflowId: 'wf-internal',
        source: 'mastra',
        installedBy: [{ userId: 'u-2', userEmail: 'other@example.com' }],
      },
    ]);
    prisma.automation.findMany.mockResolvedValue([
      {
        id: 'auto-1',
        name: 'Hook',
        webhookSecret: 'super-secret-wh',
      },
    ]);

    const bundle = await service.exportWorkspaceData('u-1');
    const serialized = JSON.stringify(bundle);

    expect(serialized).not.toContain('mastraAgentId');
    expect(serialized).not.toContain('mastraWorkflowId');
    expect(serialized).not.toContain('super-secret-wh');
    expect(serialized).not.toContain('other@example.com');
    expect(bundle.agents[0].agentId).toBe('custom-researcher');
    expect(bundle.agents[0].installedCount).toBe(1);
    expect(bundle.automations[0].hasWebhookSecret).toBe(true);
  });

  it('maps duplicate organization slug P2002 to ConflictException and rejects unsafe website URLs', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'u-1', organizationId: 'org-1' });
    await expect(
      service.updateOrganization('u-1', { name: 'Acme', website: 'javascript:alert(1)' }),
    ).rejects.toThrow(BadRequestException);

    prisma.organization.update.mockRejectedValue({ code: 'P2002' });
    await expect(
      service.updateOrganization('u-1', { name: 'Acme', slug: 'taken-slug' }),
    ).rejects.toThrow(ConflictException);
  });

  it('returns NotFoundException (not 401) when revoking a token not owned by the user', async () => {
    prisma.apiToken.findFirst.mockResolvedValue(null);
    await expect(
      service.revokeApiToken('u-1', '507f1f77bcf86cd799439042'),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.apiToken.delete).not.toHaveBeenCalled();
  });
});

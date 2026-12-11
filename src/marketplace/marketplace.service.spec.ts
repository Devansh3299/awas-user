import { BadRequestException } from '@nestjs/common';
import { MarketplaceService } from './marketplace.service';

describe('MarketplaceService', () => {
  let service: MarketplaceService;
  let prisma: any;
  let agentMetadata: any;
  let agentsService: any;
  let workflowMetadata: any;

  beforeEach(() => {
    prisma = {
      agent: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
      workflow: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
      marketplaceItem: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
      marketplacePurchase: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
      marketplaceReview: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      invoice: { create: jest.fn() },
      creditTransaction: { create: jest.fn() },
    };
    agentMetadata = {
      listPublishedAgents: jest.fn().mockResolvedValue([]),
      findByMastraIdOrId: jest.fn().mockResolvedValue(null),
      formatAgentView: jest.fn((a) => ({
        id: a.mastraAgentId,
        name: a.name,
        ownerId: a.ownerId,
      })),
    };
    agentsService = {};
    workflowMetadata = {
      listPublishedWorkflows: jest.fn().mockResolvedValue([]),
      findByWorkflowIdOrMastraId: jest.fn().mockResolvedValue(null),
      formatWorkflowView: jest.fn((w) => ({
        id: w.workflowId,
        name: w.name,
        ownerId: w.ownerId,
      })),
    };
    service = new MarketplaceService(prisma, agentMetadata, agentsService, workflowMetadata);
  });

  it('strips installedBy PII and non-owner email from public marketplace catalog items', async () => {
    agentMetadata.listPublishedAgents.mockResolvedValue([
      {
        id: 'ag-db-1',
        mastraAgentId: 'custom-public-1',
        name: 'Public Helper',
        isPublished: true,
        price: 'Free',
        ownerId: 'owner-1',
        owner: { name: 'Creator', email: 'creator@private.test' },
        installedBy: [{ userId: 'u-x', userEmail: 'installer@private.test' }],
      },
    ]);

    const items = await service.findAll({ type: 'agent' }, 'viewer-2');
    expect(items).toHaveLength(1);
    expect((items[0] as any).installedBy).toBeUndefined();
    expect(JSON.stringify(items[0])).not.toContain('installer@private.test');
    expect(JSON.stringify(items[0])).not.toContain('creator@private.test');
  });

  it('rejects credit purchase atomically when conditional decrement fails (insufficient balance)', async () => {
    agentMetadata.findByMastraIdOrId.mockResolvedValue({
      id: 'ag-paid',
      mastraAgentId: 'paid-agent-1',
      name: 'Pro Analyst',
      isPublished: true,
      price: '$10',
      ownerId: 'seller-1',
    });
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    prisma.user.findUnique.mockResolvedValue({ id: 'buyer-1', tokenBalance: 200 });

    await expect(
      service.purchaseItem('paid-agent-1', { id: 'buyer-1' }, 'credits'),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.marketplacePurchase.create).not.toHaveBeenCalled();
    expect(prisma.invoice.create).not.toHaveBeenCalled();
  });
});

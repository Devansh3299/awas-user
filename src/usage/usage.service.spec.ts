import { UsageService } from './usage.service';

describe('UsageService', () => {
  let service: UsageService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      usageEvent: {
        create: jest.fn().mockResolvedValue({}),
        findMany: jest.fn(),
      },
      automationRun: { findMany: jest.fn().mockResolvedValue([]) },
      workflowRun: { findMany: jest.fn().mockResolvedValue([]) },
      chatMessage: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new UsageService(prisma);
  });

  it('skips legacy fallback tables when usageEvents exist', async () => {
    const now = new Date();
    prisma.usageEvent.findMany.mockResolvedValue([
      {
        createdAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
        entityId: 'agent-1',
        entityName: 'Research Agent',
        totalTokens: 1200,
        latencyMs: 500,
        costUsd: 0.0006,
      },
      {
        createdAt: new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000),
        entityId: 'agent-1',
        entityName: 'Research Agent',
        totalTokens: 800,
        latencyMs: 300,
        costUsd: 0.0004,
      },
    ]);

    const res = await service.getSummary('u-1', '7d');

    expect(res.period).toBe('7d');
    expect(res.summary.runs).toBe(2);
    expect(res.summary.tokens).toBe(2000);
    expect(res.summary.avgLatencyMs).toBe(400);
    expect(res.topAgents[0]).toMatchObject({ entityId: 'agent-1', runs: 2, tokens: 2000 });
    expect(prisma.usageEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(prisma.automationRun.findMany).not.toHaveBeenCalled();
    expect(prisma.workflowRun.findMany).not.toHaveBeenCalled();
    expect(prisma.chatMessage.findMany).not.toHaveBeenCalled();
  });

  it('falls back to historical tables only when usageEvents is empty', async () => {
    prisma.usageEvent.findMany.mockResolvedValue([]);
    prisma.automationRun.findMany.mockResolvedValue([
      {
        automationId: 'auto-1',
        startedAt: new Date(),
        durationMs: 250,
        automation: { name: 'Digest', targetId: 'slack-workflow' },
      },
    ]);

    const res = await service.getSummary('u-1', '30d');
    expect(res.summary.runs).toBe(1);
    expect(res.summary.avgLatencyMs).toBe(250);
    expect(prisma.automationRun.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.workflowRun.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(1);
  });

  it('aligns dailySeries UTC buckets through today and returns null trend when previous period was empty', async () => {
    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10);
    prisma.usageEvent.findMany.mockResolvedValue([
      {
        createdAt: now,
        entityId: 'agent-today',
        entityName: 'Today Agent',
        totalTokens: 500,
        latencyMs: 200,
        costUsd: 0.0003,
      },
    ]);

    const res = await service.getSummary('u-1', '7d');
    expect(res.dailySeries).toHaveLength(7);
    expect(res.dailySeries[6].date).toBe(todayIso);
    expect(res.dailySeries[6].runs).toBe(1);
    expect(res.summary.trends.runs).toBeNull();
    expect(res.totalEntities).toBe(1);
    expect(res.topAgents[0].costUsd).toBe(0.0003);
  });
});

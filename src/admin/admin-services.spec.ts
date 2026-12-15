import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AdminOverviewService } from './admin-overview.service';
import { AdminStaffService } from './admin-staff.service';
import { AdminSupportService } from './admin-support.service';
import { AdminUsersService } from './admin-users.service';
import {
  aggregateAutomationRunOverview,
  aggregateAutomationRunStatsByAutomation,
  queryFailedAutomationRuns,
  queryPagedUserAutomationRuns,
} from './admin-automation-runs.util';
import { DAY_MS } from './admin.constants';

const UID_1 = '507f1f77bcf86cd799439011';
const UID_2 = '507f1f77bcf86cd799439012';
const NOTE_1 = '507f1f77bcf86cd799439099';

function createMockPrisma() {
  return {
    user: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
    },
    organization: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    agent: { findMany: jest.fn().mockResolvedValue([]) },
    workflow: { findMany: jest.fn().mockResolvedValue([]) },
    automation: { findMany: jest.fn().mockResolvedValue([]) },
    automationRun: { findMany: jest.fn().mockResolvedValue([]) },
    workflowRun: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    usageEvent: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    loginEvent: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    itemEvent: { findMany: jest.fn().mockResolvedValue([]) },
    chatThread: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    chatMessage: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    llmConnection: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    toolConnection: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    apiToken: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    adminNote: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      delete: jest.fn(),
    },
    agentUpdateRequest: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    auditLog: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    userSettings: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

describe('Admin services (mocked database)', () => {
  it('AdminStaffService refuses to remove last admin and revokes sessions when clearing role', async () => {
    const prisma = createMockPrisma();
    const authService = { revokeAllSessionsForUser: jest.fn().mockResolvedValue(undefined) } as any;
    const service = new AdminStaffService(prisma as any, authService);

    await expect(service.updateStaffRole('missing@example.com', 'admin')).rejects.toBeInstanceOf(
      NotFoundException,
    );

    const adminRow = {
      id: UID_1,
      email: 'solo@example.com',
      name: 'Solo',
      avatarUrl: null,
      staffRole: 'admin',
      lastLoginAt: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    prisma.user.findUnique.mockResolvedValueOnce(adminRow);
    prisma.user.count.mockResolvedValueOnce(1);
    await expect(service.updateStaffRole('solo@example.com', null)).rejects.toBeInstanceOf(
      ConflictException,
    );

    prisma.user.findUnique.mockResolvedValueOnce(adminRow);
    prisma.user.count.mockResolvedValueOnce(2);
    prisma.user.update.mockResolvedValueOnce({ ...adminRow, staffRole: null });
    const updated = await service.updateStaffRole('solo@example.com', null);
    expect(updated.staffRole).toBeNull();
    expect(authService.revokeAllSessionsForUser).toHaveBeenCalledWith(UID_1);
  });

  it('AdminUsersService excludes sample automation runs and derives real outcomes', async () => {
    const prisma = createMockPrisma();
    const service = new AdminUsersService(prisma as any);
    prisma.user.findUnique.mockResolvedValue({ id: UID_1 });
    const now = new Date();
    prisma.automation.findMany.mockResolvedValue([
      {
        id: 'a1',
        name: 'Lead Enrichment Pipeline',
        status: 'Active',
        trigger: 'Webhook',
        scheduleLabel: 'On Webhook Event',
        targetType: 'workflow',
        targetId: 'wf-1',
        executionMode: 'cloud',
        createdAt: now,
      },
      {
        id: 'a2',
        name: 'Crew Job',
        status: 'Paused',
        trigger: 'Schedule',
        scheduleLabel: 'Daily',
        targetType: 'crewstudio',
        targetId: 'cs-1',
        executionMode: 'cloud',
        createdAt: now,
      },
    ]);
    prisma.automationRun.findMany.mockResolvedValue([
      // Seeded sample row -> ignored
      { automationId: 'a1', status: 'Success', result: { target: 'sample' }, error: null, startedAt: now },
      // Simulated -> failed
      { automationId: 'a1', status: 'Success', result: { simulated: true }, error: null, startedAt: now },
      // Real success
      { automationId: 'a1', status: 'Success', result: { ok: true }, error: null, startedAt: now },
      // Crew Studio -> notExecuted
      { automationId: 'a2', status: 'Success', result: null, error: null, startedAt: now },
    ]);

    const res = await service.getUserAutomations(UID_1);
    expect(res.rows[0].isSample).toBe(true);
    expect(res.rows[0].status).toBe('active');
    expect(res.rows[0].runs).toEqual({ total: 2, success: 1, failed: 1, notExecuted: 0 });
    expect(res.rows[1].isSample).toBe(false);
    expect(res.rows[1].runs).toEqual({ total: 1, success: 0, failed: 0, notExecuted: 1 });
  });

  it('AdminUsersService enforces note ownership and never exposes secrets in connections or CSV', async () => {
    const prisma = createMockPrisma();
    const service = new AdminUsersService(prisma as any);

    await expect(service.getUser('not-an-object-id')).rejects.toBeInstanceOf(BadRequestException);

    prisma.adminNote.findUnique.mockResolvedValueOnce({
      id: NOTE_1,
      userId: UID_1,
      authorId: UID_1,
    });
    await expect(
      service.deleteUserNote(UID_1, NOTE_1, {
        id: UID_2,
        email: 'other@example.com',
        name: null,
        avatarUrl: null,
        staffRole: 'support',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    prisma.adminNote.findUnique.mockResolvedValueOnce({
      id: NOTE_1,
      userId: UID_2,
      authorId: UID_1,
    });
    await expect(
      service.deleteUserNote(UID_1, NOTE_1, {
        id: UID_1,
        email: 'a@example.com',
        name: null,
        avatarUrl: null,
        staffRole: 'admin',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    prisma.user.findUnique.mockResolvedValue({ id: UID_1 });
    prisma.llmConnection.findMany.mockResolvedValue([
      {
        id: 'c1',
        providerId: 'openai',
        name: 'OpenAI',
        modelId: 'gpt-4o',
        isEnabled: true,
        isDefault: true,
        testStatus: 'OK',
        lastTested: null,
        latencyMs: 120,
      },
    ]);
    prisma.toolConnection.findMany.mockResolvedValue([
      {
        id: 't1',
        toolId: 'github',
        name: 'GitHub',
        type: 'Agent App',
        status: 'Configured',
        lastTested: null,
        latencyMs: null,
      },
    ]);
    const conns = await service.getUserConnections(UID_1);
    expect(conns.llm[0].testStatus).toBe('ok');
    expect(conns.tools[0].status).toBe('configured');
    expect(JSON.stringify(conns)).not.toContain('apiKey');
    expect(JSON.stringify(conns)).not.toContain('tokenHash');

    prisma.user.findMany.mockResolvedValueOnce([
      {
        id: UID_1,
        email: 'alice@example.com',
        name: '=HYPERLINK("http://evil")',
        avatarUrl: null,
        jobTitle: null,
        staffRole: null,
        organizationId: null,
        organization: null,
        createdAt: new Date('2026-12-10T00:00:00Z'),
        lastLoginAt: null,
        lastActiveAt: null,
      },
    ]);
    const csv = await service.exportUsersCsv({});
    expect(csv).toContain("'=HYPERLINK");
  });

  it('AdminOverviewService dedupes workflow runs by runId and excludes sample automation runs', async () => {
    const prisma = createMockPrisma();
    const service = new AdminOverviewService(prisma as any);
    const now = new Date();
    prisma.user.count.mockResolvedValue(2);
    prisma.organization.count.mockResolvedValue(1);
    prisma.automation.findMany.mockResolvedValue([
      { id: 'a1', name: 'My Flow', targetType: 'workflow', userId: UID_1 },
      { id: 'a2', name: 'Lead Enrichment Pipeline', targetType: 'workflow', userId: UID_1 },
    ]);
    prisma.workflowRun.findMany.mockResolvedValue([
      { runId: 'r1', workflowId: 'wf-1', workflowName: 'WF', userId: UID_1, status: 'Success', createdAt: now },
      { runId: 'r1', workflowId: 'wf-1', workflowName: 'WF', userId: UID_1, status: 'Success', createdAt: now },
    ]);
    prisma.automationRun.findMany.mockResolvedValue([
      { automationId: 'a1', status: 'Success', result: { target: 'seed' }, error: null, startedAt: now },
      { automationId: 'a1', status: 'Success', result: { ok: true }, error: null, startedAt: now },
    ]);
    prisma.usageEvent.findFirst.mockResolvedValue({ createdAt: new Date(now.getTime() - DAY_MS) });

    const overview = await service.getOverview(7, 'UTC');
    expect(overview.totals.automations.userCreated).toBe(1);
    expect(overview.runs.workflow.total).toBe(1);
    expect(overview.runs.automation.total).toBe(1);
    expect(overview.runs.agent.trackedSince).not.toBeNull();
    expect(overview.signups).toHaveLength(7);
  });

  it('AdminAnalyticsService distinguishes cumulative funnel users vs independent reached', async () => {
    const prisma = createMockPrisma();
    const service = new AdminAnalyticsService(prisma as any);
    const now = new Date();
    prisma.user.findMany.mockResolvedValue([
      { id: UID_1, createdAt: now },
      { id: UID_2, createdAt: now },
    ]);
    // UID_1 installed & ran; UID_2 ran WITHOUT installing (and only has a sample automation)
    prisma.agent.findMany.mockResolvedValue([
      { ownerId: UID_1, isPublished: false, installedBy: [{ userId: UID_1, installedAt: now }] },
    ]);
    prisma.usageEvent.findMany.mockResolvedValue([{ userId: UID_1 }, { userId: UID_2 }]);
    prisma.automation.findMany.mockResolvedValue([
      { id: 'a1', userId: UID_2, name: 'Lead Enrichment Pipeline' },
    ]);

    const funnel = await service.getFunnel(30, 'UTC');
    expect(funnel.steps).toEqual([
      { key: 'signed_up', users: 2, reached: 2 },
      { key: 'installed', users: 1, reached: 1 },
      { key: 'ran', users: 1, reached: 2 },
      { key: 'automated', users: 0, reached: 0 },
      { key: 'published', users: 0, reached: 0 },
    ]);
  });

  it('AdminSupportService truncates errors and excludes not_executed crewstudio runs from failed list', async () => {
    const prisma = createMockPrisma();
    const service = new AdminSupportService(prisma as any);
    const now = new Date();
    prisma.automation.findMany.mockResolvedValue([
      { id: 'a1', name: 'Real', targetType: 'workflow', targetId: 'wf-1', userId: UID_1 },
      { id: 'a2', name: 'Crew', targetType: 'crewstudio', targetId: 'cs-1', userId: UID_1 },
    ]);
    prisma.automationRun.findMany.mockResolvedValue([
      { automationId: 'a1', id: 'ar1', status: 'Success', durationMs: 50, error: 'e'.repeat(400), result: { simulated: true }, startedAt: now },
      { automationId: 'a2', id: 'ar2', status: 'Success', durationMs: 10, error: null, result: null, startedAt: now },
      { automationId: 'a1', id: 'ar3', status: 'Success', durationMs: 10, error: null, result: { target: 'seed' }, startedAt: now },
    ]);
    prisma.user.findMany.mockResolvedValue([{ id: UID_1, name: 'Alice', email: 'a@example.com' }]);

    const res = await service.listFailedRuns({ kind: 'all', days: 7 });
    expect(res.summary).toEqual({ workflow: 0, agent: 0, automation: 1 });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].error).toHaveLength(300);
  });

  it('AdminUsersService excludes built-in mastra items from published counts and resolves non-duplicated activity titles', async () => {
    const prisma = createMockPrisma();
    const service = new AdminUsersService(prisma as any);
    const now = new Date('2026-12-15T10:00:00Z');
    const installDate = new Date('2026-12-10T10:00:00Z');

    prisma.user.findUnique.mockResolvedValue({
      id: UID_1,
      email: 'owner@example.com',
      name: 'Owner',
      avatarUrl: null,
      jobTitle: null,
      bio: null,
      staffRole: 'admin',
      twoFactorEnabled: false,
      createdAt: new Date('2026-07-01T00:00:00Z'),
      updatedAt: now,
      lastLoginAt: null,
      lastActiveAt: null,
      organization: null,
      settings: null,
    });
    prisma.agent.findMany.mockResolvedValue([
      {
        mastraAgentId: 'ENT-06',
        name: 'Entertainment Specialist',
        ownerId: UID_1,
        source: 'mastra',
        isPublished: true,
        installedBy: [],
        createdAt: new Date('2026-11-01T00:00:00Z'),
      },
      {
        mastraAgentId: 'other-agent',
        name: 'Other Agent',
        ownerId: UID_2,
        source: 'repository',
        isPublished: true,
        installedBy: [{ userId: UID_1, installedAt: installDate }],
        createdAt: new Date('2026-11-01T00:00:00Z'),
      },
    ]);
    prisma.workflow.findMany.mockResolvedValue([
      {
        workflowId: 'WF-MKT-02',
        mastraWorkflowId: null,
        name: 'Campaign Planner',
        ownerId: UID_1,
        userId: UID_1,
        source: 'mastra',
        isPublished: true,
        installedBy: [],
        createdAt: new Date('2026-11-01T00:00:00Z'),
      },
    ]);

    const detail = await service.getUser(UID_1);
    expect(detail.counts.agentsCreated).toBe(0);
    expect(detail.counts.agentsPublished).toBe(0);
    expect(detail.counts.workflowsCreated).toBe(0);
    expect(detail.counts.workflowsPublished).toBe(0);
    expect(detail.counts.agentsInstalled).toBe(1);
    expect(detail.user.lastActiveAt).toBe(installDate.toISOString());

    prisma.usageEvent.findMany.mockResolvedValueOnce([
      {
        id: 'u1',
        entityType: 'agent',
        entityId: 'ENT-06',
        entityName: 'ENT-06',
        status: 'Success',
        createdAt: now,
      },
    ]);
    const activity = await service.getUserActivity(UID_1, undefined, 10);
    expect(activity.rows[0].title).toBe('Ran agent');
    expect(activity.rows[0].targetName).toBe('Entertainment Specialist');

    prisma.chatThread.findMany.mockResolvedValueOnce([
      { id: 't1', agentId: 'WF-MKT-02', updatedAt: now },
      { id: 't2', agentId: 'studio-chat-agent', updatedAt: now },
    ]);
    prisma.chatMessage.findMany.mockResolvedValueOnce([]);
    const chats = await service.getUserChats(UID_1);
    const names = chats.byAgent.map((b) => b.agentName).sort();
    expect(names).toEqual(['Campaign Planner', 'Studio Chat']);
  });

  it('aggregateRaw helpers unwrap MongoDB EJSON and never project result payloads', async () => {
    const aggregateRaw = jest.fn();
    const prisma = { automationRun: { aggregateRaw } };

    aggregateRaw.mockResolvedValueOnce([
      {
        daily: [{ _id: { automationId: { $oid: UID_1 }, date: '2026-12-15', outcome: 'failed' }, count: { $numberInt: '12' } }],
        manualActive: [{ _id: { automationId: { $oid: UID_1 }, date: '2026-12-15' } }],
      },
    ]);
    const ov = await aggregateAutomationRunOverview(prisma, {
      since: new Date('2026-12-01T00:00:00Z'),
      tz: 'UTC',
    });
    expect(ov.daily).toEqual([{ automationId: UID_1, date: '2026-12-15', outcome: 'failed', count: 12 }]);
    expect(ov.manualActive).toEqual([{ automationId: UID_1, date: '2026-12-15' }]);

    aggregateRaw.mockResolvedValueOnce([
      {
        _id: { $oid: UID_1 },
        total: 10,
        success: 4,
        failed: 5,
        notExecuted: 1,
        lastRunAt: { $date: '2026-12-15T07:00:00.000Z' },
      },
    ]);
    const stats = await aggregateAutomationRunStatsByAutomation(prisma, {
      automationIds: [UID_1],
      crewStudioIds: [],
    });
    expect(stats.get(UID_1)).toEqual({
      total: 10,
      success: 4,
      failed: 5,
      notExecuted: 1,
      lastRunAt: new Date('2026-12-15T07:00:00.000Z'),
    });

    aggregateRaw.mockResolvedValueOnce([{ total: 77 }]);
    const countOnly = await queryFailedAutomationRuns(prisma, {
      since: new Date('2026-12-01T00:00:00Z'),
      crewStudioIds: [],
      limit: 0,
    });
    expect(countOnly).toEqual({ total: 77, rows: [] });
    const countPipeline = aggregateRaw.mock.calls[2][0].pipeline;
    expect(JSON.stringify(countPipeline)).not.toContain('"$limit":0');

    aggregateRaw.mockResolvedValueOnce([
      {
        meta: [{ total: { $numberLong: '1148' } }],
        rows: [
          {
            _id: { $oid: UID_2 },
            automationId: { $oid: UID_1 },
            durationMs: { $numberInt: '250' },
            startedAt: { $date: '2026-12-15T07:00:00.000Z' },
            error: 'x'.repeat(350),
            outcome: 'failed',
          },
        ],
      },
    ]);
    const paged = await queryPagedUserAutomationRuns(prisma, {
      automationIds: [UID_1],
      crewStudioIds: [],
      skip: 0,
      limit: 25,
    });
    expect(paged.total).toBe(1148);
    expect(paged.rows[0].durationMs).toBe(250);
    expect(paged.rows[0].error).toHaveLength(300);
  });
});

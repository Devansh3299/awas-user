import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { aggregateAutomationRunOverview } from './admin-automation-runs.util';
import {
  buildRangeWindow,
  clampDays,
  formatDayKey,
  isSampleAutomation,
  normalizeLower,
  normalizeRunStatus,
  toIso,
} from './admin.helpers';

@Injectable()
export class AdminOverviewService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverview(daysRaw?: unknown, tzRaw?: unknown) {
    const days = clampDays(daysRaw, 30);
    const window = buildRangeWindow(days, typeof tzRaw === 'string' ? tzRaw : 'UTC');

    const [
      totalUsers,
      totalOrganizations,
      agents,
      workflows,
      automations,
      recentUsers,
      loginEvents,
      userMessages,
      usageEvents,
      firstAgentUsage,
      workflowRuns,
      automationAgg,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.organization.count(),
      this.prisma.agent.findMany({
        select: { mastraAgentId: true, name: true, source: true, isPublished: true },
      }),
      this.prisma.workflow.findMany({
        select: { workflowId: true, mastraWorkflowId: true, name: true, isPublished: true },
      }),
      this.prisma.automation.findMany({
        select: { id: true, name: true, targetType: true, userId: true },
      }),
      this.prisma.user.findMany({
        where: { createdAt: { gte: window.prevQueryFrom } },
        select: { id: true, createdAt: true },
      }),
      this.prisma.loginEvent.findMany({
        where: { createdAt: { gte: window.prevQueryFrom } },
        select: { userId: true, createdAt: true },
      }),
      this.prisma.chatMessage.findMany({
        where: { role: 'user', createdAt: { gte: window.prevQueryFrom } },
        select: { createdAt: true, thread: { select: { userId: true } } },
      }),
      this.prisma.usageEvent.findMany({
        where: { createdAt: { gte: window.prevQueryFrom } },
        select: {
          userId: true,
          entityType: true,
          entityId: true,
          entityName: true,
          provider: true,
          status: true,
          createdAt: true,
        },
      }),
      this.prisma.usageEvent.findFirst({
        where: { entityType: 'agent' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      this.prisma.workflowRun.findMany({
        where: { createdAt: { gte: window.prevQueryFrom } },
        select: {
          runId: true,
          workflowId: true,
          workflowName: true,
          userId: true,
          status: true,
          createdAt: true,
        },
      }),
      aggregateAutomationRunOverview(this.prisma, {
        since: window.prevQueryFrom,
        tz: window.tz,
      }),
    ]);

    const agentNameById = new Map<string, string>();
    let userCreatedAgents = 0;
    let publishedAgents = 0;
    for (const a of agents) {
      agentNameById.set(a.mastraAgentId, a.name);
      if (a.source !== 'mastra') userCreatedAgents++;
      if (a.isPublished) publishedAgents++;
    }

    const workflowNameById = new Map<string, string>();
    let publishedWorkflows = 0;
    for (const w of workflows) {
      workflowNameById.set(w.workflowId, w.name);
      if (w.mastraWorkflowId) workflowNameById.set(w.mastraWorkflowId, w.name);
      if (w.isPublished) publishedWorkflows++;
    }

    const autoById = new Map<string, { targetType: string; userId: string }>();
    let userCreatedAutomations = 0;
    for (const auto of automations) {
      autoById.set(auto.id, { targetType: auto.targetType, userId: auto.userId });
      if (!isSampleAutomation(auto)) userCreatedAutomations++;
    }

    const signupCounts = new Map<string, number>(window.dayKeys.map((k) => [k, 0]));
    const activeByDay = new Map<string, Set<string>>(window.dayKeys.map((k) => [k, new Set()]));
    const currentActive = new Set<string>();
    const prevActive = new Set<string>();

    const recordActive = (userId: string | null | undefined, date: Date) => {
      if (!userId) return;
      const key = formatDayKey(date, window.tz);
      if (window.dayKeySet.has(key)) {
        activeByDay.get(key)?.add(userId);
        currentActive.add(userId);
      } else if (window.prevDayKeySet.has(key)) {
        prevActive.add(userId);
      }
    };

    let newUsers = 0;
    let previousNewUsers = 0;
    for (const u of recentUsers) {
      const key = formatDayKey(u.createdAt, window.tz);
      if (window.dayKeySet.has(key)) {
        signupCounts.set(key, (signupCounts.get(key) ?? 0) + 1);
        newUsers++;
      } else if (window.prevDayKeySet.has(key)) {
        previousNewUsers++;
      }
    }

    for (const ev of loginEvents) recordActive(ev.userId, ev.createdAt);
    for (const msg of userMessages) recordActive(msg.thread?.userId, msg.createdAt);

    const runSeriesMap = new Map<
      string,
      { date: string; agent: number; workflow: number; automation: number }
    >(window.dayKeys.map((date) => [date, { date, agent: 0, workflow: 0, automation: 0 }]));

    let agentRunsTotal = 0;
    let agentRunsFailed = 0;
    const providerCounts = new Map<string, number>();
    const agentAgg = new Map<string, { name: string; runs: number; users: Set<string> }>();

    for (const ev of usageEvents) {
      if (ev.entityType !== 'automation') {
        recordActive(ev.userId, ev.createdAt);
      }
      const key = formatDayKey(ev.createdAt, window.tz);
      if (!window.dayKeySet.has(key)) continue;

      if (ev.provider) {
        const prov = normalizeLower(ev.provider);
        if (prov) providerCounts.set(prov, (providerCounts.get(prov) ?? 0) + 1);
      }

      if (ev.entityType === 'agent') {
        agentRunsTotal++;
        if (normalizeRunStatus(ev.status) === 'failed') agentRunsFailed++;
        const bucket = runSeriesMap.get(key);
        if (bucket) bucket.agent++;

        const existing = agentAgg.get(ev.entityId) ?? {
          name: agentNameById.get(ev.entityId) || ev.entityName || ev.entityId,
          runs: 0,
          users: new Set<string>(),
        };
        existing.runs++;
        existing.users.add(ev.userId);
        agentAgg.set(ev.entityId, existing);
      }
    }

    // Deduplicate workflow runs by runId and bucket by createdAt
    const seenWorkflowRunIds = new Set<string>();
    let workflowRunsTotal = 0;
    let workflowRunsFailed = 0;
    const workflowAgg = new Map<string, { name: string; runs: number; users: Set<string> }>();

    for (const run of workflowRuns) {
      if (run.runId) {
        if (seenWorkflowRunIds.has(run.runId)) continue;
        seenWorkflowRunIds.add(run.runId);
      }
      recordActive(run.userId, run.createdAt);
      const key = formatDayKey(run.createdAt, window.tz);
      if (!window.dayKeySet.has(key)) continue;

      workflowRunsTotal++;
      if (normalizeRunStatus(run.status) === 'failed') workflowRunsFailed++;
      const bucket = runSeriesMap.get(key);
      if (bucket) bucket.workflow++;

      const existing = workflowAgg.get(run.workflowId) ?? {
        name: workflowNameById.get(run.workflowId) || run.workflowName || run.workflowId,
        runs: 0,
        users: new Set<string>(),
      };
      existing.runs++;
      existing.users.add(run.userId);
      workflowAgg.set(run.workflowId, existing);
    }

    let automationRunsTotal = 0;
    let automationRunsFailed = 0;
    let automationRunsNotExecuted = 0;

    for (const row of automationAgg.manualActive) {
      const auto = autoById.get(row.automationId);
      if (!auto?.userId) continue;
      if (window.dayKeySet.has(row.date)) {
        activeByDay.get(row.date)?.add(auto.userId);
        currentActive.add(auto.userId);
      } else if (window.prevDayKeySet.has(row.date)) {
        prevActive.add(auto.userId);
      }
    }

    for (const row of automationAgg.daily) {
      if (!window.dayKeySet.has(row.date)) continue;
      const auto = autoById.get(row.automationId);
      const outcome = auto?.targetType === 'crewstudio' ? 'not_executed' : row.outcome;
      automationRunsTotal += row.count;
      if (outcome === 'failed') automationRunsFailed += row.count;
      if (outcome === 'not_executed') automationRunsNotExecuted += row.count;
      const bucket = runSeriesMap.get(row.date);
      if (bucket) bucket.automation += row.count;
    }

    return {
      range: {
        from: window.from.toISOString(),
        to: window.to.toISOString(),
        days: window.days,
        tz: window.tz,
      },
      totals: {
        users: totalUsers,
        organizations: totalOrganizations,
        agents: {
          total: agents.length,
          userCreated: userCreatedAgents,
          published: publishedAgents,
        },
        workflows: {
          total: workflows.length,
          published: publishedWorkflows,
        },
        automations: {
          userCreated: userCreatedAutomations,
        },
      },
      period: {
        newUsers,
        activeUsers: currentActive.size,
        previousNewUsers,
        previousActiveUsers: prevActive.size,
      },
      signups: window.dayKeys.map((date) => ({ date, count: signupCounts.get(date) ?? 0 })),
      activeUsers: window.dayKeys.map((date) => ({
        date,
        count: activeByDay.get(date)?.size ?? 0,
      })),
      runs: {
        series: window.dayKeys.map((date) => runSeriesMap.get(date)!),
        agent: {
          total: agentRunsTotal,
          failed: agentRunsFailed,
          trackedSince: toIso(firstAgentUsage?.createdAt),
        },
        workflow: {
          total: workflowRunsTotal,
          failed: workflowRunsFailed,
        },
        automation: {
          total: automationRunsTotal,
          failed: automationRunsFailed,
          notExecuted: automationRunsNotExecuted,
        },
      },
      providers: Array.from(providerCounts.entries())
        .map(([provider, runs]) => ({ provider, runs }))
        .sort((a, b) => b.runs - a.runs),
      topAgents: Array.from(agentAgg.entries())
        .map(([agentId, agg]) => ({
          agentId,
          name: agg.name,
          runs: agg.runs,
          users: agg.users.size,
        }))
        .sort((a, b) => b.runs - a.runs)
        .slice(0, 10),
      topWorkflows: Array.from(workflowAgg.entries())
        .map(([workflowId, agg]) => ({
          workflowId,
          name: agg.name,
          runs: agg.runs,
          users: agg.users.size,
        }))
        .sort((a, b) => b.runs - a.runs)
        .slice(0, 10),
    };
  }
}

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  getCachedEntityNameMap,
  queryManualAutomationRunDates,
} from './admin-automation-runs.util';
import { DAY_MS } from './admin.constants';
import {
  buildRangeWindow,
  clampDays,
  clampWeeks,
  dayKeyDiffDays,
  formatDayKey,
  getMondayKey,
  isSampleAutomation,
  normalizeLower,
  sanitizeTimeZone,
} from './admin.helpers';

@Injectable()
export class AdminAnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async getFunnel(daysRaw?: unknown, tzRaw?: unknown) {
    const days = clampDays(daysRaw, 30);
    const window = buildRangeWindow(days, typeof tzRaw === 'string' ? tzRaw : 'UTC');

    const candidateUsers = await this.prisma.user.findMany({
      where: { createdAt: { gte: window.queryFrom } },
      select: { id: true, createdAt: true },
    });
    const cohortIds = candidateUsers
      .filter((u) => window.dayKeySet.has(formatDayKey(u.createdAt, window.tz)))
      .map((u) => u.id);
    const cohortSet = new Set(cohortIds);

    if (cohortIds.length === 0) {
      return {
        range: { from: window.from.toISOString(), to: window.to.toISOString(), days: window.days },
        steps: [
          { key: 'signed_up', users: 0, reached: 0 },
          { key: 'installed', users: 0, reached: 0 },
          { key: 'ran', users: 0, reached: 0 },
          { key: 'automated', users: 0, reached: 0 },
          { key: 'published', users: 0, reached: 0 },
        ],
      };
    }

    const [agents, workflows, itemEvents, usageEvents, workflowRuns, automations] =
      await Promise.all([
        this.prisma.agent.findMany({
          select: { ownerId: true, source: true, isPublished: true, installedBy: true },
        }),
        this.prisma.workflow.findMany({
          select: { ownerId: true, userId: true, source: true, isPublished: true, installedBy: true },
        }),
        this.prisma.itemEvent.findMany({
          where: { userId: { in: cohortIds } },
          select: { userId: true, action: true },
        }),
        this.prisma.usageEvent.findMany({
          where: { userId: { in: cohortIds }, entityType: { not: 'automation' } },
          select: { userId: true },
        }),
        this.prisma.workflowRun.findMany({
          where: { userId: { in: cohortIds } },
          select: { userId: true },
        }),
        this.prisma.automation.findMany({
          where: { userId: { in: cohortIds } },
          select: { id: true, userId: true, name: true },
        }),
      ]);

    const installed = new Set<string>();
    const ran = new Set<string>();
    const automated = new Set<string>();
    const published = new Set<string>();

    for (const a of agents) {
      if (a.isPublished && a.source !== 'mastra' && a.ownerId && cohortSet.has(a.ownerId)) {
        published.add(a.ownerId);
      }
      for (const rec of Array.isArray(a.installedBy) ? a.installedBy : []) {
        const uid = String(rec.userId);
        if (cohortSet.has(uid)) installed.add(uid);
      }
    }
    for (const w of workflows) {
      const ownerId = w.ownerId || (w.source !== 'mastra' ? w.userId : null);
      if (w.isPublished && w.source !== 'mastra' && ownerId && cohortSet.has(ownerId)) {
        published.add(ownerId);
      }
      for (const rec of Array.isArray(w.installedBy) ? w.installedBy : []) {
        const uid = String(rec.userId);
        if (cohortSet.has(uid)) installed.add(uid);
      }
    }
    for (const ev of itemEvents) {
      if (ev.action === 'install') installed.add(ev.userId);
      if (ev.action === 'publish') published.add(ev.userId);
    }
    for (const ev of usageEvents) ran.add(ev.userId);
    for (const r of workflowRuns) ran.add(r.userId);

    const realAutoIds: string[] = [];
    const autoUserMap = new Map<string, string>();
    for (const auto of automations) {
      autoUserMap.set(auto.id, auto.userId);
      if (!isSampleAutomation(auto)) {
        automated.add(auto.userId);
        realAutoIds.push(auto.id);
      }
    }
    if (realAutoIds.length > 0) {
      const autoRuns = await queryManualAutomationRunDates(this.prisma, {
        automationIds: realAutoIds,
      });
      for (const r of autoRuns) {
        const uid = autoUserMap.get(r.automationId);
        if (uid) ran.add(uid);
      }
    }

    const stepSets = [cohortSet, installed, ran, automated, published];
    const keys = ['signed_up', 'installed', 'ran', 'automated', 'published'] as const;
    let cumulative = new Set(cohortSet);
    const steps = keys.map((key, idx) => {
      const reachedSet = stepSets[idx];
      if (idx > 0) {
        cumulative = new Set([...cumulative].filter((uid) => reachedSet.has(uid)));
      }
      return {
        key,
        users: cumulative.size,
        reached: reachedSet.size,
      };
    });

    return {
      range: { from: window.from.toISOString(), to: window.to.toISOString(), days: window.days },
      steps,
    };
  }

  async getRetention(weeksRaw?: unknown, tzRaw?: unknown) {
    const weeks = clampWeeks(weeksRaw, 12);
    const tz = sanitizeTimeZone(tzRaw);
    const now = new Date();
    const currentMonday = getMondayKey(now, tz);
    const [cy, cm, cd] = currentMonday.split('-').map(Number);
    const currentMondayUtc = Date.UTC(cy, cm - 1, cd);

    const cohortMondays: string[] = [];
    for (let i = weeks - 1; i >= 0; i--) {
      cohortMondays.push(new Date(currentMondayUtc - i * 7 * DAY_MS).toISOString().slice(0, 10));
    }
    const cohortIndexByMonday = new Map(cohortMondays.map((m, idx) => [m, idx]));
    const queryFrom = new Date(currentMondayUtc - (weeks * 7 + 2) * DAY_MS);

    const users = await this.prisma.user.findMany({
      where: { createdAt: { gte: queryFrom } },
      select: { id: true, createdAt: true },
    });

    const userCohort = new Map<string, string>();
    const cohortMembers = new Map<string, Set<string>>(cohortMondays.map((m) => [m, new Set()]));
    for (const u of users) {
      const mon = getMondayKey(u.createdAt, tz);
      if (cohortMembers.has(mon)) {
        userCohort.set(u.id, mon);
        cohortMembers.get(mon)!.add(u.id);
      }
    }

    const trackedIds = Array.from(userCohort.keys());
    const activeByWeek = new Map<string, Set<string>>();
    const markActive = (userId: string | null | undefined, at: Date) => {
      if (!userId || !userCohort.has(userId)) return;
      const mon = getMondayKey(at, tz);
      if (!cohortIndexByMonday.has(mon)) return;
      let set = activeByWeek.get(userId);
      if (!set) {
        set = new Set();
        activeByWeek.set(userId, set);
      }
      set.add(mon);
    };

    if (trackedIds.length > 0) {
      const [logins, usageEvents, workflowRuns, userMessages, automations] = await Promise.all([
        this.prisma.loginEvent.findMany({
          where: { userId: { in: trackedIds }, createdAt: { gte: queryFrom } },
          select: { userId: true, createdAt: true },
        }),
        this.prisma.usageEvent.findMany({
          where: {
            userId: { in: trackedIds },
            entityType: { not: 'automation' },
            createdAt: { gte: queryFrom },
          },
          select: { userId: true, createdAt: true },
        }),
        this.prisma.workflowRun.findMany({
          where: { userId: { in: trackedIds }, createdAt: { gte: queryFrom } },
          select: { userId: true, createdAt: true },
        }),
        this.prisma.chatMessage.findMany({
          where: {
            role: 'user',
            createdAt: { gte: queryFrom },
            thread: { userId: { in: trackedIds } },
          },
          select: { createdAt: true, thread: { select: { userId: true } } },
        }),
        this.prisma.automation.findMany({
          where: { userId: { in: trackedIds } },
          select: { id: true, userId: true },
        }),
      ]);

      for (const l of logins) markActive(l.userId, l.createdAt);
      for (const e of usageEvents) markActive(e.userId, e.createdAt);
      for (const r of workflowRuns) markActive(r.userId, r.createdAt);
      for (const m of userMessages) markActive(m.thread?.userId, m.createdAt);

      if (automations.length > 0) {
        const autoUser = new Map(automations.map((a) => [a.id, a.userId]));
        const autoRuns = await queryManualAutomationRunDates(this.prisma, {
          automationIds: Array.from(autoUser.keys()),
          since: queryFrom,
        });
        for (const r of autoRuns) {
          markActive(autoUser.get(r.automationId), r.startedAt);
        }
      }
    }

    const cohorts = cohortMondays.map((week, idx) => {
      const members = cohortMembers.get(week)!;
      const maxOffset = weeks - 1 - idx;
      const retained: number[] = Array(maxOffset + 1).fill(0);
      for (const uid of members) {
        const userWeeks = activeByWeek.get(uid);
        if (!userWeeks) continue;
        for (const activeMon of userWeeks) {
          const offset = Math.round(dayKeyDiffDays(activeMon, week) / 7);
          if (offset >= 0 && offset <= maxOffset) {
            retained[offset]++;
          }
        }
      }
      return {
        week,
        size: members.size,
        retained,
      };
    });

    return { weeks, cohorts };
  }

  async getAdoption() {
    const [
      users,
      settings,
      chatThreads,
      agents,
      workflows,
      workflowRuns,
      usageEvents,
      automations,
      llmConnections,
      toolConnections,
      apiTokens,
    ] = await Promise.all([
      this.prisma.user.findMany({ select: { id: true, twoFactorEnabled: true } }),
      this.prisma.userSettings.findMany({
        select: { userId: true, defaultExecutionMode: true, language: true },
      }),
      this.prisma.chatThread.findMany({ select: { userId: true } }),
      this.prisma.agent.findMany({
        select: { ownerId: true, source: true, isPublished: true, installedBy: true },
      }),
      this.prisma.workflow.findMany({
        select: { ownerId: true, userId: true, source: true, isPublished: true, installedBy: true },
      }),
      this.prisma.workflowRun.findMany({ select: { userId: true } }),
      this.prisma.usageEvent.findMany({
        select: { userId: true, entityType: true, modelId: true },
      }),
      this.prisma.automation.findMany({ select: { userId: true, name: true } }),
      this.prisma.llmConnection.findMany({
        select: { userId: true, providerId: true, testStatus: true },
      }),
      this.prisma.toolConnection.findMany({ select: { userId: true, toolId: true } }),
      this.prisma.apiToken.findMany({ select: { userId: true } }),
    ]);

    const chatUsers = new Set(chatThreads.map((t) => t.userId));
    const installedUsers = new Set<string>();
    const createdAgentUsers = new Set<string>();
    const createdWorkflowUsers = new Set<string>();
    const publishedUsers = new Set<string>();

    for (const a of agents) {
      if (a.ownerId && a.source !== 'mastra') {
        createdAgentUsers.add(a.ownerId);
        if (a.isPublished) publishedUsers.add(a.ownerId);
      }
      for (const rec of Array.isArray(a.installedBy) ? a.installedBy : []) {
        installedUsers.add(String(rec.userId));
      }
    }
    for (const w of workflows) {
      const ownerId = w.ownerId || (w.source !== 'mastra' ? w.userId : null);
      if (ownerId && w.source !== 'mastra') {
        createdWorkflowUsers.add(ownerId);
        if (w.isPublished) publishedUsers.add(ownerId);
      }
      for (const rec of Array.isArray(w.installedBy) ? w.installedBy : []) {
        installedUsers.add(String(rec.userId));
      }
    }

    const ranWorkflowUsers = new Set(workflowRuns.map((r) => r.userId));
    const ranAgentUsers = new Set<string>();
    const modelCounts = new Map<string, number>();
    for (const ev of usageEvents) {
      if (ev.entityType === 'agent') ranAgentUsers.add(ev.userId);
      if (ev.modelId && ev.modelId.trim()) {
        const mid = ev.modelId.trim();
        modelCounts.set(mid, (modelCounts.get(mid) ?? 0) + 1);
      }
    }

    const autoUsers = new Set<string>();
    for (const auto of automations) {
      if (!isSampleAutomation(auto)) autoUsers.add(auto.userId);
    }

    const providerUsers = new Set<string>();
    const providerAgg = new Map<
      string,
      { users: Set<string>; healthy: number; failing: number }
    >();
    for (const conn of llmConnections) {
      providerUsers.add(conn.userId);
      const pid = normalizeLower(conn.providerId) || conn.providerId;
      const entry = providerAgg.get(pid) ?? { users: new Set(), healthy: 0, failing: 0 };
      entry.users.add(conn.userId);
      const status = normalizeLower(conn.testStatus);
      if (status === 'ok') entry.healthy++;
      else if (status === 'error') entry.failing++;
      providerAgg.set(pid, entry);
    }

    const toolUsers = new Set<string>();
    const toolAgg = new Map<string, Set<string>>();
    for (const conn of toolConnections) {
      toolUsers.add(conn.userId);
      const tid = normalizeLower(conn.toolId) || conn.toolId;
      let set = toolAgg.get(tid);
      if (!set) {
        set = new Set();
        toolAgg.set(tid, set);
      }
      set.add(conn.userId);
    }

    const apiTokenUsers = new Set(apiTokens.map((t) => t.userId));
    const twoFactorUsers = new Set(users.filter((u) => u.twoFactorEnabled === true).map((u) => u.id));

    const modeCounts = new Map<string, number>();
    const languageCounts = new Map<string, number>();
    for (const s of settings) {
      if (s.defaultExecutionMode) {
        const mode = s.defaultExecutionMode.trim().toLowerCase();
        modeCounts.set(mode, (modeCounts.get(mode) ?? 0) + 1);
      }
      if (s.language && s.language.trim()) {
        const lang = s.language.trim();
        languageCounts.set(lang, (languageCounts.get(lang) ?? 0) + 1);
      }
    }

    return {
      totalUsers: users.length,
      features: [
        { key: 'chat', users: chatUsers.size },
        { key: 'installed_item', users: installedUsers.size },
        { key: 'created_agent', users: createdAgentUsers.size },
        { key: 'created_workflow', users: createdWorkflowUsers.size },
        { key: 'ran_workflow', users: ranWorkflowUsers.size },
        { key: 'ran_agent', users: ranAgentUsers.size },
        { key: 'created_automation', users: autoUsers.size },
        { key: 'published_item', users: publishedUsers.size },
        { key: 'connected_provider', users: providerUsers.size },
        { key: 'connected_tool', users: toolUsers.size },
        { key: 'api_token', users: apiTokenUsers.size },
        { key: 'two_factor', users: twoFactorUsers.size },
      ],
      executionModes: Array.from(modeCounts.entries())
        .map(([mode, count]) => ({ mode, users: count }))
        .sort((a, b) => b.users - a.users),
      providers: Array.from(providerAgg.entries())
        .map(([providerId, agg]) => ({
          providerId,
          users: agg.users.size,
          healthy: agg.healthy,
          failing: agg.failing,
        }))
        .sort((a, b) => b.users - a.users),
      tools: Array.from(toolAgg.entries())
        .map(([toolId, set]) => ({ toolId, users: set.size }))
        .sort((a, b) => b.users - a.users),
      languages: Array.from(languageCounts.entries())
        .map(([language, count]) => ({ language, users: count }))
        .sort((a, b) => b.users - a.users),
      models: Array.from(modelCounts.entries())
        .map(([modelId, runs]) => ({ modelId, runs }))
        .sort((a, b) => b.runs - a.runs)
        .slice(0, 20),
    };
  }

  async getQuality(daysRaw?: unknown, tzRaw?: unknown) {
    const days = clampDays(daysRaw, 30);
    const window = buildRangeWindow(days, typeof tzRaw === 'string' ? tzRaw : 'UTC');

    const [messages, agentNameById] = await Promise.all([
      this.prisma.chatMessage.findMany({
        where: { role: 'assistant', createdAt: { gte: window.queryFrom } },
        select: {
          feedback: true,
          createdAt: true,
          thread: { select: { agentId: true } },
        },
      }),
      getCachedEntityNameMap(this.prisma),
    ]);
    const seriesMap = new Map(
      window.dayKeys.map((date) => [date, { date, positive: 0, negative: 0 }]),
    );
    const byAgentMap = new Map<
      string,
      { agentId: string; agentName: string; positive: number; negative: number }
    >();

    let assistantMessages = 0;
    let positive = 0;
    let negative = 0;

    for (const msg of messages) {
      const key = formatDayKey(msg.createdAt, window.tz);
      if (!window.dayKeySet.has(key)) continue;
      assistantMessages++;

      const fb = normalizeLower(msg.feedback);
      if (fb !== 'positive' && fb !== 'negative') continue;
      if (fb === 'positive') positive++;
      else negative++;

      const bucket = seriesMap.get(key);
      if (bucket) bucket[fb]++;

      const agentId = msg.thread?.agentId || 'unknown';
      const existing = byAgentMap.get(agentId) ?? {
        agentId,
        agentName: agentNameById.get(agentId) || (agentId === 'unknown' ? 'General' : agentId),
        positive: 0,
        negative: 0,
      };
      existing[fb]++;
      byAgentMap.set(agentId, existing);
    }

    return {
      totals: {
        assistantMessages,
        rated: positive + negative,
        positive,
        negative,
      },
      series: window.dayKeys.map((date) => seriesMap.get(date)!),
      byAgent: Array.from(byAgentMap.values()).sort(
        (a, b) => b.positive + b.negative - (a.positive + a.negative),
      ),
    };
  }
}

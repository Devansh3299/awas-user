import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DAY_MS } from './admin.constants';
import {
  buildRangeWindow,
  clampDays,
  compareNullable,
  formatDayKey,
  normalizeRunStatus,
  paginateArray,
  parsePagination,
  parseSortOrder,
  toIso,
} from './admin.helpers';

export interface CatalogOwner {
  id: string;
  name: string | null;
  email: string;
}

@Injectable()
export class AdminCatalogService {
  constructor(private readonly prisma: PrismaService) {}

  async listCatalogAgents(query: Record<string, any>) {
    const days = clampDays(query.days, 30);
    const since = new Date(Date.now() - days * DAY_MS);
    const { page, pageSize } = parsePagination(query.page, query.pageSize, 25);
    const order = parseSortOrder(query.order, 'desc');
    const sort = typeof query.sort === 'string' ? query.sort : 'installs';
    const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
    const publishedFilter =
      query.published === 'true' ? true : query.published === 'false' ? false : null;
    const sourceFilter =
      typeof query.source === 'string' && query.source.trim()
        ? query.source.trim().toLowerCase()
        : null;

    const [agents, usageEvents, chatThreads] = await Promise.all([
      this.prisma.agent.findMany({
        select: {
          id: true,
          mastraAgentId: true,
          name: true,
          category: true,
          source: true,
          ownerId: true,
          ownerUser: { select: { id: true, name: true, email: true } },
          isPublished: true,
          publishedAt: true,
          installedBy: true,
          createdAt: true,
        },
      }),
      this.prisma.usageEvent.findMany({
        where: { entityType: 'agent', createdAt: { gte: since } },
        select: { entityId: true, userId: true, status: true },
      }),
      this.prisma.chatThread.findMany({
        where: { agentId: { not: null } },
        select: { agentId: true },
      }),
    ]);

    const runAgg = new Map<string, { runs: number; failed: number; users: Set<string> }>();
    for (const ev of usageEvents) {
      const entry = runAgg.get(ev.entityId) ?? { runs: 0, failed: 0, users: new Set() };
      entry.runs++;
      if (normalizeRunStatus(ev.status) === 'failed') entry.failed++;
      entry.users.add(ev.userId);
      runAgg.set(ev.entityId, entry);
    }

    const threadCounts = new Map<string, number>();
    for (const t of chatThreads) {
      if (!t.agentId) continue;
      threadCounts.set(t.agentId, (threadCounts.get(t.agentId) ?? 0) + 1);
    }

    let rows = agents.map((a) => {
      const agg = runAgg.get(a.mastraAgentId);
      const owner: CatalogOwner | null = a.ownerUser
        ? { id: a.ownerUser.id, name: a.ownerUser.name ?? null, email: a.ownerUser.email }
        : null;
      return {
        id: a.id,
        agentId: a.mastraAgentId,
        name: a.name,
        category: a.category ?? null,
        source: a.source,
        owner,
        isPublished: a.isPublished,
        publishedAt: toIso(a.publishedAt),
        installs: Array.isArray(a.installedBy) ? a.installedBy.length : 0,
        runs: agg?.runs ?? 0,
        uniqueUsers: agg?.users.size ?? 0,
        failed: agg?.failed ?? 0,
        chatThreads: threadCounts.get(a.mastraAgentId) ?? 0,
        createdAt: a.createdAt.toISOString(),
        _createdAt: a.createdAt,
      };
    });

    if (publishedFilter !== null) rows = rows.filter((r) => r.isPublished === publishedFilter);
    if (sourceFilter) rows = rows.filter((r) => (r.source || '').toLowerCase() === sourceFilter);
    if (search) {
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(search) ||
          r.agentId.toLowerCase().includes(search) ||
          (r.category || '').toLowerCase().includes(search) ||
          (r.owner?.email || '').toLowerCase().includes(search) ||
          (r.owner?.name || '').toLowerCase().includes(search),
      );
    }

    rows.sort((a, b) => {
      switch (sort) {
        case 'runs':
          return compareNullable(a.runs, b.runs, order);
        case 'uniqueUsers':
          return compareNullable(a.uniqueUsers, b.uniqueUsers, order);
        case 'name':
          return compareNullable(a.name, b.name, order);
        case 'createdAt':
          return compareNullable(a._createdAt, b._createdAt, order);
        case 'installs':
        default:
          return compareNullable(a.installs, b.installs, order);
      }
    });

    const clean = rows.map(({ _createdAt, ...rest }) => rest);
    return paginateArray(clean, page, pageSize);
  }

  async listCatalogWorkflows(query: Record<string, any>) {
    const days = clampDays(query.days, 30);
    const since = new Date(Date.now() - days * DAY_MS);
    const { page, pageSize } = parsePagination(query.page, query.pageSize, 25);
    const order = parseSortOrder(query.order, 'desc');
    const sort = typeof query.sort === 'string' ? query.sort : 'installs';
    const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
    const publishedFilter =
      query.published === 'true' ? true : query.published === 'false' ? false : null;

    const [workflows, workflowRuns] = await Promise.all([
      this.prisma.workflow.findMany({
        select: {
          id: true,
          workflowId: true,
          mastraWorkflowId: true,
          name: true,
          category: true,
          source: true,
          ownerId: true,
          userId: true,
          user: { select: { id: true, name: true, email: true } },
          isPublished: true,
          publishedAt: true,
          installedBy: true,
          createdAt: true,
        },
      }),
      this.prisma.workflowRun.findMany({
        where: { createdAt: { gte: since } },
        select: { runId: true, workflowId: true, userId: true, status: true },
      }),
    ]);

    const seenRunIds = new Set<string>();
    const runAgg = new Map<string, { runs: number; failed: number; users: Set<string> }>();
    for (const run of workflowRuns) {
      if (run.runId) {
        if (seenRunIds.has(run.runId)) continue;
        seenRunIds.add(run.runId);
      }
      const entry = runAgg.get(run.workflowId) ?? { runs: 0, failed: 0, users: new Set() };
      entry.runs++;
      if (normalizeRunStatus(run.status) === 'failed') entry.failed++;
      entry.users.add(run.userId);
      runAgg.set(run.workflowId, entry);
    }

    let rows = workflows.map((w) => {
      const primary = runAgg.get(w.workflowId);
      const alias =
        w.mastraWorkflowId && w.mastraWorkflowId !== w.workflowId
          ? runAgg.get(w.mastraWorkflowId)
          : undefined;
      const runs = (primary?.runs ?? 0) + (alias?.runs ?? 0);
      const failed = (primary?.failed ?? 0) + (alias?.failed ?? 0);
      const users = new Set<string>([...(primary?.users ?? []), ...(alias?.users ?? [])]);
      const owner: CatalogOwner | null =
        w.source === 'mastra' && !w.ownerId
          ? null
          : w.user
            ? { id: w.user.id, name: w.user.name ?? null, email: w.user.email }
            : null;
      return {
        id: w.id,
        workflowId: w.workflowId,
        name: w.name,
        category: w.category ?? null,
        source: w.source,
        owner,
        isPublished: w.isPublished,
        publishedAt: toIso(w.publishedAt),
        installs: Array.isArray(w.installedBy) ? w.installedBy.length : 0,
        runs,
        uniqueUsers: users.size,
        failed,
        createdAt: w.createdAt.toISOString(),
        _createdAt: w.createdAt,
      };
    });

    if (publishedFilter !== null) rows = rows.filter((r) => r.isPublished === publishedFilter);
    if (search) {
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(search) ||
          r.workflowId.toLowerCase().includes(search) ||
          (r.category || '').toLowerCase().includes(search) ||
          (r.owner?.email || '').toLowerCase().includes(search) ||
          (r.owner?.name || '').toLowerCase().includes(search),
      );
    }

    rows.sort((a, b) => {
      switch (sort) {
        case 'runs':
          return compareNullable(a.runs, b.runs, order);
        case 'uniqueUsers':
          return compareNullable(a.uniqueUsers, b.uniqueUsers, order);
        case 'name':
          return compareNullable(a.name, b.name, order);
        case 'createdAt':
          return compareNullable(a._createdAt, b._createdAt, order);
        case 'installs':
        default:
          return compareNullable(a.installs, b.installs, order);
      }
    });

    const clean = rows.map(({ _createdAt, ...rest }) => rest);
    return paginateArray(clean, page, pageSize);
  }

  async getMarketplacePerformance(daysRaw?: unknown, tzRaw?: unknown) {
    const days = clampDays(daysRaw, 30);
    const window = buildRangeWindow(days, typeof tzRaw === 'string' ? tzRaw : 'UTC');

    const [agents, workflows, agentUsage, workflowRuns, installEvents] = await Promise.all([
      this.prisma.agent.findMany({
        select: {
          mastraAgentId: true,
          name: true,
          isPublished: true,
          publishedAt: true,
          installedBy: true,
          ownerId: true,
          ownerUser: { select: { id: true, name: true, email: true } },
        },
      }),
      this.prisma.workflow.findMany({
        select: {
          workflowId: true,
          mastraWorkflowId: true,
          name: true,
          source: true,
          isPublished: true,
          publishedAt: true,
          installedBy: true,
          ownerId: true,
          user: { select: { id: true, name: true, email: true } },
        },
      }),
      this.prisma.usageEvent.findMany({
        where: { entityType: 'agent', createdAt: { gte: window.queryFrom } },
        select: { entityId: true, createdAt: true },
      }),
      this.prisma.workflowRun.findMany({
        where: { createdAt: { gte: window.queryFrom } },
        select: { runId: true, workflowId: true, createdAt: true },
      }),
      this.prisma.itemEvent.findMany({
        where: { action: 'install', createdAt: { gte: window.queryFrom } },
        select: { itemType: true, itemId: true, userId: true, createdAt: true },
      }),
    ]);

    const publishedSeriesMap = new Map<string, number>(window.dayKeys.map((k) => [k, 0]));
    const installsSeriesMap = new Map<string, number>(window.dayKeys.map((k) => [k, 0]));
    const seenInstallKeys = new Set<string>();

    const recordInstallDate = (type: string, itemId: string, userId: string, at: Date) => {
      const key = formatDayKey(at, window.tz);
      if (!window.dayKeySet.has(key)) return;
      const dedupe = `${type}:${itemId}:${userId}:${key}`;
      if (seenInstallKeys.has(dedupe)) return;
      seenInstallKeys.add(dedupe);
      installsSeriesMap.set(key, (installsSeriesMap.get(key) ?? 0) + 1);
    };

    for (const ev of installEvents) {
      recordInstallDate(ev.itemType, ev.itemId, ev.userId, ev.createdAt);
    }

    const agentRunsCount = new Map<string, number>();
    for (const ev of agentUsage) {
      if (!window.dayKeySet.has(formatDayKey(ev.createdAt, window.tz))) continue;
      agentRunsCount.set(ev.entityId, (agentRunsCount.get(ev.entityId) ?? 0) + 1);
    }

    const wfRunsCount = new Map<string, number>();
    const seenWfRuns = new Set<string>();
    for (const r of workflowRuns) {
      if (r.runId) {
        if (seenWfRuns.has(r.runId)) continue;
        seenWfRuns.add(r.runId);
      }
      if (!window.dayKeySet.has(formatDayKey(r.createdAt, window.tz))) continue;
      wfRunsCount.set(r.workflowId, (wfRunsCount.get(r.workflowId) ?? 0) + 1);
    }

    let publishedAgents = 0;
    let publishedWorkflows = 0;
    let totalInstalls = 0;
    const creatorsMap = new Map<
      string,
      { userId: string; name: string | null; email: string; items: number; installs: number }
    >();
    const topItems: Array<{
      type: 'agent' | 'workflow';
      itemId: string;
      name: string;
      owner: CatalogOwner | null;
      installs: number;
      runs: number;
      publishedAt: string | null;
    }> = [];

    for (const a of agents) {
      const installed = Array.isArray(a.installedBy) ? a.installedBy : [];
      for (const rec of installed) {
        if (rec.installedAt) {
          recordInstallDate('agent', a.mastraAgentId, String(rec.userId), new Date(rec.installedAt));
        }
      }
      if (!a.isPublished) continue;
      publishedAgents++;
      totalInstalls += installed.length;
      if (a.publishedAt) {
        const key = formatDayKey(a.publishedAt, window.tz);
        if (window.dayKeySet.has(key)) {
          publishedSeriesMap.set(key, (publishedSeriesMap.get(key) ?? 0) + 1);
        }
      }
      const owner: CatalogOwner | null = a.ownerUser
        ? { id: a.ownerUser.id, name: a.ownerUser.name ?? null, email: a.ownerUser.email }
        : null;
      if (owner) {
        const c = creatorsMap.get(owner.id) ?? {
          userId: owner.id,
          name: owner.name,
          email: owner.email,
          items: 0,
          installs: 0,
        };
        c.items++;
        c.installs += installed.length;
        creatorsMap.set(owner.id, c);
      }
      topItems.push({
        type: 'agent',
        itemId: a.mastraAgentId,
        name: a.name,
        owner,
        installs: installed.length,
        runs: agentRunsCount.get(a.mastraAgentId) ?? 0,
        publishedAt: toIso(a.publishedAt),
      });
    }

    for (const w of workflows) {
      const installed = Array.isArray(w.installedBy) ? w.installedBy : [];
      for (const rec of installed) {
        if (rec.installedAt) {
          recordInstallDate('workflow', w.workflowId, String(rec.userId), new Date(rec.installedAt));
        }
      }
      if (!w.isPublished) continue;
      publishedWorkflows++;
      totalInstalls += installed.length;
      if (w.publishedAt) {
        const key = formatDayKey(w.publishedAt, window.tz);
        if (window.dayKeySet.has(key)) {
          publishedSeriesMap.set(key, (publishedSeriesMap.get(key) ?? 0) + 1);
        }
      }
      const owner: CatalogOwner | null =
        w.source === 'mastra' && !w.ownerId
          ? null
          : w.user
            ? { id: w.user.id, name: w.user.name ?? null, email: w.user.email }
            : null;
      if (owner) {
        const c = creatorsMap.get(owner.id) ?? {
          userId: owner.id,
          name: owner.name,
          email: owner.email,
          items: 0,
          installs: 0,
        };
        c.items++;
        c.installs += installed.length;
        creatorsMap.set(owner.id, c);
      }
      const runs =
        (wfRunsCount.get(w.workflowId) ?? 0) +
        (w.mastraWorkflowId && w.mastraWorkflowId !== w.workflowId
          ? (wfRunsCount.get(w.mastraWorkflowId) ?? 0)
          : 0);
      topItems.push({
        type: 'workflow',
        itemId: w.workflowId,
        name: w.name,
        owner,
        installs: installed.length,
        runs,
        publishedAt: toIso(w.publishedAt),
      });
    }

    topItems.sort((a, b) => b.installs - a.installs || b.runs - a.runs);
    const topCreators = Array.from(creatorsMap.values())
      .sort((a, b) => b.installs - a.installs || b.items - a.items)
      .slice(0, 10);

    return {
      totals: {
        publishedAgents,
        publishedWorkflows,
        creators: creatorsMap.size,
        installs: totalInstalls,
      },
      publishedSeries: window.dayKeys.map((date) => ({
        date,
        count: publishedSeriesMap.get(date) ?? 0,
      })),
      installsSeries: window.dayKeys.map((date) => ({
        date,
        count: installsSeriesMap.get(date) ?? 0,
      })),
      topItems: topItems.slice(0, 10),
      topCreators,
    };
  }
}

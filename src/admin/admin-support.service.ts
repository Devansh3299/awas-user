import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  getCachedEntityNameMap,
  queryFailedAutomationRuns,
} from './admin-automation-runs.util';
import { DAY_MS } from './admin.constants';
import {
  clampDays,
  normalizeLower,
  parseDurationMs,
  parsePagination,
  truncateError,
} from './admin.helpers';

export interface UserRef {
  id: string;
  name: string | null;
  email: string;
}

const FAILED_STATUS_VALUES = ['Failed', 'failed', 'Error', 'error', 'FAILED', 'ERROR'];

@Injectable()
export class AdminSupportService {
  constructor(private readonly prisma: PrismaService) {}

  async listFailedRuns(query: Record<string, any>) {
    const days = clampDays(query.days, 7);
    const since = new Date(Date.now() - days * DAY_MS);
    const kindFilter: 'all' | 'workflow' | 'agent' | 'automation' =
      query.kind === 'workflow' || query.kind === 'agent' || query.kind === 'automation'
        ? query.kind
        : 'all';
    const { page, pageSize, skip } = parsePagination(query.page, query.pageSize, 25);
    const mergedLimit = skip + pageSize;

    const wfWhere = { createdAt: { gte: since }, status: { in: FAILED_STATUS_VALUES } };
    const agentWhere = {
      entityType: 'agent',
      createdAt: { gte: since },
      status: { in: FAILED_STATUS_VALUES },
    };

    const automations = await this.prisma.automation.findMany({
      select: { id: true, name: true, targetType: true, targetId: true, userId: true },
    });
    const autoMap = new Map(automations.map((a) => [a.id, a]));
    const crewStudioIds = automations
      .filter((a) => a.targetType === 'crewstudio')
      .map((a) => a.id);

    const needWfRows = kindFilter === 'all' || kindFilter === 'workflow';
    const needAgentRows = kindFilter === 'all' || kindFilter === 'agent';
    const needAutoRows = kindFilter === 'all' || kindFilter === 'automation';

    const [wfCount, wfRows, agentCount, agentRows, autoResult, nameMap] = await Promise.all([
      this.prisma.workflowRun.count({ where: wfWhere }),
      needWfRows
        ? this.prisma.workflowRun.findMany({
            where: wfWhere,
            orderBy: { createdAt: 'desc' },
            skip: kindFilter === 'workflow' ? skip : 0,
            take: kindFilter === 'workflow' ? pageSize : mergedLimit,
            select: {
              id: true,
              runId: true,
              workflowId: true,
              workflowName: true,
              userId: true,
              duration: true,
              error: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      this.prisma.usageEvent.count({ where: agentWhere }),
      needAgentRows
        ? this.prisma.usageEvent.findMany({
            where: agentWhere,
            orderBy: { createdAt: 'desc' },
            skip: kindFilter === 'agent' ? skip : 0,
            take: kindFilter === 'agent' ? pageSize : mergedLimit,
            select: {
              id: true,
              entityId: true,
              entityName: true,
              userId: true,
              latencyMs: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      queryFailedAutomationRuns(this.prisma, {
        since,
        crewStudioIds,
        skip: kindFilter === 'automation' ? skip : 0,
        limit: !needAutoRows ? 0 : kindFilter === 'automation' ? pageSize : mergedLimit,
      }),
      needAgentRows ? getCachedEntityNameMap(this.prisma) : Promise.resolve(new Map<string, string>()),
    ]);

    const summary = {
      workflow: wfCount,
      agent: agentCount,
      automation: autoResult.total,
    };

    const items: Array<{
      id: string;
      kind: 'workflow' | 'agent' | 'automation';
      userId: string | null;
      targetId: string;
      targetName: string;
      error: string | null;
      startedAt: string;
      durationMs: number | null;
      _ts: number;
    }> = [];

    for (const r of wfRows) {
      items.push({
        id: r.id,
        kind: 'workflow',
        userId: r.userId,
        targetId: r.workflowId,
        targetName: r.workflowName || r.workflowId,
        error: truncateError(r.error),
        startedAt: r.createdAt.toISOString(),
        durationMs: parseDurationMs(r.duration),
        _ts: r.createdAt.getTime(),
      });
    }

    for (const ev of agentRows) {
      items.push({
        id: ev.id,
        kind: 'agent',
        userId: ev.userId,
        targetId: ev.entityId,
        targetName: nameMap.get(ev.entityId) || ev.entityName || ev.entityId,
        error: null,
        startedAt: ev.createdAt.toISOString(),
        durationMs: typeof ev.latencyMs === 'number' ? ev.latencyMs : null,
        _ts: ev.createdAt.getTime(),
      });
    }

    for (const r of autoResult.rows) {
      const auto = autoMap.get(r.automationId);
      items.push({
        id: r.id,
        kind: 'automation',
        userId: auto?.userId ?? null,
        targetId: auto?.targetId ?? r.automationId,
        targetName: auto?.name ?? 'Automation',
        error: r.error,
        startedAt: r.startedAt.toISOString(),
        durationMs: r.durationMs,
        _ts: r.startedAt.getTime(),
      });
    }

    let pageRows = items;
    let total: number;
    if (kindFilter === 'all') {
      items.sort((a, b) => b._ts - a._ts);
      pageRows = items.slice(skip, skip + pageSize);
      total = summary.workflow + summary.agent + summary.automation;
    } else {
      total = summary[kindFilter];
    }

    const neededUserIds = Array.from(
      new Set(pageRows.map((r) => r.userId).filter((uid): uid is string => Boolean(uid))),
    );
    const users =
      neededUserIds.length > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: neededUserIds } },
            select: { id: true, name: true, email: true },
          })
        : [];
    const userMap = new Map<string, UserRef>(
      users.map((u) => [u.id, { id: u.id, name: u.name ?? null, email: u.email }]),
    );

    return {
      rows: pageRows.map((r) => ({
        id: r.id,
        kind: r.kind,
        user: r.userId ? (userMap.get(r.userId) ?? null) : null,
        targetId: r.targetId,
        targetName: r.targetName,
        error: r.error,
        startedAt: r.startedAt,
        durationMs: r.durationMs,
      })),
      total,
      page,
      pageSize,
      summary,
    };
  }

  async listRequests(query: Record<string, any>) {
    const statusFilter: 'pending' | 'reviewed' | 'resolved' | null =
      query.status === 'pending' || query.status === 'reviewed' || query.status === 'resolved'
        ? query.status
        : null;
    const { page, pageSize, skip } = parsePagination(query.page, query.pageSize, 25);

    const [pendingCount, reviewedCount, resolvedCount, requests] = await Promise.all([
      this.prisma.agentUpdateRequest.count({ where: { status: 'pending' } }),
      this.prisma.agentUpdateRequest.count({ where: { status: 'reviewed' } }),
      this.prisma.agentUpdateRequest.count({ where: { status: 'resolved' } }),
      this.prisma.agentUpdateRequest.findMany({
        where: statusFilter ? { status: statusFilter } : undefined,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
        select: {
          id: true,
          itemType: true,
          mastraAgentId: true,
          workflowId: true,
          agentName: true,
          requesterId: true,
          requesterEmail: true,
          requesterName: true,
          ownerId: true,
          title: true,
          message: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);

    const summary = {
      pending: pendingCount,
      reviewed: reviewedCount,
      resolved: resolvedCount,
    };
    const total = statusFilter
      ? summary[statusFilter]
      : pendingCount + reviewedCount + resolvedCount;

    const userIds = Array.from(
      new Set(
        requests
          .flatMap((r) => [r.requesterId, r.ownerId])
          .filter((uid): uid is string => Boolean(uid)),
      ),
    );
    const users =
      userIds.length > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true, email: true },
          })
        : [];
    const userMap = new Map<string, UserRef>(
      users.map((u) => [u.id, { id: u.id, name: u.name ?? null, email: u.email }]),
    );

    return {
      rows: requests.map((r) => {
        const reqUser = userMap.get(r.requesterId);
        const ownerUser = r.ownerId ? (userMap.get(r.ownerId) ?? null) : null;
        return {
          id: r.id,
          itemType: r.itemType || 'agent',
          itemId: r.itemType === 'workflow' && r.workflowId ? r.workflowId : r.mastraAgentId,
          itemName: r.agentName,
          title: r.title,
          message: r.message,
          status: normalizeLower(r.status) || 'pending',
          requester: reqUser ?? {
            id: r.requesterId,
            name: r.requesterName ?? null,
            email: r.requesterEmail ?? '',
          },
          owner: ownerUser,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        };
      }),
      total,
      page,
      pageSize,
      summary,
    };
  }
}

import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../common/object-id.util';
import {
  aggregateAutomationRunStatsByAutomation,
  aggregateMaxManualAutomationRunByAutomation,
  getCachedEntityNameMap,
  queryPagedUserAutomationRuns,
  unwrapDate,
  unwrapNumber,
  unwrapOid,
} from './admin-automation-runs.util';
import {
  DAY_MS,
  USER_STATUSES,
  isStaffRole,
  type ActivityKind,
  type RunStatus,
} from './admin.constants';
import {
  compareNullable,
  computeUserStatus,
  csvEscape,
  isSampleAutomation,
  maxDate,
  normalizeLower,
  normalizeRunStatus,
  paginateArray,
  parseDurationMs,
  parsePagination,
  parseSortOrder,
  toIso,
  truncateError,
} from './admin.helpers';
import type { StaffUserContext } from './staff.guard';

export interface AdminUserRow {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  jobTitle: string | null;
  staffRole: string | null;
  organization: { id: string; name: string } | null;
  createdAt: string;
  lastLoginAt: string | null;
  lastActiveAt: string | null;
  status: string;
  counts: {
    agentsInstalled: number;
    workflowsInstalled: number;
    agentsCreated: number;
    workflowsCreated: number;
    automations: number;
    workflowRuns30d: number;
    agentRuns30d: number;
  };
}

@Injectable()
export class AdminUsersService {
  constructor(private readonly prisma: PrismaService) {}

  private assertObjectId(id: string, label = 'identifier'): string {
    if (!isValidObjectId(id)) {
      throw new BadRequestException(`Invalid ${label}.`);
    }
    return id.trim();
  }

  private async ensureUserExists(userId: string): Promise<void> {
    const exists = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException('User not found.');
    }
  }

  private async computeFallbackLastActiveMap(
    userIds: string[],
    autoByUser: Map<string, string[]>,
    agents: Array<{ ownerId?: string | null; source?: string | null; installedBy?: any[]; createdAt?: Date }>,
    workflows: Array<{ ownerId?: string | null; userId?: string | null; source?: string | null; installedBy?: any[]; createdAt?: Date }>,
  ): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    if (userIds.length === 0) return result;
    const idSet = new Set(userIds);

    const bump = (uid: string | null | undefined, at?: Date | string | null) => {
      if (!uid || !at || !idSet.has(uid)) return;
      const d = at instanceof Date ? at : new Date(at);
      if (Number.isNaN(d.getTime())) return;
      const prev = result.get(uid);
      if (!prev || d.getTime() > prev.getTime()) result.set(uid, d);
    };

    for (const a of agents) {
      if (a.ownerId && a.source !== 'mastra') bump(a.ownerId, a.createdAt);
      for (const rec of Array.isArray(a.installedBy) ? a.installedBy : []) {
        bump(String(rec.userId), rec.installedAt);
      }
    }
    for (const w of workflows) {
      const ownerId = w.ownerId || (w.source !== 'mastra' ? w.userId : null);
      if (ownerId && w.source !== 'mastra') bump(ownerId, w.createdAt);
      for (const rec of Array.isArray(w.installedBy) ? w.installedBy : []) {
        bump(String(rec.userId), rec.installedAt);
      }
    }

    const allAutoIds: string[] = [];
    const autoOwner = new Map<string, string>();
    for (const uid of userIds) {
      for (const aid of autoByUser.get(uid) ?? []) {
        allAutoIds.push(aid);
        autoOwner.set(aid, uid);
      }
    }

    const [logins, usages, wfRuns, userMessages, itemEvents, maxAutoByAutoId] = await Promise.all([
      this.prisma.loginEvent.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, createdAt: true },
      }),
      this.prisma.usageEvent.findMany({
        where: { userId: { in: userIds }, entityType: { not: 'automation' } },
        select: { userId: true, createdAt: true },
      }),
      this.prisma.workflowRun.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, createdAt: true },
      }),
      this.prisma.chatMessage.findMany({
        where: { role: 'user', thread: { userId: { in: userIds } } },
        select: { createdAt: true, thread: { select: { userId: true } } },
      }),
      this.prisma.itemEvent.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, createdAt: true },
      }),
      aggregateMaxManualAutomationRunByAutomation(this.prisma, allAutoIds),
    ]);

    for (const r of logins) bump(r.userId, r.createdAt);
    for (const r of usages) bump(r.userId, r.createdAt);
    for (const r of wfRuns) bump(r.userId, r.createdAt);
    for (const r of userMessages) bump(r.thread?.userId, r.createdAt);
    for (const r of itemEvents) bump(r.userId, r.createdAt);
    for (const [aid, lastAt] of maxAutoByAutoId.entries()) {
      bump(autoOwner.get(aid), lastAt);
    }

    return result;
  }

  private async buildFilteredUserRows(
    query: Record<string, any>,
    restrictToOrganizationId?: string,
  ): Promise<AdminUserRow[]> {
    const now = new Date();
    const since30d = new Date(now.getTime() - 30 * DAY_MS);

    const orgFilter =
      restrictToOrganizationId ??
      (typeof query.organizationId === 'string' && query.organizationId.trim()
        ? query.organizationId.trim()
        : null);
    if (orgFilter && !isValidObjectId(orgFilter)) {
      return [];
    }

    const staffRoleFilter =
      typeof query.staffRole === 'string' && isStaffRole(query.staffRole.trim())
        ? query.staffRole.trim()
        : null;

    const where: Record<string, any> = {};
    if (orgFilter) where.organizationId = orgFilter;
    if (staffRoleFilter) where.staffRole = staffRoleFilter;

    const userSelect = {
      id: true,
      email: true,
      name: true,
      avatarUrl: true,
      jobTitle: true,
      staffRole: true,
      organizationId: true,
      organization: { select: { id: true, name: true } },
      createdAt: true,
      lastLoginAt: true,
      lastActiveAt: true,
    };

    const isNarrowed = Boolean(orgFilter || staffRoleFilter);
    let users: any[];
    let agents: any[];
    let workflows: any[];
    let automations: any[];
    let wfRuns30d: any[];
    let agentRuns30d: any[];

    if (!isNarrowed) {
      [users, agents, workflows, automations, wfRuns30d, agentRuns30d] = await Promise.all([
        this.prisma.user.findMany({ where, select: userSelect }),
        this.prisma.agent.findMany({
          select: { ownerId: true, source: true, installedBy: true, createdAt: true },
        }),
        this.prisma.workflow.findMany({
          select: { ownerId: true, userId: true, source: true, installedBy: true, createdAt: true },
        }),
        this.prisma.automation.findMany({
          select: { id: true, userId: true, name: true },
        }),
        this.prisma.workflowRun.findMany({
          where: { createdAt: { gte: since30d } },
          select: { runId: true, userId: true },
        }),
        this.prisma.usageEvent.findMany({
          where: { entityType: 'agent', createdAt: { gte: since30d } },
          select: { userId: true },
        }),
      ]);
      if (users.length === 0) return [];
    } else {
      [users, agents, workflows] = await Promise.all([
        this.prisma.user.findMany({ where, select: userSelect }),
        this.prisma.agent.findMany({
          select: { ownerId: true, source: true, installedBy: true, createdAt: true },
        }),
        this.prisma.workflow.findMany({
          select: { ownerId: true, userId: true, source: true, installedBy: true, createdAt: true },
        }),
      ]);
      if (users.length === 0) return [];
      const scopedIds = users.map((u) => u.id);
      [automations, wfRuns30d, agentRuns30d] = await Promise.all([
        this.prisma.automation.findMany({
          where: { userId: { in: scopedIds } },
          select: { id: true, userId: true, name: true },
        }),
        this.prisma.workflowRun.findMany({
          where: { userId: { in: scopedIds }, createdAt: { gte: since30d } },
          select: { runId: true, userId: true },
        }),
        this.prisma.usageEvent.findMany({
          where: { userId: { in: scopedIds }, entityType: 'agent', createdAt: { gte: since30d } },
          select: { userId: true },
        }),
      ]);
    }

    const userIds = users.map((u) => u.id);
    const userIdSet = new Set<string>(userIds);

    const inc = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
    const agentsInstalled = new Map<string, number>();
    const workflowsInstalled = new Map<string, number>();
    const agentsCreated = new Map<string, number>();
    const workflowsCreated = new Map<string, number>();
    const autoCounts = new Map<string, number>();
    const autoByUser = new Map<string, string[]>();
    const wf30Counts = new Map<string, number>();
    const agent30Counts = new Map<string, number>();

    for (const a of agents) {
      if (a.ownerId && a.source !== 'mastra' && userIdSet.has(a.ownerId)) {
        inc(agentsCreated, a.ownerId);
      }
      for (const rec of Array.isArray(a.installedBy) ? a.installedBy : []) {
        const uid = String(rec.userId);
        if (userIdSet.has(uid)) inc(agentsInstalled, uid);
      }
    }
    for (const w of workflows) {
      const ownerId = w.ownerId || (w.source !== 'mastra' ? w.userId : null);
      if (ownerId && w.source !== 'mastra' && userIdSet.has(ownerId)) {
        inc(workflowsCreated, ownerId);
      }
      for (const rec of Array.isArray(w.installedBy) ? w.installedBy : []) {
        const uid = String(rec.userId);
        if (userIdSet.has(uid)) inc(workflowsInstalled, uid);
      }
    }
    for (const auto of automations) {
      const list = autoByUser.get(auto.userId) ?? [];
      list.push(auto.id);
      autoByUser.set(auto.userId, list);
      if (!isSampleAutomation(auto)) inc(autoCounts, auto.userId);
    }

    const seenWfRuns = new Set<string>();
    for (const r of wfRuns30d) {
      if (r.runId) {
        if (seenWfRuns.has(r.runId)) continue;
        seenWfRuns.add(r.runId);
      }
      inc(wf30Counts, r.userId);
    }
    for (const r of agentRuns30d) inc(agent30Counts, r.userId);

    const missingActiveIds = users.filter((u) => !u.lastActiveAt).map((u) => u.id);
    const fallbackActive = await this.computeFallbackLastActiveMap(
      missingActiveIds,
      autoByUser,
      agents,
      workflows,
    );

    let rows = users.map((u) => {
      const resolvedActive = u.lastActiveAt ?? maxDate(u.lastLoginAt, fallbackActive.get(u.id));
      const status = computeUserStatus(u.createdAt, resolvedActive, now);
      return {
        id: u.id,
        email: u.email,
        name: u.name ?? null,
        avatarUrl: u.avatarUrl ?? null,
        jobTitle: u.jobTitle ?? null,
        staffRole: isStaffRole(u.staffRole) ? u.staffRole : null,
        organization: u.organization
          ? { id: u.organization.id, name: u.organization.name }
          : null,
        createdAt: u.createdAt.toISOString(),
        lastLoginAt: toIso(u.lastLoginAt),
        lastActiveAt: toIso(resolvedActive),
        status,
        counts: {
          agentsInstalled: agentsInstalled.get(u.id) ?? 0,
          workflowsInstalled: workflowsInstalled.get(u.id) ?? 0,
          agentsCreated: agentsCreated.get(u.id) ?? 0,
          workflowsCreated: workflowsCreated.get(u.id) ?? 0,
          automations: autoCounts.get(u.id) ?? 0,
          workflowRuns30d: wf30Counts.get(u.id) ?? 0,
          agentRuns30d: agent30Counts.get(u.id) ?? 0,
        },
        _createdAt: u.createdAt,
        _lastLoginAt: u.lastLoginAt ?? null,
        _lastActiveAt: resolvedActive,
      };
    });

    const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
    if (search) {
      rows = rows.filter(
        (r) =>
          r.email.toLowerCase().includes(search) ||
          (r.name || '').toLowerCase().includes(search) ||
          (r.jobTitle || '').toLowerCase().includes(search) ||
          (r.organization?.name || '').toLowerCase().includes(search),
      );
    }

    const statusFilter =
      typeof query.status === 'string' &&
      (USER_STATUSES as readonly string[]).includes(query.status.trim())
        ? query.status.trim()
        : null;
    if (statusFilter) {
      rows = rows.filter((r) => r.status === statusFilter);
    }

    const sort = typeof query.sort === 'string' ? query.sort : 'createdAt';
    const order = parseSortOrder(query.order, 'desc');
    rows.sort((a, b) => {
      switch (sort) {
        case 'lastActiveAt':
          return compareNullable(a._lastActiveAt, b._lastActiveAt, order);
        case 'lastLoginAt':
          return compareNullable(a._lastLoginAt, b._lastLoginAt, order);
        case 'name':
          return compareNullable(a.name || a.email, b.name || b.email, order);
        case 'email':
          return compareNullable(a.email, b.email, order);
        case 'createdAt':
        default:
          return compareNullable(a._createdAt, b._createdAt, order);
      }
    });

    return rows.map(({ _createdAt, _lastLoginAt, _lastActiveAt, ...rest }) => rest);
  }

  async listUsers(query: Record<string, any>) {
    const { page, pageSize } = parsePagination(query.page, query.pageSize, 25);
    const rows = await this.buildFilteredUserRows(query);
    return paginateArray(rows, page, pageSize);
  }

  async exportUsersCsv(query: Record<string, any>): Promise<string> {
    const rows = await this.buildFilteredUserRows(query);
    const header = [
      'id',
      'email',
      'name',
      'jobTitle',
      'staffRole',
      'organization',
      'status',
      'createdAt',
      'lastLoginAt',
      'lastActiveAt',
      'agentsInstalled',
      'workflowsInstalled',
      'agentsCreated',
      'workflowsCreated',
      'automations',
      'workflowRuns30d',
      'agentRuns30d',
    ];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.id,
          r.email,
          r.name,
          r.jobTitle,
          r.staffRole,
          r.organization?.name ?? '',
          r.status,
          r.createdAt,
          r.lastLoginAt,
          r.lastActiveAt,
          r.counts.agentsInstalled,
          r.counts.workflowsInstalled,
          r.counts.agentsCreated,
          r.counts.workflowsCreated,
          r.counts.automations,
          r.counts.workflowRuns30d,
          r.counts.agentRuns30d,
        ]
          .map(csvEscape)
          .join(','),
      );
    }
    return lines.join('\n');
  }

  async getUser(rawId: string) {
    const id = this.assertObjectId(rawId, 'user id');

    const [
      user,
      logins,
      agents,
      workflows,
      automations,
      workflowRuns,
      agentRuns,
      chatThreads,
      chatMessages,
      llmConnections,
      toolConnections,
      apiTokens,
      notes,
    ] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          email: true,
          name: true,
          avatarUrl: true,
          jobTitle: true,
          bio: true,
          staffRole: true,
          twoFactorEnabled: true,
          createdAt: true,
          updatedAt: true,
          lastLoginAt: true,
          lastActiveAt: true,
          organization: {
            select: { id: true, name: true, slug: true, website: true, industry: true },
          },
          settings: {
            select: {
              defaultExecutionMode: true,
              defaultModelId: true,
              language: true,
              timezone: true,
              theme: true,
              telemetryEnabled: true,
              weeklyDigest: true,
              newFeatures: true,
            },
          },
        },
      }),
      this.prisma.loginEvent.count({ where: { userId: id } }),
      this.prisma.agent.findMany({
        select: { ownerId: true, source: true, isPublished: true, installedBy: true, createdAt: true },
      }),
      this.prisma.workflow.findMany({
        select: {
          ownerId: true,
          userId: true,
          source: true,
          isPublished: true,
          installedBy: true,
          createdAt: true,
        },
      }),
      this.prisma.automation.findMany({
        where: { userId: id },
        select: { id: true, name: true },
      }),
      this.prisma.workflowRun.count({ where: { userId: id } }),
      this.prisma.usageEvent.count({ where: { userId: id, entityType: 'agent' } }),
      this.prisma.chatThread.count({ where: { userId: id } }),
      this.prisma.chatMessage.count({ where: { thread: { userId: id } } }),
      this.prisma.llmConnection.count({ where: { userId: id } }),
      this.prisma.toolConnection.count({ where: { userId: id } }),
      this.prisma.apiToken.count({ where: { userId: id } }),
      this.prisma.adminNote.count({ where: { userId: id } }),
    ]);

    if (!user) throw new NotFoundException('User not found.');

    let agentsInstalled = 0;
    let agentsCreated = 0;
    let agentsPublished = 0;
    for (const a of agents) {
      if (a.ownerId === id && a.source !== 'mastra') {
        agentsCreated++;
        if (a.isPublished) agentsPublished++;
      }
      if (Array.isArray(a.installedBy) && a.installedBy.some((r) => String(r.userId) === id)) {
        agentsInstalled++;
      }
    }

    let workflowsInstalled = 0;
    let workflowsCreated = 0;
    let workflowsPublished = 0;
    for (const w of workflows) {
      const ownerId = w.ownerId || (w.source !== 'mastra' ? w.userId : null);
      if (ownerId === id && w.source !== 'mastra') {
        workflowsCreated++;
        if (w.isPublished) workflowsPublished++;
      }
      if (Array.isArray(w.installedBy) && w.installedBy.some((r) => String(r.userId) === id)) {
        workflowsInstalled++;
      }
    }

    const userAutomationsCount = automations.filter((a) => !isSampleAutomation(a)).length;

    let resolvedActive = user.lastActiveAt ?? user.lastLoginAt ?? null;
    if (!user.lastActiveAt) {
      const autoMap = new Map([[id, automations.map((a) => a.id)]]);
      const fallback = await this.computeFallbackLastActiveMap([id], autoMap, agents, workflows);
      resolvedActive = maxDate(user.lastLoginAt, fallback.get(id));
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name ?? null,
        avatarUrl: user.avatarUrl ?? null,
        jobTitle: user.jobTitle ?? null,
        bio: user.bio ?? null,
        staffRole: isStaffRole(user.staffRole) ? user.staffRole : null,
        twoFactorEnabled: Boolean(user.twoFactorEnabled),
        createdAt: user.createdAt.toISOString(),
        updatedAt: toIso(user.updatedAt),
        lastLoginAt: toIso(user.lastLoginAt),
        lastActiveAt: toIso(resolvedActive),
        status: computeUserStatus(user.createdAt, resolvedActive),
      },
      organization: user.organization
        ? {
            id: user.organization.id,
            name: user.organization.name,
            slug: user.organization.slug,
            website: user.organization.website ?? null,
            industry: user.organization.industry ?? null,
          }
        : null,
      settings: user.settings
        ? {
            defaultExecutionMode: user.settings.defaultExecutionMode ?? null,
            defaultModelId: user.settings.defaultModelId ?? null,
            language: user.settings.language ?? null,
            timezone: user.settings.timezone ?? null,
            theme: user.settings.theme ?? null,
            telemetryEnabled: Boolean(user.settings.telemetryEnabled),
            weeklyDigest: Boolean(user.settings.weeklyDigest),
            newFeatures: Boolean(user.settings.newFeatures),
          }
        : null,
      counts: {
        logins,
        agentsInstalled,
        workflowsInstalled,
        agentsCreated,
        agentsPublished,
        workflowsCreated,
        workflowsPublished,
        automations: userAutomationsCount,
        workflowRuns,
        agentRuns,
        chatThreads,
        chatMessages,
        llmConnections,
        toolConnections,
        apiTokens,
        notes,
      },
    };
  }

  async getUserLogins(rawId: string, pageRaw?: unknown, pageSizeRaw?: unknown) {
    const id = this.assertObjectId(rawId, 'user id');
    const { page, pageSize, skip } = parsePagination(pageRaw, pageSizeRaw, 25);

    const [exists, total, rows] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.loginEvent.count({ where: { userId: id } }),
      this.prisma.loginEvent.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
        select: { id: true, method: true, ip: true, userAgent: true, createdAt: true },
      }),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    return {
      rows: rows.map((r) => ({
        id: r.id,
        method: r.method,
        ip: r.ip ?? null,
        userAgent: r.userAgent ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    };
  }

  async getUserActivity(rawId: string, beforeRaw?: unknown, limitRaw?: unknown) {
    const id = this.assertObjectId(rawId, 'user id');

    const parsedLimit = Math.floor(Number(limitRaw));
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(100, parsedLimit) : 50;

    let beforeDate: Date | null = null;
    if (typeof beforeRaw === 'string' && beforeRaw.trim()) {
      const d = new Date(beforeRaw.trim());
      if (!Number.isNaN(d.getTime())) beforeDate = d;
    }

    const createdFilter = beforeDate ? { lt: beforeDate } : undefined;
    const takeEach = limit + 1;

    const [exists, logins, usageEvents, workflowRuns, itemEvents, nameMap] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.loginEvent.findMany({
        where: { userId: id, ...(createdFilter ? { createdAt: createdFilter } : {}) },
        orderBy: { createdAt: 'desc' },
        take: takeEach,
        select: { id: true, method: true, createdAt: true },
      }),
      this.prisma.usageEvent.findMany({
        where: {
          userId: id,
          entityType: { in: ['agent', 'tool'] },
          ...(createdFilter ? { createdAt: createdFilter } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: takeEach,
        select: { id: true, entityType: true, entityId: true, entityName: true, status: true, createdAt: true },
      }),
      this.prisma.workflowRun.findMany({
        where: { userId: id, ...(createdFilter ? { createdAt: createdFilter } : {}) },
        orderBy: { createdAt: 'desc' },
        take: takeEach,
        select: { id: true, runId: true, workflowId: true, workflowName: true, status: true, createdAt: true },
      }),
      this.prisma.itemEvent.findMany({
        where: {
          userId: id,
          action: { in: ['install', 'uninstall', 'publish'] },
          ...(createdFilter ? { createdAt: createdFilter } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: takeEach,
        select: { id: true, action: true, itemType: true, itemId: true, itemName: true, createdAt: true },
      }),
      getCachedEntityNameMap(this.prisma),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    const merged: Array<{
      id: string;
      at: string;
      kind: ActivityKind;
      title: string;
      targetType: string | null;
      targetId: string | null;
      targetName: string | null;
      status: RunStatus | null;
      _ts: number;
    }> = [];

    for (const l of logins) {
      merged.push({
        id: `login:${l.id}`,
        at: l.createdAt.toISOString(),
        kind: 'login',
        title: l.method === 'crm_password' ? 'Signed in to CRM' : 'Signed in',
        targetType: null,
        targetId: null,
        targetName: null,
        status: null,
        _ts: l.createdAt.getTime(),
      });
    }

    for (const ev of usageEvents) {
      const kind: ActivityKind = ev.entityType === 'tool' ? 'tool_run' : 'agent_run';
      const label = nameMap.get(ev.entityId) || ev.entityName || ev.entityId;
      merged.push({
        id: `usage:${ev.id}`,
        at: ev.createdAt.toISOString(),
        kind,
        title: ev.entityType === 'tool' ? 'Ran tool' : 'Ran agent',
        targetType: ev.entityType,
        targetId: ev.entityId,
        targetName: label,
        status: normalizeRunStatus(ev.status),
        _ts: ev.createdAt.getTime(),
      });
    }

    for (const r of workflowRuns) {
      const label = nameMap.get(r.workflowId) || r.workflowName || r.workflowId;
      merged.push({
        id: `wfrun:${r.id}`,
        at: r.createdAt.toISOString(),
        kind: 'workflow_run',
        title: 'Ran workflow',
        targetType: 'workflow',
        targetId: r.workflowId,
        targetName: label,
        status: normalizeRunStatus(r.status),
        _ts: r.createdAt.getTime(),
      });
    }

    for (const ev of itemEvents) {
      const kind = ev.action as ActivityKind;
      const label = nameMap.get(ev.itemId) || ev.itemName || ev.itemId;
      const verb =
        ev.action === 'install'
          ? 'Installed'
          : ev.action === 'uninstall'
            ? 'Uninstalled'
            : 'Published';
      merged.push({
        id: `item:${ev.id}`,
        at: ev.createdAt.toISOString(),
        kind,
        title: `${verb} ${ev.itemType}`,
        targetType: ev.itemType,
        targetId: ev.itemId,
        targetName: label,
        status: null,
        _ts: ev.createdAt.getTime(),
      });
    }

    merged.sort((a, b) => b._ts - a._ts);
    const hasMore = merged.length > limit;
    const slice = merged.slice(0, limit);
    const nextBefore = hasMore && slice.length > 0 ? slice[slice.length - 1].at : null;

    return {
      rows: slice.map(({ _ts, ...rest }) => rest),
      nextBefore,
    };
  }

  async getUserInstalls(rawId: string) {
    const id = this.assertObjectId(rawId, 'user id');

    const [exists, agents, workflows] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.agent.findMany({
        select: { mastraAgentId: true, name: true, category: true, installedBy: true },
      }),
      this.prisma.workflow.findMany({
        select: { workflowId: true, name: true, category: true, installedBy: true },
      }),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    const installedAgents: Array<{
      agentId: string;
      name: string;
      category: string | null;
      installedAt: string | null;
    }> = [];
    for (const a of agents) {
      const rec = Array.isArray(a.installedBy)
        ? a.installedBy.find((r) => String(r.userId) === id)
        : undefined;
      if (rec) {
        installedAgents.push({
          agentId: a.mastraAgentId,
          name: a.name,
          category: a.category ?? null,
          installedAt: toIso(rec.installedAt),
        });
      }
    }

    const installedWorkflows: Array<{
      workflowId: string;
      name: string;
      category: string | null;
      installedAt: string | null;
    }> = [];
    for (const w of workflows) {
      const rec = Array.isArray(w.installedBy)
        ? w.installedBy.find((r) => String(r.userId) === id)
        : undefined;
      if (rec) {
        installedWorkflows.push({
          workflowId: w.workflowId,
          name: w.name,
          category: w.category ?? null,
          installedAt: toIso(rec.installedAt),
        });
      }
    }

    installedAgents.sort((a, b) => compareNullable(a.installedAt, b.installedAt, 'desc'));
    installedWorkflows.sort((a, b) => compareNullable(a.installedAt, b.installedAt, 'desc'));

    return { agents: installedAgents, workflows: installedWorkflows };
  }

  async getUserItems(rawId: string) {
    const id = this.assertObjectId(rawId, 'user id');

    const [exists, agents, workflows] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.agent.findMany({
        where: { ownerId: id, source: { not: 'mastra' } },
        orderBy: { createdAt: 'desc' },
        select: {
          mastraAgentId: true,
          name: true,
          category: true,
          source: true,
          isPublished: true,
          publishedAt: true,
          installedBy: true,
          createdAt: true,
        },
      }),
      this.prisma.workflow.findMany({
        where: {
          source: { not: 'mastra' },
          OR: [{ ownerId: id }, { userId: id }],
        },
        orderBy: { createdAt: 'desc' },
        select: {
          workflowId: true,
          name: true,
          category: true,
          isPublished: true,
          publishedAt: true,
          installedBy: true,
          createdAt: true,
          ownerId: true,
        },
      }),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    return {
      agents: agents.map((a) => ({
        agentId: a.mastraAgentId,
        name: a.name,
        category: a.category ?? null,
        source: a.source,
        isPublished: a.isPublished,
        publishedAt: toIso(a.publishedAt),
        installs: Array.isArray(a.installedBy) ? a.installedBy.length : 0,
        createdAt: a.createdAt.toISOString(),
      })),
      workflows: workflows
        .filter((w) => !w.ownerId || w.ownerId === id)
        .map((w) => ({
          workflowId: w.workflowId,
          name: w.name,
          category: w.category ?? null,
          isPublished: w.isPublished,
          publishedAt: toIso(w.publishedAt),
          installs: Array.isArray(w.installedBy) ? w.installedBy.length : 0,
          createdAt: w.createdAt.toISOString(),
        })),
    };
  }

  async getUserRuns(rawId: string, kindRaw?: unknown, pageRaw?: unknown, pageSizeRaw?: unknown) {
    const id = this.assertObjectId(rawId, 'user id');
    const { page, pageSize, skip } = parsePagination(pageRaw, pageSizeRaw, 25);
    const kind =
      kindRaw === 'workflow' || kindRaw === 'automation' || kindRaw === 'agent'
        ? kindRaw
        : 'agent';

    if (kind === 'agent') {
      const [exists, total, rows, nameMap] = await Promise.all([
        this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
        this.prisma.usageEvent.count({ where: { userId: id, entityType: 'agent' } }),
        this.prisma.usageEvent.findMany({
          where: { userId: id, entityType: 'agent' },
          orderBy: { createdAt: 'desc' },
          skip,
          take: pageSize,
          select: {
            id: true,
            entityId: true,
            entityName: true,
            status: true,
            latencyMs: true,
            createdAt: true,
            provider: true,
            modelId: true,
            totalTokens: true,
          },
        }),
        getCachedEntityNameMap(this.prisma),
      ]);
      if (!exists) throw new NotFoundException('User not found.');
      return {
        rows: rows.map((r) => ({
          id: r.id,
          kind: 'agent' as const,
          targetId: r.entityId,
          targetName: nameMap.get(r.entityId) || r.entityName || r.entityId,
          status: normalizeRunStatus(r.status),
          durationMs: typeof r.latencyMs === 'number' ? r.latencyMs : null,
          startedAt: r.createdAt.toISOString(),
          error: null,
          provider: r.provider ?? null,
          modelId: r.modelId ?? null,
          totalTokens: typeof r.totalTokens === 'number' ? r.totalTokens : null,
        })),
        total,
        page,
        pageSize,
      };
    }

    if (kind === 'workflow') {
      const [exists, total, rows] = await Promise.all([
        this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
        this.prisma.workflowRun.count({ where: { userId: id } }),
        this.prisma.workflowRun.findMany({
          where: { userId: id },
          orderBy: { createdAt: 'desc' },
          skip,
          take: pageSize,
          select: {
            id: true,
            runId: true,
            workflowId: true,
            workflowName: true,
            status: true,
            duration: true,
            error: true,
            createdAt: true,
          },
        }),
      ]);
      if (!exists) throw new NotFoundException('User not found.');
      return {
        rows: rows.map((r) => ({
          id: r.id,
          kind: 'workflow' as const,
          targetId: r.workflowId,
          targetName: r.workflowName || r.workflowId,
          status: normalizeRunStatus(r.status),
          durationMs: parseDurationMs(r.duration),
          startedAt: r.createdAt.toISOString(),
          error: truncateError(r.error),
          provider: null,
          modelId: null,
          totalTokens: null,
        })),
        total,
        page,
        pageSize,
      };
    }

    // automation
    const [exists, automations] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.automation.findMany({
        where: { userId: id },
        select: { id: true, name: true, targetType: true, targetId: true },
      }),
    ]);
    if (!exists) throw new NotFoundException('User not found.');
    if (automations.length === 0) {
      return { rows: [], total: 0, page, pageSize };
    }
    const autoMap = new Map(automations.map((a) => [a.id, a]));
    const crewStudioIds = automations
      .filter((a) => a.targetType === 'crewstudio')
      .map((a) => a.id);

    const paged = await queryPagedUserAutomationRuns(this.prisma, {
      automationIds: automations.map((a) => a.id),
      crewStudioIds,
      skip,
      limit: pageSize,
    });

    return {
      rows: paged.rows.map((r) => {
        const auto = autoMap.get(r.automationId);
        return {
          id: r.id,
          kind: 'automation' as const,
          targetId: auto?.targetId ?? r.automationId,
          targetName: auto?.name ?? 'Automation',
          status: r.status,
          durationMs: r.durationMs,
          startedAt: r.startedAt.toISOString(),
          error: r.error,
          provider: null,
          modelId: null,
          totalTokens: null,
        };
      }),
      total: paged.total,
      page,
      pageSize,
    };
  }

  async getUserAutomations(rawId: string) {
    const id = this.assertObjectId(rawId, 'user id');

    const [exists, automations] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.automation.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          status: true,
          trigger: true,
          scheduleLabel: true,
          targetType: true,
          targetId: true,
          executionMode: true,
          createdAt: true,
        },
      }),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    if (automations.length === 0) return { rows: [] };

    const crewStudioIds = automations
      .filter((a) => a.targetType === 'crewstudio')
      .map((a) => a.id);
    const stats = await aggregateAutomationRunStatsByAutomation(this.prisma, {
      automationIds: automations.map((a) => a.id),
      crewStudioIds,
    });

    return {
      rows: automations.map((a) => {
        const s = stats.get(a.id);
        return {
          id: a.id,
          name: a.name,
          status: normalizeLower(a.status) || 'draft',
          trigger: a.trigger,
          scheduleLabel: a.scheduleLabel ?? null,
          targetType: a.targetType,
          targetId: a.targetId,
          executionMode: normalizeLower(a.executionMode) || 'cloud',
          isSample: isSampleAutomation(a),
          createdAt: a.createdAt.toISOString(),
          runs: {
            total: s?.total ?? 0,
            success: s?.success ?? 0,
            failed: s?.failed ?? 0,
            notExecuted: s?.notExecuted ?? 0,
          },
          lastRunAt: toIso(s?.lastRunAt),
        };
      }),
    };
  }

  async getUserConnections(rawId: string) {
    const id = this.assertObjectId(rawId, 'user id');

    const [exists, llm, tools, apiTokens] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.llmConnection.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          providerId: true,
          name: true,
          modelId: true,
          isEnabled: true,
          isDefault: true,
          testStatus: true,
          lastTested: true,
          latencyMs: true,
        },
      }),
      this.prisma.toolConnection.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          toolId: true,
          name: true,
          type: true,
          status: true,
          lastTested: true,
          latencyMs: true,
        },
      }),
      this.prisma.apiToken.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          scopes: true,
          expiresAt: true,
          lastUsedAt: true,
          createdAt: true,
        },
      }),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    return {
      llm: llm.map((c) => ({
        id: c.id,
        providerId: c.providerId,
        name: c.name ?? null,
        modelId: c.modelId ?? null,
        isEnabled: c.isEnabled,
        isDefault: c.isDefault,
        testStatus: normalizeLower(c.testStatus),
        lastTested: toIso(c.lastTested),
        latencyMs: c.latencyMs ?? null,
      })),
      tools: tools.map((t) => ({
        id: t.id,
        toolId: t.toolId,
        name: t.name ?? null,
        type: t.type ?? null,
        status: normalizeLower(t.status) || 'configured',
        lastTested: toIso(t.lastTested),
        latencyMs: t.latencyMs ?? null,
      })),
      apiTokens: apiTokens.map((t) => ({
        id: t.id,
        name: t.name,
        scopes: Array.isArray(t.scopes) ? t.scopes : [],
        expiresAt: toIso(t.expiresAt),
        lastUsedAt: toIso(t.lastUsedAt),
        createdAt: t.createdAt.toISOString(),
      })),
    };
  }

  async getUserChats(rawId: string) {
    const id = this.assertObjectId(rawId, 'user id');

    const [exists, threads, agentNameById] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.chatThread.findMany({
        where: { userId: id },
        select: { id: true, agentId: true, updatedAt: true },
      }),
      getCachedEntityNameMap(this.prisma),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    if (threads.length === 0) {
      return {
        threads: 0,
        messages: 0,
        feedback: { positive: 0, negative: 0 },
        byAgent: [],
      };
    }

    const threadIds = threads.map((t) => t.id);
    const threadAgent = new Map(threads.map((t) => [t.id, t.agentId || 'unknown']));
    const byAgentMap = new Map<
      string,
      { agentId: string; agentName: string; threads: number; messages: number; lastAt: Date | null }
    >();

    for (const t of threads) {
      const aid = t.agentId || 'unknown';
      const entry = byAgentMap.get(aid) ?? {
        agentId: aid,
        agentName: agentNameById.get(aid) || (aid === 'unknown' ? 'General' : aid),
        threads: 0,
        messages: 0,
        lastAt: null,
      };
      entry.threads++;
      if (!entry.lastAt || t.updatedAt.getTime() > entry.lastAt.getTime()) {
        entry.lastAt = t.updatedAt;
      }
      byAgentMap.set(aid, entry);
    }

    let totalMessages = 0;
    let positive = 0;
    let negative = 0;

    if (typeof (this.prisma.chatMessage as any)?.aggregateRaw === 'function') {
      const raw = (await this.prisma.chatMessage.aggregateRaw({
        pipeline: [
          { $match: { chatThreadId: { $in: threadIds.map((tid) => ({ $oid: tid })) } } },
          {
            $group: {
              _id: '$chatThreadId',
              count: { $sum: 1 },
              positive: {
                $sum: {
                  $cond: [
                    { $eq: [{ $toLower: { $ifNull: ['$feedback', ''] } }, 'positive'] },
                    1,
                    0,
                  ],
                },
              },
              negative: {
                $sum: {
                  $cond: [
                    { $eq: [{ $toLower: { $ifNull: ['$feedback', ''] } }, 'negative'] },
                    1,
                    0,
                  ],
                },
              },
              lastAt: { $max: '$createdAt' },
            },
          },
        ],
      })) as unknown as any[];

      for (const row of raw ?? []) {
        const count = unwrapNumber(row.count);
        const pos = unwrapNumber(row.positive);
        const neg = unwrapNumber(row.negative);
        const lastAt = unwrapDate(row.lastAt);
        totalMessages += count;
        positive += pos;
        negative += neg;
        const aid = threadAgent.get(unwrapOid(row._id)) || 'unknown';
        const entry = byAgentMap.get(aid);
        if (entry) {
          entry.messages += count;
          if (lastAt && (!entry.lastAt || lastAt.getTime() > entry.lastAt.getTime())) {
            entry.lastAt = lastAt;
          }
        }
      }
    } else {
      const messages = await this.prisma.chatMessage.findMany({
        where: { chatThreadId: { in: threadIds } },
        select: { chatThreadId: true, feedback: true, createdAt: true },
      });
      totalMessages = messages.length;
      for (const m of messages) {
        const fb = normalizeLower(m.feedback);
        if (fb === 'positive') positive++;
        else if (fb === 'negative') negative++;
        const aid = threadAgent.get(m.chatThreadId) || 'unknown';
        const entry = byAgentMap.get(aid);
        if (entry) {
          entry.messages++;
          if (!entry.lastAt || m.createdAt.getTime() > entry.lastAt.getTime()) {
            entry.lastAt = m.createdAt;
          }
        }
      }
    }

    return {
      threads: threads.length,
      messages: totalMessages,
      feedback: { positive, negative },
      byAgent: Array.from(byAgentMap.values())
        .sort((a, b) => b.messages - a.messages || b.threads - a.threads)
        .map((e) => ({
          agentId: e.agentId,
          agentName: e.agentName,
          threads: e.threads,
          messages: e.messages,
          lastAt: toIso(e.lastAt),
        })),
    };
  }

  async getUserNotes(rawId: string) {
    const id = this.assertObjectId(rawId, 'user id');

    const [exists, notes] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { id: true } }),
      this.prisma.adminNote.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          body: true,
          authorId: true,
          createdAt: true,
          author: { select: { email: true } },
        },
      }),
    ]);
    if (!exists) throw new NotFoundException('User not found.');

    return {
      rows: notes.map((n) => ({
        id: n.id,
        body: n.body,
        authorId: n.authorId,
        authorEmail: n.author?.email ?? null,
        createdAt: n.createdAt.toISOString(),
      })),
    };
  }

  async createUserNote(rawId: string, body: string, actor: StaffUserContext) {
    const id = this.assertObjectId(rawId, 'user id');
    const trimmed = (body || '').trim();
    if (!trimmed) {
      throw new BadRequestException('Note body is required.');
    }
    await this.ensureUserExists(id);

    const note = await this.prisma.adminNote.create({
      data: {
        userId: id,
        authorId: actor.id,
        body: trimmed,
      },
      select: {
        id: true,
        body: true,
        authorId: true,
        createdAt: true,
      },
    });

    return {
      id: note.id,
      body: note.body,
      authorId: note.authorId,
      authorEmail: actor.email,
      createdAt: note.createdAt.toISOString(),
    };
  }

  async deleteUserNote(rawId: string, rawNoteId: string, actor: StaffUserContext) {
    const userId = this.assertObjectId(rawId, 'user id');
    const noteId = this.assertObjectId(rawNoteId, 'note id');

    const note = await this.prisma.adminNote.findUnique({
      where: { id: noteId },
      select: { id: true, userId: true, authorId: true },
    });
    if (!note || note.userId !== userId) {
      throw new NotFoundException('Note not found.');
    }
    if (note.authorId !== actor.id && actor.staffRole !== 'admin') {
      throw new ForbiddenException('You can only delete your own notes.');
    }

    await this.prisma.adminNote.delete({ where: { id: noteId } });
    return { ok: true };
  }

  async listOrganizations(query: Record<string, any>) {
    const { page, pageSize } = parsePagination(query.page, query.pageSize, 25);
    const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
    const sort = typeof query.sort === 'string' ? query.sort : 'createdAt';
    const order = parseSortOrder(query.order, 'desc');

    const orgs = await this.prisma.organization.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        website: true,
        industry: true,
        createdAt: true,
        _count: { select: { users: true, agents: true, workflows: true } },
      },
    });

    let rows = orgs.map((o) => ({
      id: o.id,
      name: o.name,
      slug: o.slug,
      website: o.website ?? null,
      industry: o.industry ?? null,
      createdAt: o.createdAt.toISOString(),
      members: o._count?.users ?? 0,
      agents: o._count?.agents ?? 0,
      workflows: o._count?.workflows ?? 0,
      _createdAt: o.createdAt,
    }));

    if (search) {
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(search) ||
          r.slug.toLowerCase().includes(search) ||
          (r.industry || '').toLowerCase().includes(search) ||
          (r.website || '').toLowerCase().includes(search),
      );
    }

    rows.sort((a, b) => {
      switch (sort) {
        case 'name':
          return compareNullable(a.name, b.name, order);
        case 'members':
          return compareNullable(a.members, b.members, order);
        case 'createdAt':
        default:
          return compareNullable(a._createdAt, b._createdAt, order);
      }
    });

    return paginateArray(
      rows.map(({ _createdAt, ...rest }) => rest),
      page,
      pageSize,
    );
  }

  async getOrganization(rawId: string) {
    const id = this.assertObjectId(rawId, 'organization id');
    const [org, members] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          slug: true,
          website: true,
          industry: true,
          logoUrl: true,
          createdAt: true,
          _count: { select: { agents: true, workflows: true } },
        },
      }),
      this.buildFilteredUserRows({ sort: 'createdAt', order: 'desc' }, id),
    ]);
    if (!org) throw new NotFoundException('Organization not found.');
    const workflowRuns30d = members.reduce((sum, m) => sum + m.counts.workflowRuns30d, 0);
    const agentRuns30d = members.reduce((sum, m) => sum + m.counts.agentRuns30d, 0);

    return {
      organization: {
        id: org.id,
        name: org.name,
        slug: org.slug,
        website: org.website ?? null,
        industry: org.industry ?? null,
        logoUrl: org.logoUrl ?? null,
        createdAt: org.createdAt.toISOString(),
      },
      members,
      counts: {
        agents: org._count?.agents ?? 0,
        workflows: org._count?.workflows ?? 0,
        workflowRuns30d,
        agentRuns30d,
      },
    };
  }
}

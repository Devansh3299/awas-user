import type { RunStatus } from './admin.constants';
import {
  deriveAutomationRunOutcome,
  formatDayKey,
  isSampleAutomationRun,
  truncateError,
} from './admin.helpers';

export function unwrapOid(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as any).$oid === 'string') {
    return (value as any).$oid;
  }
  return String(value ?? '');
}

export function unwrapDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw =
    typeof value === 'object' && (value as any).$date !== undefined
      ? (value as any).$date
      : value;
  const d = new Date(raw as string | number);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function unwrapNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.$numberInt !== undefined) return Number(obj.$numberInt) || 0;
    if (obj.$numberLong !== undefined) return Number(obj.$numberLong) || 0;
    if (obj.$numberDouble !== undefined) return Number(obj.$numberDouble) || 0;
  }
  return Number(value) || 0;
}

function toOidList(ids: string[]) {
  return ids.map((id) => ({ $oid: id }));
}

function hasAggregateRaw(prisma: any): boolean {
  return typeof prisma?.automationRun?.aggregateRaw === 'function';
}

/** Excludes legacy seeded sample automation runs where `result` is an object with non-empty `target`. */
const NOT_SAMPLE_RUN_EXPR = {
  $not: {
    $and: [
      { $eq: [{ $type: '$result' }, 'object'] },
      { $ne: [{ $ifNull: ['$result.target', ''] }, ''] },
    ],
  },
};

/**
 * Mirrors `deriveAutomationRunOutcome` inside MongoDB so multi-hundred-KB
 * `AutomationRun.result` JSON blobs never cross the network.
 */
function buildOutcomeExpr(crewStudioIds: string[]) {
  const branches: any[] = [];
  if (crewStudioIds.length > 0) {
    branches.push({
      case: { $in: ['$automationId', toOidList(crewStudioIds)] },
      then: 'not_executed',
    });
  }
  const normalizedStatus = {
    $toLower: { $trim: { input: { $ifNull: ['$status', ''] } } },
  };
  const trimmedError = {
    $trim: { input: { $ifNull: ['$error', ''] } },
  };
  branches.push(
    {
      case: {
        $and: [
          { $eq: [{ $type: '$result' }, 'object'] },
          {
            $or: [
              { $eq: ['$result.simulated', true] },
              { $eq: ['$result.success', false] },
            ],
          },
        ],
      },
      then: 'failed',
    },
    { case: { $in: [normalizedStatus, ['failed', 'error']] }, then: 'failed' },
    { case: { $eq: [normalizedStatus, 'running'] }, then: 'running' },
    { case: { $in: [normalizedStatus, ['stopped', 'canceled', 'cancelled']] }, then: 'stopped' },
    {
      case: { $in: [normalizedStatus, ['success', 'completed']] },
      then: { $cond: [{ $ne: [trimmedError, ''] }, 'failed', 'success'] },
    },
  );
  return { $switch: { branches, default: 'unknown' } };
}

export interface AutomationOverviewAgg {
  daily: Array<{ automationId: string; date: string; outcome: RunStatus; count: number }>;
  manualActive: Array<{ automationId: string; date: string }>;
}

export async function aggregateAutomationRunOverview(
  prisma: any,
  params: { since: Date; tz: string; crewStudioIds?: string[] },
): Promise<AutomationOverviewAgg> {
  const crewStudioIds = params.crewStudioIds ?? [];
  if (hasAggregateRaw(prisma)) {
    const outcomeExpr = buildOutcomeExpr(crewStudioIds);
    const runPipeline = (tz: string) =>
      prisma.automationRun.aggregateRaw({
        pipeline: [
          {
            $match: {
              startedAt: { $gte: { $date: params.since.toISOString() } },
              $expr: NOT_SAMPLE_RUN_EXPR,
            },
          },
          {
            $project: {
              automationId: 1,
              triggerSource: 1,
              date: {
                $dateToString: { format: '%Y-%m-%d', date: '$startedAt', timezone: tz },
              },
              outcome: outcomeExpr,
            },
          },
          {
            $facet: {
              daily: [
                {
                  $group: {
                    _id: { automationId: '$automationId', date: '$date', outcome: '$outcome' },
                    count: { $sum: 1 },
                  },
                },
              ],
              manualActive: [
                { $match: { triggerSource: 'manual' } },
                { $group: { _id: { automationId: '$automationId', date: '$date' } } },
              ],
            },
          },
        ],
      });

    let raw: any[];
    try {
      raw = (await runPipeline(params.tz)) as any[];
    } catch {
      raw = (await runPipeline('UTC')) as any[];
    }
    const facet = raw?.[0] ?? { daily: [], manualActive: [] };
    return {
      daily: (facet.daily ?? []).map((row: any) => ({
        automationId: unwrapOid(row._id?.automationId),
        date: String(row._id?.date ?? ''),
        outcome: (row._id?.outcome ?? 'unknown') as RunStatus,
        count: unwrapNumber(row.count),
      })),
      manualActive: (facet.manualActive ?? []).map((row: any) => ({
        automationId: unwrapOid(row._id?.automationId),
        date: String(row._id?.date ?? ''),
      })),
    };
  }

  // Fallback for mocked Prisma clients without aggregateRaw
  const crewSet = new Set(crewStudioIds);
  const runs = await prisma.automationRun.findMany({
    where: { startedAt: { gte: params.since } },
    select: {
      automationId: true,
      status: true,
      triggerSource: true,
      result: true,
      error: true,
      startedAt: true,
    },
  });
  const dailyMap = new Map<
    string,
    { automationId: string; date: string; outcome: RunStatus; count: number }
  >();
  const manualSet = new Set<string>();
  const manualActive: Array<{ automationId: string; date: string }> = [];
  for (const run of runs) {
    if (isSampleAutomationRun(run)) continue;
    const date = formatDayKey(run.startedAt, params.tz);
    const outcome = deriveAutomationRunOutcome(
      run,
      crewSet.has(run.automationId) ? { targetType: 'crewstudio' } : null,
    );
    const dk = `${run.automationId}|${date}|${outcome}`;
    const entry = dailyMap.get(dk) ?? { automationId: run.automationId, date, outcome, count: 0 };
    entry.count++;
    dailyMap.set(dk, entry);
    if (run.triggerSource === 'manual') {
      const mk = `${run.automationId}|${date}`;
      if (!manualSet.has(mk)) {
        manualSet.add(mk);
        manualActive.push({ automationId: run.automationId, date });
      }
    }
  }
  return { daily: Array.from(dailyMap.values()), manualActive };
}

export interface AutomationRunStats {
  total: number;
  success: number;
  failed: number;
  notExecuted: number;
  lastRunAt: Date | null;
}

export async function aggregateAutomationRunStatsByAutomation(
  prisma: any,
  params: { automationIds: string[]; crewStudioIds: string[] },
): Promise<Map<string, AutomationRunStats>> {
  const map = new Map<string, AutomationRunStats>();
  if (params.automationIds.length === 0) return map;

  if (hasAggregateRaw(prisma)) {
    const raw = (await prisma.automationRun.aggregateRaw({
      pipeline: [
        {
          $match: {
            automationId: { $in: toOidList(params.automationIds) },
            $expr: NOT_SAMPLE_RUN_EXPR,
          },
        },
        {
          $project: {
            automationId: 1,
            startedAt: 1,
            outcome: buildOutcomeExpr(params.crewStudioIds),
          },
        },
        {
          $group: {
            _id: '$automationId',
            total: { $sum: 1 },
            success: { $sum: { $cond: [{ $eq: ['$outcome', 'success'] }, 1, 0] } },
            failed: { $sum: { $cond: [{ $eq: ['$outcome', 'failed'] }, 1, 0] } },
            notExecuted: { $sum: { $cond: [{ $eq: ['$outcome', 'not_executed'] }, 1, 0] } },
            lastRunAt: { $max: '$startedAt' },
          },
        },
      ],
    })) as any[];

    for (const row of raw ?? []) {
      map.set(unwrapOid(row._id), {
        total: unwrapNumber(row.total),
        success: unwrapNumber(row.success),
        failed: unwrapNumber(row.failed),
        notExecuted: unwrapNumber(row.notExecuted),
        lastRunAt: unwrapDate(row.lastRunAt),
      });
    }
    return map;
  }

  const crewSet = new Set(params.crewStudioIds);
  const runs = await prisma.automationRun.findMany({
    where: { automationId: { in: params.automationIds } },
    select: { automationId: true, status: true, result: true, error: true, startedAt: true },
  });
  for (const run of runs) {
    if (isSampleAutomationRun(run)) continue;
    const outcome = deriveAutomationRunOutcome(
      run,
      crewSet.has(run.automationId) ? { targetType: 'crewstudio' } : null,
    );
    const entry = map.get(run.automationId) ?? {
      total: 0,
      success: 0,
      failed: 0,
      notExecuted: 0,
      lastRunAt: null,
    };
    entry.total++;
    if (outcome === 'success') entry.success++;
    else if (outcome === 'failed') entry.failed++;
    else if (outcome === 'not_executed') entry.notExecuted++;
    if (!entry.lastRunAt || run.startedAt.getTime() > entry.lastRunAt.getTime()) {
      entry.lastRunAt = run.startedAt;
    }
    map.set(run.automationId, entry);
  }
  return map;
}

export interface ProjectedAutomationRun {
  id: string;
  automationId: string;
  status: RunStatus;
  durationMs: number | null;
  startedAt: Date;
  error: string | null;
}

export async function queryPagedUserAutomationRuns(
  prisma: any,
  params: { automationIds: string[]; crewStudioIds: string[]; skip: number; limit: number },
): Promise<{ total: number; rows: ProjectedAutomationRun[] }> {
  if (params.automationIds.length === 0) return { total: 0, rows: [] };

  if (hasAggregateRaw(prisma)) {
    const raw = (await prisma.automationRun.aggregateRaw({
      pipeline: [
        {
          $match: {
            automationId: { $in: toOidList(params.automationIds) },
            $expr: NOT_SAMPLE_RUN_EXPR,
          },
        },
        {
          $facet: {
            meta: [{ $count: 'total' }],
            rows: [
              { $sort: { startedAt: -1 } },
              { $skip: params.skip },
              { $limit: params.limit },
              {
                $project: {
                  _id: 1,
                  automationId: 1,
                  durationMs: 1,
                  startedAt: 1,
                  error: 1,
                  outcome: buildOutcomeExpr(params.crewStudioIds),
                },
              },
            ],
          },
        },
      ],
    })) as any[];

    const facet = raw?.[0] ?? { meta: [], rows: [] };
    const total = unwrapNumber(facet.meta?.[0]?.total ?? 0);
    const rows: ProjectedAutomationRun[] = (facet.rows ?? []).map((r: any) => ({
      id: unwrapOid(r._id),
      automationId: unwrapOid(r.automationId),
      status: (r.outcome ?? 'unknown') as RunStatus,
      durationMs:
        r.durationMs === null || r.durationMs === undefined ? null : unwrapNumber(r.durationMs),
      startedAt: unwrapDate(r.startedAt) ?? new Date(0),
      error: truncateError(typeof r.error === 'string' ? r.error : null),
    }));
    return { total, rows };
  }

  const crewSet = new Set(params.crewStudioIds);
  const allRuns = await prisma.automationRun.findMany({
    where: { automationId: { in: params.automationIds } },
    orderBy: { startedAt: 'desc' },
    select: {
      id: true,
      automationId: true,
      status: true,
      durationMs: true,
      startedAt: true,
      error: true,
      result: true,
    },
  });
  const filtered = allRuns
    .filter((r: any) => !isSampleAutomationRun(r))
    .map((r: any) => ({
      id: r.id,
      automationId: r.automationId,
      status: deriveAutomationRunOutcome(
        r,
        crewSet.has(r.automationId) ? { targetType: 'crewstudio' } : null,
      ),
      durationMs: typeof r.durationMs === 'number' ? r.durationMs : null,
      startedAt: r.startedAt,
      error: truncateError(r.error),
    }));
  return {
    total: filtered.length,
    rows: filtered.slice(params.skip, params.skip + params.limit),
  };
}

export async function queryFailedAutomationRuns(
  prisma: any,
  params: { since: Date; crewStudioIds: string[]; skip?: number; limit: number },
): Promise<{ total: number; rows: ProjectedAutomationRun[] }> {
  const skip = params.skip ?? 0;

  if (hasAggregateRaw(prisma)) {
    const outcomeExpr = buildOutcomeExpr(params.crewStudioIds);
    const matchStage = {
      $match: {
        startedAt: { $gte: { $date: params.since.toISOString() } },
        $expr: {
          $and: [NOT_SAMPLE_RUN_EXPR, { $eq: [outcomeExpr, 'failed'] }],
        },
      },
    };

    if (params.limit <= 0) {
      const countRaw = (await prisma.automationRun.aggregateRaw({
        pipeline: [matchStage, { $count: 'total' }],
      })) as any[];
      return { total: unwrapNumber(countRaw?.[0]?.total ?? 0), rows: [] };
    }

    const raw = (await prisma.automationRun.aggregateRaw({
      pipeline: [
        matchStage,
        {
          $facet: {
            meta: [{ $count: 'total' }],
            rows: [
              { $sort: { startedAt: -1 } },
              ...(skip > 0 ? [{ $skip: skip }] : []),
              { $limit: params.limit },
              {
                $project: {
                  _id: 1,
                  automationId: 1,
                  durationMs: 1,
                  startedAt: 1,
                  error: 1,
                },
              },
            ],
          },
        },
      ],
    })) as any[];

    const facet = raw?.[0] ?? { meta: [], rows: [] };
    const total = unwrapNumber(facet.meta?.[0]?.total ?? 0);
    const rows: ProjectedAutomationRun[] = (facet.rows ?? []).map((r: any) => ({
      id: unwrapOid(r._id),
      automationId: unwrapOid(r.automationId),
      status: 'failed',
      durationMs:
        r.durationMs === null || r.durationMs === undefined ? null : unwrapNumber(r.durationMs),
      startedAt: unwrapDate(r.startedAt) ?? new Date(0),
      error: truncateError(typeof r.error === 'string' ? r.error : null),
    }));
    return { total, rows };
  }

  const crewSet = new Set(params.crewStudioIds);
  const runs = await prisma.automationRun.findMany({
    where: { startedAt: { gte: params.since } },
    orderBy: { startedAt: 'desc' },
    select: {
      id: true,
      automationId: true,
      status: true,
      durationMs: true,
      error: true,
      result: true,
      startedAt: true,
    },
  });
  const failed = runs
    .filter(
      (r: any) =>
        !isSampleAutomationRun(r) &&
        deriveAutomationRunOutcome(
          r,
          crewSet.has(r.automationId) ? { targetType: 'crewstudio' } : null,
        ) === 'failed',
    )
    .map((r: any) => ({
      id: r.id,
      automationId: r.automationId,
      status: 'failed' as const,
      durationMs: typeof r.durationMs === 'number' ? r.durationMs : null,
      startedAt: r.startedAt,
      error: truncateError(r.error),
    }));
  return {
    total: failed.length,
    rows: params.limit > 0 ? failed.slice(skip, skip + params.limit) : [],
  };
}

export async function queryManualAutomationRunDates(
  prisma: any,
  params: { automationIds: string[]; since?: Date },
): Promise<Array<{ automationId: string; startedAt: Date }>> {
  if (params.automationIds.length === 0) return [];

  if (hasAggregateRaw(prisma)) {
    const match: Record<string, any> = {
      automationId: { $in: toOidList(params.automationIds) },
      triggerSource: 'manual',
      $expr: NOT_SAMPLE_RUN_EXPR,
    };
    if (params.since) {
      match.startedAt = { $gte: { $date: params.since.toISOString() } };
    }
    const raw = (await prisma.automationRun.aggregateRaw({
      pipeline: [{ $match: match }, { $project: { _id: 0, automationId: 1, startedAt: 1 } }],
    })) as any[];
    return (raw ?? [])
      .map((r: any) => ({
        automationId: unwrapOid(r.automationId),
        startedAt: unwrapDate(r.startedAt),
      }))
      .filter((r): r is { automationId: string; startedAt: Date } => r.startedAt !== null);
  }

  const runs = await prisma.automationRun.findMany({
    where: {
      automationId: { in: params.automationIds },
      triggerSource: 'manual',
      ...(params.since ? { startedAt: { gte: params.since } } : {}),
    },
    select: { automationId: true, result: true, startedAt: true },
  });
  return runs
    .filter((r: any) => !isSampleAutomationRun(r))
    .map((r: any) => ({ automationId: r.automationId, startedAt: r.startedAt }));
}

export async function aggregateMaxManualAutomationRunByAutomation(
  prisma: any,
  automationIds: string[],
): Promise<Map<string, Date>> {
  const map = new Map<string, Date>();
  if (automationIds.length === 0) return map;

  if (hasAggregateRaw(prisma)) {
    const raw = (await prisma.automationRun.aggregateRaw({
      pipeline: [
        {
          $match: {
            automationId: { $in: toOidList(automationIds) },
            triggerSource: 'manual',
            $expr: NOT_SAMPLE_RUN_EXPR,
          },
        },
        { $group: { _id: '$automationId', lastAt: { $max: '$startedAt' } } },
      ],
    })) as any[];
    for (const r of raw ?? []) {
      const d = unwrapDate(r.lastAt);
      if (d) map.set(unwrapOid(r._id), d);
    }
    return map;
  }

  const runs = await queryManualAutomationRunDates(prisma, { automationIds });
  for (const r of runs) {
    const prev = map.get(r.automationId);
    if (!prev || r.startedAt.getTime() > prev.getTime()) {
      map.set(r.automationId, r.startedAt);
    }
  }
  return map;
}

const ENTITY_NAME_CACHE_TTL_MS = 30_000;
const entityNameCache = new WeakMap<object, { expiresAt: number; map: Map<string, string> }>();

/**
 * Short-TTL (30s) WeakMap-keyed map of agent/workflow IDs to friendly names.
 * Scoped per PrismaClient instance so isolated test mocks never share cached state.
 */
export async function getCachedEntityNameMap(prisma: any): Promise<Map<string, string>> {
  const now = Date.now();
  const cached = prisma && typeof prisma === 'object' ? entityNameCache.get(prisma) : undefined;
  if (cached && cached.expiresAt > now) {
    return cached.map;
  }

  const [agents, workflows] = await Promise.all([
    prisma.agent.findMany({ select: { mastraAgentId: true, name: true } }),
    prisma.workflow.findMany({
      select: { workflowId: true, mastraWorkflowId: true, name: true },
    }),
  ]);
  const map = new Map<string, string>([
    ['studio-chat-agent', 'Studio Chat'],
    ['agent-builder-agent', 'Agent Builder'],
  ]);
  for (const a of agents ?? []) {
    if (a.mastraAgentId && a.name) map.set(a.mastraAgentId, a.name);
  }
  for (const w of workflows ?? []) {
    if (w.workflowId && w.name) map.set(w.workflowId, w.name);
    if (w.mastraWorkflowId && w.name) map.set(w.mastraWorkflowId, w.name);
  }

  if (prisma && typeof prisma === 'object') {
    entityNameCache.set(prisma, { expiresAt: now + ENTITY_NAME_CACHE_TTL_MS, map });
  }
  return map;
}

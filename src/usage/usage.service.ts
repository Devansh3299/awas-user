import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { touchUserLastActive } from '../admin/admin-activity.util';

export interface RecordUsageInput {
  userId?: string | null;
  entityType: 'agent' | 'workflow' | 'automation' | 'tool';
  entityId: string;
  entityName?: string;
  provider?: string;
  modelId?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  latencyMs?: number;
  costUsd?: number;
  status?: 'Success' | 'Failed';
}

const DEFAULT_COST_PER_1K_TOKENS_USD = 0.0005;

@Injectable()
export class UsageService {
  constructor(private readonly prisma: PrismaService) {}

  async recordEvent(input: RecordUsageInput): Promise<void> {
    if (!input.userId || input.userId === 'anonymous') return;
    try {
      const promptTokens = Math.max(0, Math.round(Number(input.promptTokens || 0)));
      const completionTokens = Math.max(0, Math.round(Number(input.completionTokens || 0)));
      const totalTokens = Math.max(
        promptTokens + completionTokens,
        Math.round(Number(input.totalTokens || 0)),
      );
      const latencyMs = Math.max(0, Math.round(Number(input.latencyMs || 0)));
      const costUsd =
        typeof input.costUsd === 'number' && Number.isFinite(input.costUsd)
          ? input.costUsd
          : Number(((totalTokens / 1000) * DEFAULT_COST_PER_1K_TOKENS_USD).toFixed(6));

      await this.prisma.usageEvent.create({
        data: {
          userId: input.userId,
          entityType: input.entityType,
          entityId: input.entityId,
          entityName: input.entityName || input.entityId,
          provider: input.provider || null,
          modelId: input.modelId || null,
          promptTokens,
          completionTokens,
          totalTokens,
          latencyMs,
          costUsd,
          status: input.status || 'Success',
        },
      });
      if (input.entityType !== 'automation') {
        await touchUserLastActive(this.prisma, input.userId);
      }
    } catch {
      // Usage recording must never block execution
    }
  }

  private calcTrend(current: number, previous: number): number | null {
    if (previous === 0) {
      return current > 0 ? 100 : 0;
    }
    return Math.round(((current - previous) / previous) * 100);
  }

  async getSummary(userId: string, periodRaw = '30d') {
    const days = periodRaw === '7d' ? 7 : periodRaw === '90d' ? 90 : 30;
    const period = `${days}d`;

    const now = new Date();
    const startCurrent = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const startPrev = new Date(startCurrent.getTime() - days * 24 * 60 * 60 * 1000);

    // Fetch UsageEvents first with a narrow projection; only query legacy fallback tables if empty
    const usageEvents = await this.prisma.usageEvent.findMany({
      where: { userId, createdAt: { gte: startPrev } },
      select: {
        createdAt: true,
        entityId: true,
        entityName: true,
        totalTokens: true,
        latencyMs: true,
        costUsd: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });

    type UnifiedEvent = {
      timestamp: Date;
      entityId: string;
      entityName: string;
      tokens: number;
      latencyMs: number;
      costUsd: number;
    };

    const records: UnifiedEvent[] = [];

    if (usageEvents.length > 0) {
      for (const e of usageEvents) {
        records.push({
          timestamp: e.createdAt,
          entityId: e.entityId,
          entityName: e.entityName || e.entityId,
          tokens: e.totalTokens,
          latencyMs: e.latencyMs,
          costUsd: e.costUsd,
        });
      }
    } else {
      // Backfill view seamlessly from historical DB runs/messages only when UsageEvent is empty
      const [automationRuns, workflowRuns, chatMessages] = await Promise.all([
        this.prisma.automationRun.findMany({
          where: {
            automation: { userId },
            startedAt: { gte: startPrev },
          },
          select: {
            automationId: true,
            startedAt: true,
            durationMs: true,
            automation: { select: { name: true, targetId: true } },
          },
          orderBy: { startedAt: 'desc' },
          take: 2000,
        }),
        this.prisma.workflowRun.findMany({
          where: { userId, startedAt: { gte: startPrev } },
          select: {
            workflowId: true,
            workflowName: true,
            metrics: true,
            startedAt: true,
          },
          orderBy: { startedAt: 'desc' },
          take: 2000,
        }),
        this.prisma.chatMessage.findMany({
          where: {
            role: 'assistant',
            thread: { userId },
            createdAt: { gte: startPrev },
          },
          select: {
            createdAt: true,
            usage: true,
            thread: { select: { agentId: true, title: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 2000,
        }),
      ]);

      for (const r of automationRuns) {
        records.push({
          timestamp: r.startedAt,
          entityId: r.automation?.targetId || r.automationId,
          entityName: r.automation?.name || 'Automation',
          tokens: 0,
          latencyMs: r.durationMs || 0,
          costUsd: 0,
        });
      }
      for (const wr of workflowRuns) {
        const m = (wr.metrics || {}) as Record<string, any>;
        const tokens = Number(m.totalTokens || 0);
        const costParsed =
          typeof m.cost === 'string'
            ? parseFloat(m.cost.replace(/[^0-9.]/g, '')) || 0
            : Number(m.cost || 0);
        const durSec =
          typeof m.duration === 'string'
            ? parseFloat(m.duration.replace(/[^0-9.]/g, '')) || 0
            : 0;
        records.push({
          timestamp: wr.startedAt,
          entityId: wr.workflowId,
          entityName: wr.workflowName || wr.workflowId,
          tokens,
          latencyMs: Math.round(durSec * 1000),
          costUsd: costParsed,
        });
      }
      for (const msg of chatMessages) {
        const u = (msg.usage || {}) as Record<string, any>;
        const tokens = Number(u.totalTokens || (Number(u.promptTokens || 0) + Number(u.completionTokens || 0)) || 0);
        records.push({
          timestamp: msg.createdAt,
          entityId: msg.thread?.agentId || 'assistant',
          entityName: msg.thread?.agentId || msg.thread?.title || 'Agent Chat',
          tokens,
          latencyMs: Number(u.latencyMs || 0),
          costUsd: Number(((tokens / 1000) * DEFAULT_COST_PER_1K_TOKENS_USD).toFixed(6)),
        });
      }
    }

    const currentEvents = records.filter((r) => r.timestamp >= startCurrent);
    const prevEvents = records.filter(
      (r) => r.timestamp >= startPrev && r.timestamp < startCurrent,
    );

    const sumStats = (list: UnifiedEvent[]) => {
      const runs = list.length;
      const tokens = list.reduce((acc, r) => acc + r.tokens, 0);
      const costUsd = list.reduce((acc, r) => acc + r.costUsd, 0);
      const withLatency = list.filter((r) => r.latencyMs > 0);
      const avgLatencyMs =
        withLatency.length > 0
          ? Math.round(
              withLatency.reduce((acc, r) => acc + r.latencyMs, 0) /
                withLatency.length,
            )
          : 0;
      return { runs, tokens, costUsd: Number(costUsd.toFixed(4)), avgLatencyMs };
    };

    const curr = sumStats(currentEvents);
    const prev = sumStats(prevEvents);

    // Build daily buckets across requested period (max 30 visual bars for 90d via 3-day buckets or daily for 7d/30d)
    const bucketCount = days === 90 ? 30 : days;
    const bucketSpanMs = (days * 24 * 60 * 60 * 1000) / bucketCount;
    const dailySeries = Array.from({ length: bucketCount }, (_, i) => {
      const bucketStart = new Date(startCurrent.getTime() + i * bucketSpanMs);
      const bucketEnd = new Date(startCurrent.getTime() + (i + 1) * bucketSpanMs);
      const inBucket = currentEvents.filter(
        (r) => r.timestamp >= bucketStart && r.timestamp < bucketEnd,
      );
      return {
        date: bucketStart.toISOString().slice(0, 10),
        runs: inBucket.length,
        tokens: inBucket.reduce((acc, r) => acc + r.tokens, 0),
        costUsd: Number(inBucket.reduce((acc, r) => acc + r.costUsd, 0).toFixed(4)),
      };
    });

    // Top agents/entities in selected period
    const byEntity = new Map<string, { entityId: string; agent: string; runs: number; tokens: number }>();
    for (const r of currentEvents) {
      const key = r.entityId || r.entityName;
      const existing = byEntity.get(key) || {
        entityId: r.entityId,
        agent: r.entityName,
        runs: 0,
        tokens: 0,
      };
      existing.runs += 1;
      existing.tokens += r.tokens;
      byEntity.set(key, existing);
    }

    const sortedTop = [...byEntity.values()]
      .sort((a, b) => b.runs - a.runs || b.tokens - a.tokens)
      .slice(0, 6);
    const maxRuns = sortedTop[0]?.runs || 1;
    const topAgents = sortedTop.map((item) => ({
      ...item,
      pct: Math.max(5, Math.round((item.runs / maxRuns) * 100)),
    }));

    return {
      period,
      summary: {
        runs: curr.runs,
        tokens: curr.tokens,
        avgLatencyMs: curr.avgLatencyMs,
        rawCost: curr.costUsd,
        trends: {
          runs: this.calcTrend(curr.runs, prev.runs),
          tokens: this.calcTrend(curr.tokens, prev.tokens),
          latency: this.calcTrend(curr.avgLatencyMs, prev.avgLatencyMs),
          cost: this.calcTrend(curr.costUsd, prev.costUsd),
        },
      },
      dailySeries,
      topAgents,
    };
  }
}

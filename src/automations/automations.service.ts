import {
  Injectable,
  NotFoundException,
  BadRequestException,
  UnauthorizedException,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AiProxyService } from '../ai-proxy/ai-proxy.service';
import { EnvVarsService } from '../env-vars/env-vars.service';
import { UsageService } from '../usage/usage.service';
import { CreateAutomationDto } from './dto/create-automation.dto';
import { UpdateAutomationDto } from './dto/update-automation.dto';
import { TriggerAutomationDto, RecordAutomationRunDto } from './dto/trigger-automation.dto';
import { computeNextCronDate } from './cron.util';
import { isValidObjectId } from '../common/object-id.util';
import { sanitizePlatformErrorMessage } from '../core/filters/all-exceptions.filter';
import { touchUserLastActive } from '../admin/admin-activity.util';
import * as crypto from 'crypto';

export { computeNextCronDate };

const SEED_TEMPLATES = [
  {
    name: 'Lead Enrichment Pipeline',
    description: 'Enrich incoming leads with company intelligence and executive contacts via webhook payload.',
    status: 'Draft',
    trigger: 'Webhook',
    cron: null,
    scheduleLabel: 'On Webhook Event',
    timezone: 'UTC',
    targetType: 'workflow',
    targetId: 'deep-search-workflow',
    inputPayload: { query: 'Analyze incoming lead company website and executive contacts' },
    executionMode: 'cloud',
    runs: 0,
    successRuns: 0,
    failedRuns: 0,
    successRate: 0,
    lastRun: 'Never',
  },
  {
    name: 'Support Ticket Triage',
    description: 'Classify and route customer feedback and tickets to the appropriate team using AI agents.',
    status: 'Draft',
    trigger: 'Schedule',
    cron: '*/15 * * * *',
    scheduleLabel: 'Every 15 minutes',
    timezone: 'UTC',
    targetType: 'workflow',
    targetId: 'customer-feedback-workflow',
    inputPayload: { feedback: 'High priority customer ticket triage and sentiment categorization' },
    executionMode: 'cloud',
    runs: 0,
    successRuns: 0,
    failedRuns: 0,
    successRate: 0,
    lastRun: 'Never',
  },
  {
    name: 'Daily Workplace Digest Generator',
    description: 'Compile daily metrics across communication channels, summarize progress, and dispatch briefing.',
    status: 'Draft',
    trigger: 'Schedule',
    cron: '0 9 * * *',
    scheduleLabel: 'Daily at 9:00 AM',
    timezone: 'UTC',
    targetType: 'workflow',
    targetId: 'slack-workflow',
    inputPayload: { channel: '#general', message: 'Daily workplace operations briefing compiled.' },
    executionMode: 'cloud',
    runs: 0,
    successRuns: 0,
    failedRuns: 0,
    successRate: 0,
    lastRun: 'Never',
  },
  {
    name: 'Workspace Onboarding Assistant',
    description: 'Respond to onboarding webhooks with tailored workspace activation guidance.',
    status: 'Draft',
    trigger: 'Webhook',
    cron: null,
    scheduleLabel: 'On Webhook Event',
    timezone: 'UTC',
    targetType: 'agent',
    targetId: 'docs-chatbot-agent',
    inputPayload: { question: 'What are the recommended steps to activate my AWAS workspace?' },
    executionMode: 'cloud',
    runs: 0,
    successRuns: 0,
    failedRuns: 0,
    successRate: 0,
    lastRun: 'Never',
  },
];

@Injectable()
export class AutomationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutomationsService.name);
  private schedulerInterval: NodeJS.Timeout | null = null;
  private isTickRunning = false;

  constructor(
    private prisma: PrismaService,
    private aiProxyService: AiProxyService,
    private envVarsService: EnvVarsService,
    private usageService: UsageService,
  ) {}

  onModuleInit() {
    this.schedulerInterval = setInterval(() => {
      this.tickScheduledAutomations().catch((err) => {
        this.logger.error(`Scheduler tick error: ${err.message}`);
      });
    }, 60_000);
    this.schedulerInterval.unref?.();
  }

  onModuleDestroy() {
    if (this.schedulerInterval) {
      clearInterval(this.schedulerInterval);
      this.schedulerInterval = null;
    }
  }

  /**
   * Periodic scheduler tick: checks active scheduled automations due for execution
   * with an overlap guard and bounded batch size.
   */
  async tickScheduledAutomations() {
    if (this.isTickRunning) return;
    this.isTickRunning = true;
    try {
      const now = new Date();
      const dueAutomations = await this.prisma.automation.findMany({
        where: {
          status: 'Active',
          trigger: 'Schedule',
          nextRunAt: { lte: now },
        },
        take: 25,
      });

      for (const auto of dueAutomations) {
        try {
          // Multi-instance safe atomic claim: conditionally advance nextRunAt before running
          // so only one replica wins and executes a due schedule slot.
          const claimedNextRunAt = computeNextCronDate(
            auto.cron,
            auto.timezone || 'UTC',
            now,
          );
          const claim = await this.prisma.automation.updateMany({
            where: {
              id: auto.id,
              status: 'Active',
              nextRunAt: auto.nextRunAt,
            },
            data: { nextRunAt: claimedNextRunAt },
          });
          if (claim.count !== 1) {
            continue;
          }
          this.logger.log(`Executing scheduled automation: ${auto.name} (${auto.id})`);
          await this.trigger(auto.id, auto.userId, {}, 'schedule');
        } catch (err: any) {
          this.logger.error(`Failed to run scheduled automation ${auto.id}: ${err.message}`);
        }
      }
    } finally {
      this.isTickRunning = false;
    }
  }

  /**
   * List all automations for user + real aggregate telemetry metrics.
   */
  async findAll(userId: string) {
    const automations = await this.prisma.automation.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });

    const totalRuns = automations.reduce((sum, a) => sum + (a.runs || 0), 0);
    const activeCount = automations.filter((a) => a.status === 'Active').length;
    const automationsWithRuns = automations.filter((a) => (a.runs || 0) > 0);
    const avgSuccessRate =
      automationsWithRuns.length > 0
        ? Number(
            (
              automationsWithRuns.reduce((sum, a) => sum + (a.successRate ?? 0), 0) /
              automationsWithRuns.length
            ).toFixed(1),
          )
        : 0;

    return {
      stats: {
        totalAutomations: automations.length,
        activeCount,
        totalRuns,
        avgSuccessRate,
      },
      automations,
    };
  }

  /**
   * Lightweight ownership lookup without loading run history (used by update/toggle/remove).
   */
  private async findOwnedOrThrow(id: string, userId: string) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException(`Automation ${id} not found`);
    }
    const automation = await this.prisma.automation.findFirst({
      where: { id, userId },
    });
    if (!automation) {
      throw new NotFoundException(`Automation ${id} not found`);
    }
    return automation;
  }

  /**
   * Get single automation with recent run logs.
   */
  async findOne(id: string, userId: string) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException(`Automation ${id} not found`);
    }
    const automation = await this.prisma.automation.findFirst({
      where: { id, userId },
      include: {
        runsHistory: {
          orderBy: { startedAt: 'desc' },
          take: 20,
        },
      },
    });

    if (!automation) {
      throw new NotFoundException(`Automation ${id} not found`);
    }

    return automation;
  }

  /**
   * Create new automation (verifies target access and resolves default trigger cleanly).
   */
  async create(dto: CreateAutomationDto, userId: string) {
    const effectiveTrigger = dto.trigger || 'Schedule';
    const effectiveTargetType = dto.targetType || 'workflow';

    if (typeof this.aiProxyService.assertAutomationTargetAccess === 'function') {
      await this.aiProxyService.assertAutomationTargetAccess(
        effectiveTargetType,
        dto.targetId,
        userId,
      );
    }

    const isWebhook = effectiveTrigger === 'Webhook';
    const webhookSecret = isWebhook ? `whsec_${crypto.randomBytes(16).toString('hex')}` : undefined;
    const webhookSlug = isWebhook ? crypto.randomBytes(8).toString('hex') : undefined;
    const webhookUrl = isWebhook ? `/automations/webhook/${webhookSlug}` : undefined;
    const tz = dto.timezone || 'UTC';

    let nextRunAt: Date | undefined;
    if (effectiveTrigger === 'Schedule') {
      nextRunAt = this.calculateNextRun(dto.cron || '0 9 * * *', tz);
    }

    return this.prisma.automation.create({
      data: {
        name: dto.name,
        description: dto.description || '',
        status: dto.status || 'Active',
        trigger: effectiveTrigger,
        cron: dto.cron || (effectiveTrigger === 'Schedule' ? '0 9 * * *' : null),
        scheduleLabel:
          dto.scheduleLabel || (effectiveTrigger === 'Schedule' ? 'Daily at 9:00 AM' : 'On Webhook Event'),
        timezone: tz,
        webhookUrl,
        webhookSecret,
        targetType: effectiveTargetType,
        targetId: dto.targetId,
        inputPayload: dto.inputPayload ?? {},
        executionMode: dto.executionMode || 'cloud',
        runs: 0,
        successRuns: 0,
        failedRuns: 0,
        successRate: 0,
        lastRun: 'Never',
        nextRunAt,
        userId,
      },
    });
  }

  /**
   * Update existing automation.
   */
  async update(id: string, dto: UpdateAutomationDto, userId: string) {
    const current = await this.findOwnedOrThrow(id, userId);

    if (
      (dto.targetId !== undefined || dto.targetType !== undefined) &&
      typeof this.aiProxyService.assertAutomationTargetAccess === 'function'
    ) {
      await this.aiProxyService.assertAutomationTargetAccess(
        dto.targetType || current.targetType,
        dto.targetId || current.targetId,
        userId,
      );
    }

    const data: any = { ...dto };
    const effectiveTrigger = dto.trigger || current.trigger;
    const effectiveCron = dto.cron !== undefined ? dto.cron : current.cron;
    const effectiveTz = dto.timezone || current.timezone || 'UTC';

    if (effectiveTrigger === 'Schedule' && (dto.cron !== undefined || dto.timezone !== undefined || dto.trigger === 'Schedule')) {
      data.nextRunAt = this.calculateNextRun(effectiveCron, effectiveTz);
    }

    if (dto.trigger === 'Webhook' && !current.webhookUrl) {
      data.webhookSecret = `whsec_${crypto.randomBytes(16).toString('hex')}`;
      data.webhookUrl = `/automations/webhook/${crypto.randomBytes(8).toString('hex')}`;
    }

    return this.prisma.automation.update({
      where: { id },
      data,
    });
  }

  /**
   * Toggle Active <-> Paused status.
   */
  async toggleStatus(id: string, userId: string) {
    const current = await this.findOwnedOrThrow(id, userId);
    const newStatus = current.status === 'Active' ? 'Paused' : 'Active';

    let nextRunAt = current.nextRunAt;
    if (newStatus === 'Active' && current.trigger === 'Schedule') {
      nextRunAt = this.calculateNextRun(current.cron || undefined, current.timezone || 'UTC');
    }

    return this.prisma.automation.update({
      where: { id },
      data: {
        status: newStatus,
        nextRunAt,
      },
    });
  }

  /**
   * Remove single automation.
   */
  async remove(id: string, userId: string) {
    await this.findOwnedOrThrow(id, userId);
    await this.prisma.automationRun.deleteMany({
      where: { automationId: id },
    });
    await this.prisma.automation.delete({
      where: { id },
    });
    return { success: true, message: `Automation ${id} deleted` };
  }

  /**
   * Remove all automations for user.
   */
  async removeAll(userId: string) {
    const userAutomations = await this.prisma.automation.findMany({
      where: { userId },
      select: { id: true },
    });
    const ids = userAutomations.map((a) => a.id);
    if (ids.length > 0) {
      await this.prisma.automationRun.deleteMany({
        where: { automationId: { in: ids } },
      });
      await this.prisma.automation.deleteMany({
        where: { userId },
      });
    }
    return {
      success: true,
      deletedCount: ids.length,
      message: `All ${ids.length} automations deleted successfully`,
    };
  }

  /**
   * Trigger automation execution run immediately (real execution only, zero simulated fallbacks).
   */
  async trigger(id: string, userId: string, dto?: TriggerAutomationDto, triggerSource = 'manual') {
    if (!/^[0-9a-fA-F]{24}$/.test(String(id || ''))) {
      throw new NotFoundException(`Automation ${id} not found`);
    }
    const automation = await this.prisma.automation.findFirst({
      where: { id, userId },
    });

    if (!automation) {
      throw new NotFoundException(`Automation ${id} not found`);
    }

    const effectiveTriggerSource = dto?.triggerSource || triggerSource;
    const isUntrustedWebhook = effectiveTriggerSource === 'webhook';

    const storedPayload = (automation.inputPayload as Record<string, any>) || {};
    const storedBasePayload =
      automation.description &&
      (!storedPayload?.query || storedPayload.query === 'Execute automated agent task')
        ? { ...storedPayload, query: automation.description }
        : storedPayload;

    // Resolve workspace env vars and interpolate {{env.VAR}} placeholders ONLY on trusted payloads.
    // Never interpolate {{env.*}} inside untrusted external webhook request bodies!
    let envMap: Record<string, string> = {};
    try {
      envMap = await this.envVarsService.resolveUserEnvMap(userId);
    } catch {}

    let basePayload: any;
    let payload: any;
    if (isUntrustedWebhook) {
      const incoming = dto?.inputPayload && typeof dto.inputPayload === 'object' ? dto.inputPayload : {};
      basePayload = { ...storedBasePayload, ...incoming };
      const interpolatedStored = this.envVarsService.interpolatePayload(storedBasePayload, envMap);
      payload = { ...interpolatedStored, ...incoming };
    } else {
      const rawPayload = dto?.inputPayload || automation.inputPayload || {};
      basePayload =
        automation.description &&
        (!rawPayload?.query || rawPayload.query === 'Execute automated agent task')
          ? { ...rawPayload, query: automation.description }
          : rawPayload;
      payload = this.envVarsService.interpolatePayload(basePayload, envMap);
    }

    const effectiveMode = dto?.executionMode || automation.executionMode || 'cloud';

    const run = await this.prisma.automationRun.create({
      data: {
        automationId: id,
        status: 'Running',
        triggerSource: effectiveTriggerSource,
        // Never persist resolved {{env.*}} plaintext secrets in run history logs
        inputPayload: basePayload,
        startedAt: new Date(),
      },
    });

    const startTime = Date.now();
    let executionResult: any = null;
    let executionError: string | null = null;
    let isSuccess = false;

    try {
      if (typeof this.aiProxyService.assertAutomationTargetAccess === 'function') {
        await this.aiProxyService.assertAutomationTargetAccess(
          automation.targetType,
          automation.targetId,
          userId,
        );
      }

      if (typeof this.aiProxyService.hasSufficientBalance === 'function') {
        const hasBalance = await this.aiProxyService.hasSufficientBalance(userId, 1);
        if (!hasBalance) {
          throw new BadRequestException(
            'Insufficient workspace credits to execute automation. Please top up credits in Billing.',
          );
        }
      }

      if (automation.targetType === 'workflow') {
        const res = await this.aiProxyService.runWorkflow(
          automation.targetId,
          payload,
          userId,
          effectiveMode,
        );
        executionResult = res;
        isSuccess = res?.success !== false && res?.status !== 'failed';
        if (!isSuccess) {
          executionError = sanitizePlatformErrorMessage(
            res?.error || 'Workflow execution failed',
            500,
          );
        }
      } else if (automation.targetType === 'crewstudio') {
        throw new BadRequestException(
          'Crew Studio automation targets are currently unavailable pending Crew Studio runtime integration.',
        );
      } else {
        const res = await this.aiProxyService.runAgent(
          automation.targetId,
          payload,
          userId,
          effectiveMode,
          { skipUsageRecord: true },
        );
        executionResult = res;
        isSuccess = true;
      }

      if (isSuccess && typeof this.aiProxyService.deductTokens === 'function') {
        await this.aiProxyService.deductTokens(userId).catch(() => {});
      }
    } catch (err: any) {
      isSuccess = false;
      executionError = sanitizePlatformErrorMessage(
        err?.message || 'Automation execution failed',
        err?.getStatus?.() ?? 500,
      );
      this.logger.warn(`Automation ${id} (${automation.targetId}) failed: ${err?.message || executionError}`);
    }

    const durationMs = Date.now() - startTime;
    const finalStatus = isSuccess ? 'Success' : 'Failed';

    await this.prisma.automationRun.update({
      where: { id: run.id },
      data: {
        status: finalStatus,
        durationMs,
        result: executionResult,
        error: executionError,
        completedAt: new Date(),
      },
    });
    if (effectiveTriggerSource === 'manual') {
      void touchUserLastActive(this.prisma, userId);
    }

    const updatedRuns = (automation.runs || 0) + 1;
    const updatedSuccessRuns = (automation.successRuns || 0) + (isSuccess ? 1 : 0);
    const updatedFailedRuns = (automation.failedRuns || 0) + (isSuccess ? 0 : 1);
    const updatedSuccessRate = Number(((updatedSuccessRuns / updatedRuns) * 100).toFixed(1));

    let nextRunAt = automation.nextRunAt;
    if (automation.trigger === 'Schedule') {
      nextRunAt = this.calculateNextRun(automation.cron || undefined, automation.timezone || 'UTC');
    }

    await this.prisma.automation.update({
      where: { id },
      data: {
        runs: { increment: 1 },
        successRuns: isSuccess ? { increment: 1 } : undefined,
        failedRuns: isSuccess ? undefined : { increment: 1 },
        successRate: updatedSuccessRate,
        lastRun: 'Just now',
        lastRunAt: new Date(),
        nextRunAt,
      },
    });

    const rawUsage = executionResult?.usage || executionResult?.raw?.usage || {};
    // Record real UsageEvent telemetry for Usage & Analytics dashboard
    this.usageService
      .recordEvent({
        userId,
        entityType: 'automation',
        entityId: automation.id,
        entityName: automation.name,
        modelId: executionResult?.modelId || payload?.modelId || undefined,
        status: isSuccess ? 'Success' : 'Failed',
        latencyMs: durationMs,
        promptTokens: rawUsage.promptTokens ?? rawUsage.inputTokens ?? 0,
        completionTokens: rawUsage.completionTokens ?? rawUsage.outputTokens ?? 0,
      })
      .catch(() => {});

    return {
      success: isSuccess,
      runId: run.id,
      automationId: id,
      status: finalStatus,
      durationMs,
      result: executionResult,
      error: executionError,
    };
  }

  /**
   * Persist a Studio client-streamed execution run into MongoDB.
   */
  async recordRun(id: string, userId: string, dto: RecordAutomationRunDto) {
    if (!/^[0-9a-fA-F]{24}$/.test(String(id || ''))) {
      throw new NotFoundException(`Automation ${id} not found`);
    }
    const automation = await this.prisma.automation.findFirst({
      where: { id, userId },
    });
    if (!automation) {
      throw new NotFoundException(`Automation ${id} not found`);
    }

    const isSuccess = dto.status === 'Success';
    const now = new Date();
    const durationMs = typeof dto.durationMs === 'number' ? dto.durationMs : 0;

    const run = await this.prisma.automationRun.create({
      data: {
        automationId: id,
        status: isSuccess ? 'Success' : 'Failed',
        triggerSource: dto.triggerSource || 'studio',
        durationMs,
        inputPayload: dto.inputPayload ?? {},
        result: dto.result ?? null,
        error: dto.error ?? null,
        startedAt: new Date(now.getTime() - durationMs),
        completedAt: now,
      },
    });

    const updatedRuns = (automation.runs || 0) + 1;
    const updatedSuccessRuns = (automation.successRuns || 0) + (isSuccess ? 1 : 0);
    const updatedFailedRuns = (automation.failedRuns || 0) + (isSuccess ? 0 : 1);
    const updatedSuccessRate = Number(((updatedSuccessRuns / updatedRuns) * 100).toFixed(1));

    await this.prisma.automation.update({
      where: { id },
      data: {
        runs: updatedRuns,
        successRuns: updatedSuccessRuns,
        failedRuns: updatedFailedRuns,
        successRate: updatedSuccessRate,
        lastRun: 'Just now',
        lastRunAt: now,
      },
    });

    this.usageService
      .recordEvent({
        userId,
        entityType: 'automation',
        entityId: automation.id,
        entityName: automation.name,
        modelId: dto.result?.modelId || undefined,
        status: isSuccess ? 'Success' : 'Failed',
        latencyMs: durationMs,
      })
      .catch(() => {});

    return run;
  }

  /**
   * Returns live input schema / parameters for the automation's target workflow or agent.
   */
  async getTargetSchema(id: string, userId: string) {
    const automation = await this.findOwnedOrThrow(id, userId);
    const parameters: Array<{ key: string; type: string; required: boolean; description?: string; defaultValue?: any }> = [];

    if (automation.targetType === 'workflow') {
      try {
        const workflows: any = await this.aiProxyService.listScopedWorkflows(userId, false);
        const wf: any = Array.isArray(workflows)
          ? workflows.find((w: any) => w.id === automation.targetId || w.workflowId === automation.targetId || w.name === automation.targetId)
          : null;
        if (wf?.inputSchema?.properties && typeof wf.inputSchema.properties === 'object') {
          const requiredSet = new Set(Array.isArray(wf.inputSchema.required) ? wf.inputSchema.required : []);
          for (const [key, prop] of Object.entries<any>(wf.inputSchema.properties)) {
            parameters.push({
              key,
              type: prop?.type || 'string',
              required: requiredSet.has(key),
              description: prop?.description || '',
              defaultValue: prop?.default,
            });
          }
        }
      } catch {}
    } else if (automation.targetType === 'agent') {
      const agent = await this.prisma.agent.findFirst({
        where: {
          AND: [
            { OR: [{ mastraAgentId: automation.targetId }, { name: automation.targetId }] },
            {
              OR: [
                { ownerId: userId },
                { installedBy: { some: { userId } } },
                { isPublished: true },
              ],
            },
          ],
        },
      });
      const schemaVars = (agent?.schema as any)?.variables;
      if (Array.isArray(schemaVars)) {
        for (const v of schemaVars) {
          if (v?.key) {
            parameters.push({
              key: v.key,
              type: 'string',
              required: Boolean(v.required),
              description: v.description || '',
              defaultValue: v.value,
            });
          }
        }
      }
    }

    // Fallback to keys already present on automation.inputPayload
    if (parameters.length === 0 && automation.inputPayload && typeof automation.inputPayload === 'object') {
      for (const [key, val] of Object.entries(automation.inputPayload as Record<string, any>)) {
        if (key === 'providerId' || key === 'modelId' || key.startsWith('_')) continue;
        parameters.push({
          key,
          type: typeof val,
          required: false,
          defaultValue: val,
        });
      }
    }

    return {
      automationId: automation.id,
      targetType: automation.targetType,
      targetId: automation.targetId,
      parameters,
      defaultPayload: automation.inputPayload ?? {},
    };
  }

  /**
   * Fetch execution history logs for an automation.
   */
  async getRuns(id: string, userId: string) {
    await this.findOwnedOrThrow(id, userId);
    return this.prisma.automationRun.findMany({
      where: { automationId: id },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });
  }

  /**
   * Fetch all execution run logs across all automations for user (for central Log Viewer).
   */
  async getAllRuns(userId: string, limit = 100) {
    const automations = await this.prisma.automation.findMany({
      where: { userId },
      select: { id: true, name: true, targetType: true, targetId: true },
    });

    if (automations.length === 0) return [];

    const autoMap = new Map(automations.map((a) => [a.id, a]));
    const autoIds = automations.map((a) => a.id);

    const runs = await this.prisma.automationRun.findMany({
      where: { automationId: { in: autoIds } },
      orderBy: { startedAt: 'desc' },
      take: limit,
    });

    return runs.map((run) => {
      const auto = autoMap.get(run.automationId);
      return {
        ...run,
        automationName: auto?.name || 'Unknown Automation',
        targetType: auto?.targetType || 'workflow',
        targetId: auto?.targetId || 'unknown',
      };
    });
  }

  /**
   * Explicitly restore/seed starter templates for user (0 runs, Draft status, zero fake logs).
   */
  async seedTemplatesForUser(userId: string) {
    await this.seedDefaultAutomations(userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: { automationsSeeded: true },
    });
    return this.findAll(userId);
  }

  /**
   * Handle incoming external webhook trigger.
   */
  async handleWebhook(slugOrId: string, secret?: string, payload?: any) {
    const cleanSlug = String(slugOrId || '').trim();
    if (!cleanSlug) {
      throw new NotFoundException(`Webhook destination not found`);
    }
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(cleanSlug);
    const automation =
      (await this.prisma.automation.findFirst({
        where: {
          trigger: 'Webhook',
          webhookUrl: `/automations/webhook/${cleanSlug}`,
        },
      })) ||
      (isObjectId
        ? await this.prisma.automation.findFirst({
            where: { id: cleanSlug, trigger: 'Webhook' },
          })
        : null);

    if (!automation) {
      throw new NotFoundException(`Webhook destination not found`);
    }

    if (automation.status !== 'Active') {
      throw new BadRequestException(`Automation is currently ${automation.status}`);
    }

    // Webhook automations MUST have a configured secret verified in constant time
    const expectedSecret = String(automation.webhookSecret || '');
    const providedSecret = String(secret || '');
    if (!expectedSecret || !providedSecret) {
      throw new UnauthorizedException(`Invalid or missing webhook secret`);
    }
    const expectedBuf = Buffer.from(expectedSecret, 'utf8');
    const providedBuf = Buffer.from(providedSecret, 'utf8');
    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedException(`Invalid or missing webhook secret`);
    }

    return this.trigger(automation.id, automation.userId, { inputPayload: payload }, 'webhook');
  }

  /**
   * Seed starter draft templates with zero fabricated run metrics or fake logs.
   */
  private async seedDefaultAutomations(userId: string) {
    for (const template of SEED_TEMPLATES) {
      const isWebhook = template.trigger === 'Webhook';
      const webhookSecret = isWebhook ? `whsec_${crypto.randomBytes(16).toString('hex')}` : undefined;
      const webhookUrl = isWebhook ? `/automations/webhook/${crypto.randomBytes(8).toString('hex')}` : undefined;
      const nextRunAt =
        template.trigger === 'Schedule'
          ? this.calculateNextRun(template.cron, template.timezone)
          : undefined;

      await this.prisma.automation.create({
        data: {
          ...template,
          webhookSecret,
          webhookUrl,
          nextRunAt,
          userId,
        },
      });
    }
  }

  /**
   * Calculate next run date from a 5-field cron expression in the given IANA timezone.
   */
  private calculateNextRun(cronExp?: string | null, timezone = 'UTC'): Date {
    return computeNextCronDate(cronExp, timezone);
  }
}

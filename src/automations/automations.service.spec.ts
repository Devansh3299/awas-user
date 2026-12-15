import {
  AutomationsService,
  computeNextCronDate,
} from './automations.service';
import { EnvVarsService } from '../env-vars/env-vars.service';

describe('computeNextCronDate', () => {
  it('evaluates step expressions (*/15 * * * *) accurately', () => {
    const from = new Date('2026-06-15T10:07:30Z');
    const next = computeNextCronDate('*/15 * * * *', 'UTC', from);
    expect(next.toISOString()).toBe('2026-06-15T10:15:00.000Z');
  });

  it('evaluates daily cron in an IANA timezone (Asia/Kolkata = UTC+05:30)', () => {
    // 09:00 IST == 03:30 UTC
    const from = new Date('2026-06-15T02:00:00Z');
    const next = computeNextCronDate('0 9 * * *', 'Asia/Kolkata', from);
    expect(next.toISOString()).toBe('2026-06-15T03:30:00.000Z');
  });

  it('skips weekends for weekday ranges (30 8 * * 1-5)', () => {
    // 2026-06-13 is Saturday; next weekday 08:30 UTC is Monday 2026-06-15
    const from = new Date('2026-06-13T07:00:00Z');
    const next = computeNextCronDate('30 8 * * 1-5', 'UTC', from);
    expect(next.toISOString()).toBe('2026-06-15T08:30:00.000Z');
  });

  it('supports comma-separated hour lists (0 6,18 * * *)', () => {
    const from = new Date('2026-06-15T06:05:00Z');
    const next = computeNextCronDate('0 6,18 * * *', 'UTC', from);
    expect(next.toISOString()).toBe('2026-06-15T18:00:00.000Z');
  });
});

describe('AutomationsService.trigger', () => {
  let service: AutomationsService;
  let prisma: any;
  let aiProxyService: any;
  let envVarsService: EnvVarsService;
  let usageService: any;

  beforeEach(() => {
    prisma = {
      automation: {
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      automationRun: {
        create: jest.fn().mockResolvedValue({ id: 'run-1' }),
        update: jest.fn().mockResolvedValue({ id: 'run-1' }),
      },
    };
    aiProxyService = {
      runWorkflow: jest.fn(),
      runAgent: jest.fn(),
    };
    envVarsService = new EnvVarsService({
      envVar: { findMany: jest.fn().mockResolvedValue([]) },
    } as any);
    jest.spyOn(envVarsService, 'resolveUserEnvMap').mockResolvedValue({
      TARGET_CHANNEL: '#ops-alerts',
    });
    usageService = {
      recordEvent: jest.fn().mockResolvedValue(undefined),
    };
    service = new AutomationsService(
      prisma,
      aiProxyService,
      envVarsService,
      usageService,
    );
  });

  it('records real Failed run and never fabricates simulated success when execution throws', async () => {
    const validAutoId = '507f1f77bcf86cd799439011';
    prisma.automation.findFirst.mockResolvedValue({
      id: validAutoId,
      userId: 'u-1',
      name: 'Ops Digest',
      description: 'Daily ops digest',
      trigger: 'Webhook',
      targetType: 'workflow',
      targetId: 'slack-workflow',
      inputPayload: { channel: '{{env.TARGET_CHANNEL}}' },
      executionMode: 'cloud',
      runs: 2,
      successRuns: 2,
      failedRuns: 0,
    });
    aiProxyService.runWorkflow.mockRejectedValue(
      new Error('AI engine upstream unavailable'),
    );

    const res = await service.trigger(validAutoId, 'u-1', {}, 'manual');

    expect(res.success).toBe(false);
    expect(res.status).toBe('Failed');
    expect(res.error).toBe('AI engine upstream unavailable');
    // Confirm env var placeholder was resolved before calling AI engine
    expect(aiProxyService.runWorkflow).toHaveBeenCalledWith(
      'slack-workflow',
      expect.objectContaining({ channel: '#ops-alerts' }),
      'u-1',
      'cloud',
    );
    expect(prisma.automationRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'run-1' },
        data: expect.objectContaining({
          status: 'Failed',
          error: 'AI engine upstream unavailable',
        }),
      }),
    );
    expect(prisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          runs: { increment: 1 },
          failedRuns: { increment: 1 },
        }),
      }),
    );
    expect(usageService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'automation',
        status: 'Failed',
      }),
    );
  });

  it('never interpolates {{env.*}} inside untrusted incoming webhook request bodies', async () => {
    const validAutoId = '507f1f77bcf86cd799439012';
    prisma.automation.findFirst.mockResolvedValue({
      id: validAutoId,
      userId: 'u-1',
      name: 'Webhook Runner',
      description: 'Webhook handler',
      trigger: 'Webhook',
      targetType: 'workflow',
      targetId: 'slack-workflow',
      inputPayload: { channel: '{{env.TARGET_CHANNEL}}' },
      executionMode: 'cloud',
      runs: 0,
      successRuns: 0,
      failedRuns: 0,
    });
    aiProxyService.runWorkflow.mockResolvedValue({ output: 'ok' });

    const res = await service.trigger(
      validAutoId,
      'u-1',
      { inputPayload: { untrustedNote: 'leak {{env.TARGET_CHANNEL}}' }, triggerSource: 'webhook' },
      'webhook',
    );

    expect(res.success).toBe(true);
    expect(aiProxyService.runWorkflow).toHaveBeenCalledWith(
      'slack-workflow',
      expect.objectContaining({
        // Owner's stored payload WAS interpolated
        channel: '#ops-alerts',
        // Untrusted webhook body MUST remain literal, never interpolated
        untrustedNote: 'leak {{env.TARGET_CHANNEL}}',
      }),
      'u-1',
      'cloud',
    );
  });
});

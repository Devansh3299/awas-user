import { BadRequestException } from '@nestjs/common';
import { BillingService } from './billing.service';

describe('BillingService', () => {
  let service: BillingService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
        count: jest.fn().mockResolvedValue(1),
      },
      billingSubscription: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      paymentMethod: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(),
        create: jest.fn(),
        findFirst: jest.fn(),
        delete: jest.fn(),
        update: jest.fn(),
      },
      invoice: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        findFirst: jest.fn(),
      },
      creditTransaction: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
      },
      automation: {
        count: jest.fn().mockResolvedValue(2),
      },
      llmConnection: {
        count: jest.fn().mockResolvedValue(1),
      },
      usageEvent: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { totalTokens: 4500 } }),
      },
    };
    service = new BillingService(prisma);
  });

  const mockOverviewBase = (planId = 'starter', tokenBalance = 1000) => {
    const now = new Date();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u-1',
      email: 'builder@awas.io',
      name: 'Builder',
      tokenBalance,
      organization: { name: 'AWAS Labs', users: [{ id: 'u-1' }] },
    });
    prisma.billingSubscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      userId: 'u-1',
      planId,
      status: 'active',
      monthlyPriceUsd: planId === 'pro' ? 49 : 0,
      monthlyTokenQuota: planId === 'pro' ? 1_000_000 : 100_000,
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 86400 * 1000),
      cancelAtPeriodEnd: false,
    });
  };

  it('tops up user credits, writes a paid invoice, and logs a credit transaction', async () => {
    mockOverviewBase('starter', 3500);
    prisma.user.update.mockResolvedValue({ id: 'u-1', tokenBalance: 3500 });
    prisma.invoice.create.mockResolvedValue({ id: 'inv-1', invoiceNumber: 'INV-2026-111111' });
    prisma.creditTransaction.create.mockResolvedValue({ id: 'tx-1' });

    const overview = await service.topUpCredits('u-1', { credits: 2500, amountUsd: 25 });

    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u-1' },
      data: { tokenBalance: { increment: 2500 } },
    });
    expect(prisma.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'u-1',
          amountUsd: 25,
          status: 'Paid',
        }),
      }),
    );
    expect(prisma.creditTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'u-1',
          type: 'topup',
          amount: 2500,
          balanceAfter: 3500,
        }),
      }),
    );
    expect(overview.creditBalance).toBe(3500);
  });

  it('upgrades plan from Starter to Pro, grants delta credits, and issues an invoice', async () => {
    const now = new Date();
    prisma.billingSubscription.findUnique
      .mockResolvedValueOnce({
        id: 'sub-1',
        userId: 'u-1',
        planId: 'starter',
        status: 'active',
        monthlyPriceUsd: 0,
        monthlyTokenQuota: 100_000,
        currentPeriodStart: now,
        currentPeriodEnd: now,
        cancelAtPeriodEnd: false,
      })
      .mockResolvedValueOnce({
        id: 'sub-1',
        userId: 'u-1',
        planId: 'pro',
        status: 'active',
        monthlyPriceUsd: 49,
        monthlyTokenQuota: 1_000_000,
        currentPeriodStart: now,
        currentPeriodEnd: now,
        cancelAtPeriodEnd: false,
      });

    prisma.user.update.mockResolvedValue({ id: 'u-1', tokenBalance: 10_000 });
    prisma.user.findUnique.mockResolvedValue({
      id: 'u-1',
      email: 'builder@awas.io',
      name: 'Builder',
      tokenBalance: 10_000,
      organization: { name: 'AWAS Labs', users: [{ id: 'u-1' }] },
    });

    const result = await service.changePlan('u-1', { planId: 'pro' });

    expect(prisma.billingSubscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u-1' },
        data: expect.objectContaining({ planId: 'pro', monthlyPriceUsd: 49 }),
      }),
    );
    // Pro credit grant (10,000) - Starter credit grant (1,000) = +9,000
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u-1' },
      data: { tokenBalance: { increment: 9000 } },
    });
    expect(prisma.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amountUsd: 49,
          description: 'Pro Plan Subscription',
        }),
      }),
    );
    expect(result.subscription.planId).toBe('pro');
  });

  it('generates downloadable invoice HTML with real billing details and escapes XSS', async () => {
    const validInvId = '507f1f77bcf86cd799439042';
    prisma.invoice.findFirst.mockResolvedValue({
      id: validInvId,
      invoiceNumber: 'INV-2026-424242',
      userId: 'u-1',
      description: 'Pro Plan Subscription',
      periodLabel: 'December 2026',
      amountUsd: 49,
      status: 'Paid',
      issuedAt: new Date('2026-12-01T00:00:00Z'),
      lineItems: [{ description: '<script>alert(1)</script> Pro Plan', quantity: 1, unitPriceUsd: 49, totalUsd: 49 }],
    });
    prisma.user.findUnique.mockResolvedValue({
      id: 'u-1',
      email: 'builder@awas.io',
      name: 'Builder',
      organization: { name: 'AWAS Labs' },
    });

    const doc = await service.getInvoiceHtml('u-1', validInvId);
    expect(doc.invoiceNumber).toBe('INV-2026-424242');
    expect(doc.html).toContain('AWAS Workspace Invoice');
    expect(doc.html).toContain('AWAS Labs');
    expect(doc.html).toContain('$49.00 USD');
    expect(doc.html).not.toContain('<script>');
    expect(doc.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('uses server-side catalog pack pricing and ignores tampered client amountUsd', async () => {
    mockOverviewBase('starter', 6000);
    prisma.user.update.mockResolvedValue({ id: 'u-1', tokenBalance: 6000 });
    prisma.invoice.create.mockResolvedValue({ id: 'inv-pack' });
    prisma.creditTransaction.create.mockResolvedValue({ id: 'tx-pack' });

    const overview = await service.topUpCredits('u-1', { credits: 5000, amountUsd: 1 });
    expect(prisma.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amountUsd: 45 }),
      }),
    );
    expect(overview.creditPacks).toHaveLength(3);
  });

  it('resumes a canceling paid plan without creating a duplicate invoice', async () => {
    const now = new Date();
    prisma.billingSubscription.findUnique
      .mockResolvedValueOnce({
        id: 'sub-1',
        userId: 'u-1',
        planId: 'pro',
        status: 'active',
        monthlyPriceUsd: 49,
        monthlyTokenQuota: 1_000_000,
        currentPeriodStart: now,
        currentPeriodEnd: now,
        cancelAtPeriodEnd: true,
      })
      .mockResolvedValueOnce({
        id: 'sub-1',
        userId: 'u-1',
        planId: 'pro',
        status: 'active',
        monthlyPriceUsd: 49,
        monthlyTokenQuota: 1_000_000,
        currentPeriodStart: now,
        currentPeriodEnd: now,
        cancelAtPeriodEnd: false,
      });
    prisma.user.findUnique.mockResolvedValue({ id: 'u-1', tokenBalance: 1000, organizationId: null });

    const res = await service.changePlan('u-1', { planId: 'pro' });
    expect(prisma.billingSubscription.update).toHaveBeenCalledWith({
      where: { userId: 'u-1' },
      data: { cancelAtPeriodEnd: false },
    });
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(res.subscription.cancelAtPeriodEnd).toBe(false);
  });

  it('rejects pausing auto-renewal on free plan and rejects expired payment cards', async () => {
    mockOverviewBase('starter', 1000);
    await expect(
      service.toggleRenewal('u-1', { cancelAtPeriodEnd: true }),
    ).rejects.toThrow(BadRequestException);

    const now = new Date();
    await expect(
      service.savePaymentMethod('u-1', {
        brand: 'Visa',
        last4: '4242',
        expMonth: 1,
        expYear: now.getFullYear() - 1,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('flags overLimit quotas and omits fake pct for unlimited limits', async () => {
    mockOverviewBase('starter', 1000);
    prisma.automation.count.mockResolvedValue(7);
    const starterOverview = await service.getOverview('u-1');
    const autoBar = starterOverview.usageBars.find((b) => b.label === 'Automations');
    expect(autoBar).toMatchObject({ used: 7, limit: 5, pct: 100, overLimit: true });

    mockOverviewBase('pro', 10000);
    prisma.automation.count.mockResolvedValue(25);
    const proOverview = await service.getOverview('u-1');
    const proAutoBar = proOverview.usageBars.find((b) => b.label === 'Automations');
    expect(proAutoBar).toMatchObject({ used: 25, limit: 'Unlimited', pct: null, overLimit: false });
  });
});

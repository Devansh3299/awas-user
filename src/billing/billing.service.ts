import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../common/object-id.util';
import { generateInvoiceNumber } from '../common/invoice-number.util';
import {
  ChangePlanDto,
  SavePaymentMethodDto,
  ToggleRenewalDto,
  TopUpCreditsDto,
} from './dto/billing.dto';

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface CreditPackSpec {
  credits: number;
  amountUsd: number;
  label: string;
  savingsLabel?: string;
}

export const CREDIT_PACKS: CreditPackSpec[] = [
  { credits: 1_000, amountUsd: 10, label: 'Starter Pack' },
  { credits: 5_000, amountUsd: 45, label: 'Builder Pack', savingsLabel: 'Save 10%' },
  { credits: 15_000, amountUsd: 120, label: 'Team Pack', savingsLabel: 'Save 20%' },
];

export interface PlanSpec {
  id: 'starter' | 'pro' | 'enterprise';
  name: string;
  rawPrice: number;
  period: string;
  description: string;
  monthlyTokenQuota: number;
  creditGrant: number;
  automationLimit: number | null;
  llmConnectionLimit: number | null;
  teamMemberLimit: number | null;
  features: string[];
}

export const PLAN_CATALOG: PlanSpec[] = [
  {
    id: 'starter',
    name: 'Starter',
    rawPrice: 0,
    period: '/mo',
    description: 'Essential workspace for building and testing agents',
    monthlyTokenQuota: 100_000,
    creditGrant: 1_000,
    automationLimit: 5,
    llmConnectionLimit: 3,
    teamMemberLimit: 2,
    features: [
      'Up to 5 automations',
      '100K monthly tokens',
      '1,000 starter credits',
      'Up to 3 LLM connections',
      'Up to 2 team members',
      'Encrypted environment variables',
    ],
  },
  {
    id: 'pro',
    name: 'Pro',
    rawPrice: 49,
    period: '/mo',
    description: 'For active builders & growing teams',
    monthlyTokenQuota: 1_000_000,
    creditGrant: 10_000,
    automationLimit: null,
    llmConnectionLimit: null,
    teamMemberLimit: 10,
    features: [
      'Unlimited automations',
      '1M monthly tokens',
      '10,000 monthly credits',
      'Unlimited LLM connections',
      'Full observability traces & evaluations',
      'Up to 10 team members',
    ],
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    rawPrice: 199,
    period: '/mo',
    description: 'High-volume production deployments',
    monthlyTokenQuota: 10_000_000,
    creditGrant: 50_000,
    automationLimit: null,
    llmConnectionLimit: null,
    teamMemberLimit: null,
    features: [
      'Everything in Pro',
      '10M monthly tokens',
      '50,000 monthly credits',
      'Unlimited team members',
      'Dedicated priority routing & SLA',
      'Custom enterprise support',
    ],
  },
];

@Injectable()
export class BillingService {
  constructor(private readonly prisma: PrismaService) {}

  private generateInvoiceNumber(): string {
    return generateInvoiceNumber();
  }

  private getPlanSpec(planId: string): PlanSpec {
    return PLAN_CATALOG.find((p) => p.id === planId) || PLAN_CATALOG[0];
  }

  async ensureSubscription(userId: string) {
    let sub = await this.prisma.billingSubscription.findUnique({
      where: { userId },
    });
    if (!sub) {
      const start = new Date();
      const end = new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000);
      const starter = PLAN_CATALOG[0];
      try {
        sub = await this.prisma.billingSubscription.create({
          data: {
            userId,
            planId: starter.id,
            status: 'active',
            monthlyPriceUsd: starter.rawPrice,
            monthlyTokenQuota: starter.monthlyTokenQuota,
            currentPeriodStart: start,
            currentPeriodEnd: end,
            cancelAtPeriodEnd: false,
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          sub = await this.prisma.billingSubscription.findUnique({ where: { userId } });
          if (sub) return sub;
        }
        throw err;
      }
    }
    return sub;
  }

  async getOverview(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        tokenBalance: true,
        organizationId: true,
      },
    });
    if (!user) throw new NotFoundException('User not found');

    const subscription = await this.ensureSubscription(userId);
    const plan = this.getPlanSpec(subscription.planId);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const startOfYear = new Date(now.getFullYear(), 0, 1);

    const spendWindowStart =
      startOfLastMonth < startOfYear ? startOfLastMonth : startOfYear;

    const [
      paymentMethods,
      invoices,
      paidInvoicesForSpend,
      transactions,
      automationsCount,
      llmConnectionsCount,
      monthlyTokensUsed,
      teamMembersCount,
    ] = await Promise.all([
      this.prisma.paymentMethod.findMany({
        where: { userId },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      }),
      this.prisma.invoice.findMany({
        where: { userId },
        orderBy: { issuedAt: 'desc' },
        take: 50,
      }),
      this.prisma.invoice.findMany({
        where: { userId, status: 'Paid', issuedAt: { gte: spendWindowStart } },
        select: { amountUsd: true, issuedAt: true },
      }),
      this.prisma.creditTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      this.prisma.automation.count({ where: { userId } }),
      this.prisma.llmConnection.count({ where: { userId } }),
      this.prisma.usageEvent
        .aggregate({
          where: { userId, createdAt: { gte: startOfMonth } },
          _sum: { totalTokens: true },
        })
        .then((agg) => agg._sum?.totalTokens || 0),
      user.organizationId
        ? this.prisma.user.count({ where: { organizationId: user.organizationId } })
        : Promise.resolve(1),
    ]);

    const currentMonthSpend = Number(
      paidInvoicesForSpend
        .filter((inv) => inv.issuedAt >= startOfMonth)
        .reduce((sum, inv) => sum + inv.amountUsd, 0)
        .toFixed(2),
    );
    const lastMonthSpend = Number(
      paidInvoicesForSpend
        .filter(
          (inv) =>
            inv.issuedAt >= startOfLastMonth && inv.issuedAt < startOfMonth,
        )
        .reduce((sum, inv) => sum + inv.amountUsd, 0)
        .toFixed(2),
    );
    const ytdSpend = Number(
      paidInvoicesForSpend
        .filter((inv) => inv.issuedAt >= startOfYear)
        .reduce((sum, inv) => sum + inv.amountUsd, 0)
        .toFixed(2),
    );

    const tokenQuota = subscription.monthlyTokenQuota || plan.monthlyTokenQuota;
    const usageBars = [
      {
        label: 'Automations',
        used: automationsCount,
        limit: plan.automationLimit ?? 'Unlimited',
        pct: plan.automationLimit
          ? Math.min(100, Math.round((automationsCount / plan.automationLimit) * 100))
          : null,
        overLimit: plan.automationLimit !== null && automationsCount > plan.automationLimit,
      },
      {
        label: 'Tokens (this month)',
        used: monthlyTokensUsed,
        limit: tokenQuota,
        pct: Math.min(100, Math.round((monthlyTokensUsed / Math.max(1, tokenQuota)) * 100)),
        overLimit: monthlyTokensUsed > tokenQuota,
      },
      {
        label: 'LLM Connections',
        used: llmConnectionsCount,
        limit: plan.llmConnectionLimit ?? 'Unlimited',
        pct: plan.llmConnectionLimit
          ? Math.min(100, Math.round((llmConnectionsCount / plan.llmConnectionLimit) * 100))
          : null,
        overLimit:
          plan.llmConnectionLimit !== null && llmConnectionsCount > plan.llmConnectionLimit,
      },
      {
        label: 'Team Members',
        used: teamMembersCount,
        limit: plan.teamMemberLimit ?? 'Unlimited',
        pct: plan.teamMemberLimit
          ? Math.min(100, Math.round((teamMembersCount / plan.teamMemberLimit) * 100))
          : null,
        overLimit: plan.teamMemberLimit !== null && teamMembersCount > plan.teamMemberLimit,
      },
    ];

    const defaultCard = paymentMethods.find((m) => m.isDefault) || paymentMethods[0] || null;

    return {
      creditBalance: user.tokenBalance ?? 0,
      subscription: {
        id: subscription.id,
        planId: subscription.planId,
        planName: plan.name,
        status: subscription.status,
        monthlyPriceUsd: subscription.monthlyPriceUsd,
        monthlyTokenQuota: tokenQuota,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      },
      paymentMethod: defaultCard,
      paymentMethods,
      usageBars,
      spendSummary: {
        currentMonth: currentMonthSpend,
        lastMonth: lastMonthSpend,
        ytd: ytdSpend,
        currentMonthLabel: now.toLocaleString('en-US', { month: 'long', year: 'numeric' }),
        lastMonthLabel: startOfLastMonth.toLocaleString('en-US', {
          month: 'long',
          year: 'numeric',
        }),
        ytdLabel: `Year to Date (${now.getFullYear()})`,
      },
      plans: PLAN_CATALOG.map((p) => ({
        ...p,
        current: p.id === subscription.planId,
      })),
      creditPacks: CREDIT_PACKS,
      invoices: invoices.map((inv) => ({
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        description: inv.description,
        period: inv.periodLabel,
        rawAmount: inv.amountUsd,
        status: inv.status,
        dateIso: inv.issuedAt.toISOString(),
        lineItems: inv.lineItems,
      })),
      transactions,
    };
  }

  async changePlan(userId: string, dto: ChangePlanDto) {
    const plan = this.getPlanSpec(dto.planId);
    const existingSub = await this.ensureSubscription(userId);
    if (existingSub.planId === plan.id) {
      if (existingSub.cancelAtPeriodEnd) {
        await this.prisma.billingSubscription.update({
          where: { userId },
          data: { cancelAtPeriodEnd: false },
        });
      }
      return this.getOverview(userId);
    }

    const start = new Date();
    const end = new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000);

    await this.prisma.billingSubscription.update({
      where: { userId },
      data: {
        planId: plan.id,
        status: 'active',
        monthlyPriceUsd: plan.rawPrice,
        monthlyTokenQuota: plan.monthlyTokenQuota,
        currentPeriodStart: start,
        currentPeriodEnd: end,
        cancelAtPeriodEnd: false,
      },
    });

    // Grant credits when upgrading to a higher tier (max once per 30-day cycle per tier to prevent farming)
    const prevPlan = this.getPlanSpec(existingSub.planId);
    if (plan.creditGrant > prevPlan.creditGrant) {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const recentGrant =
        typeof (this.prisma.creditTransaction as any).findFirst === 'function'
          ? await this.prisma.creditTransaction.findFirst({
              where: {
                userId,
                type: 'plan_upgrade',
                referenceId: plan.id,
                createdAt: { gte: thirtyDaysAgo },
              },
              select: { id: true },
            })
          : null;
      if (!recentGrant) {
        const creditDelta = plan.creditGrant - prevPlan.creditGrant;
        const updatedUser = await this.prisma.user.update({
          where: { id: userId },
          data: { tokenBalance: { increment: creditDelta } },
        });
        await this.prisma.creditTransaction.create({
          data: {
            userId,
            type: 'plan_upgrade',
            amount: creditDelta,
            balanceAfter: updatedUser.tokenBalance,
            description: `Upgraded to ${plan.name} Plan (+${creditDelta.toLocaleString()} credits)`,
            referenceId: plan.id,
          },
        });
      }
    }

    if (plan.rawPrice > 0) {
      const periodLabel = start.toLocaleString('en-US', {
        month: 'long',
        year: 'numeric',
      });
      await this.prisma.invoice.create({
        data: {
          invoiceNumber: this.generateInvoiceNumber(),
          userId,
          description: `${plan.name} Plan Subscription`,
          periodLabel,
          amountUsd: plan.rawPrice,
          status: 'Paid',
          lineItems: [
            {
              description: `${plan.name} Monthly Workspace Subscription`,
              quantity: 1,
              unitPriceUsd: plan.rawPrice,
              totalUsd: plan.rawPrice,
            },
          ],
        },
      });
    }

    return this.getOverview(userId);
  }

  async toggleRenewal(userId: string, dto: ToggleRenewalDto) {
    const existingSub = await this.ensureSubscription(userId);
    if (dto.cancelAtPeriodEnd && existingSub.monthlyPriceUsd <= 0) {
      throw new BadRequestException('Free plans do not require auto-renewal.');
    }
    await this.prisma.billingSubscription.update({
      where: { userId },
      data: { cancelAtPeriodEnd: dto.cancelAtPeriodEnd },
    });
    return this.getOverview(userId);
  }

  async topUpCredits(userId: string, dto: TopUpCreditsDto) {
    const credits = dto.credits;
    // Always compute pricing server-side from catalog packs (or $1.00 / 100 credits) to prevent price tampering
    const matchedPack = CREDIT_PACKS.find((p) => p.credits === credits);
    const amountUsd = matchedPack
      ? matchedPack.amountUsd
      : Number(((credits / 100) * 1).toFixed(2));

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: { tokenBalance: { increment: credits } },
    });

    const periodLabel = new Date().toLocaleString('en-US', {
      month: 'long',
      year: 'numeric',
    });

    const invoice = await this.prisma.invoice.create({
      data: {
        invoiceNumber: this.generateInvoiceNumber(),
        userId,
        description: `Workspace Credit Top-Up (${credits.toLocaleString()} credits)`,
        periodLabel,
        amountUsd,
        status: 'Paid',
        lineItems: [
          {
            description: `Workspace Credits Pack (${credits.toLocaleString()} credits)`,
            quantity: 1,
            unitPriceUsd: amountUsd,
            totalUsd: amountUsd,
          },
        ],
      },
    });

    await this.prisma.creditTransaction.create({
      data: {
        userId,
        type: 'topup',
        amount: credits,
        balanceAfter: updatedUser.tokenBalance,
        description: `Added ${credits.toLocaleString()} workspace credits`,
        referenceId: invoice.id,
      },
    });

    return this.getOverview(userId);
  }

  async savePaymentMethod(userId: string, dto: SavePaymentMethodDto) {
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;
    if (
      dto.expYear < currentYear ||
      (dto.expYear === currentYear && dto.expMonth < currentMonth)
    ) {
      throw new BadRequestException('Card expiration date is in the past.');
    }

    await this.prisma.paymentMethod.updateMany({
      where: { userId },
      data: { isDefault: false },
    });

    await this.prisma.paymentMethod.create({
      data: {
        userId,
        brand: dto.brand || 'Visa',
        last4: dto.last4,
        expMonth: dto.expMonth,
        expYear: dto.expYear,
        holder: dto.holder?.trim() || null,
        isDefault: true,
      },
    });

    return this.getOverview(userId);
  }

  async deletePaymentMethod(userId: string, id: string) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException('Payment method not found');
    }
    const existing = await this.prisma.paymentMethod.findFirst({
      where: { id, userId },
    });
    if (!existing) throw new NotFoundException('Payment method not found');

    await this.prisma.paymentMethod.delete({ where: { id } });

    if (existing.isDefault) {
      const nextCard = await this.prisma.paymentMethod.findFirst({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      });
      if (nextCard) {
        await this.prisma.paymentMethod.update({
          where: { id: nextCard.id },
          data: { isDefault: true },
        });
      }
    }

    return this.getOverview(userId);
  }

  async getInvoices(userId: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: { userId },
      orderBy: { issuedAt: 'desc' },
      take: 100,
    });
    return invoices.map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      description: inv.description,
      period: inv.periodLabel,
      rawAmount: inv.amountUsd,
      status: inv.status,
      dateIso: inv.issuedAt.toISOString(),
      lineItems: inv.lineItems,
    }));
  }

  async getInvoiceHtml(userId: string, invoiceId: string) {
    if (!isValidObjectId(invoiceId)) {
      throw new NotFoundException('Invoice not found');
    }
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, userId },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        organization: { select: { name: true } },
      },
    });
    const lineItems = Array.isArray(invoice.lineItems) ? (invoice.lineItems as any[]) : [];
    const rowsHtml =
      lineItems.length > 0
        ? lineItems
            .map(
              (item) =>
                `<tr><td>${escapeHtml(item.description || invoice.description)}</td><td style="text-align:right">${escapeHtml(item.quantity ?? 1)}</td><td style="text-align:right">$${Number(item.totalUsd ?? invoice.amountUsd).toFixed(2)}</td></tr>`,
            )
            .join('')
        : `<tr><td>${escapeHtml(invoice.description)}</td><td style="text-align:right">1</td><td style="text-align:right">$${invoice.amountUsd.toFixed(2)}</td></tr>`;

    const safeInvoiceNumber = escapeHtml(invoice.invoiceNumber);
    const safeStatus = escapeHtml(invoice.status);
    const safeBilledTo = escapeHtml(
      user?.organization?.name || user?.name || user?.email || 'Workspace Account',
    );
    const safeEmail = escapeHtml(user?.email || '');
    const safePeriod = escapeHtml(invoice.periodLabel);
    const normalizedStatus = String(invoice.status || '').toLowerCase();
    const badgeColors =
      normalizedStatus === 'paid'
        ? { bg: '#ecfdf5', fg: '#047857', border: '#a7f3d0' }
        : normalizedStatus === 'pending' || normalizedStatus === 'open'
          ? { bg: '#fffbeb', fg: '#b45309', border: '#fde68a' }
          : { bg: '#fff1f2', fg: '#be123c', border: '#fecdd3' };
    const totalLabel =
      normalizedStatus === 'paid'
        ? 'Total Paid'
        : normalizedStatus === 'refunded'
          ? 'Total Refunded'
          : 'Total Due';

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Invoice ${safeInvoiceNumber}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Inter', sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: 32px; }
    .card { max-width: 720px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 36px; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 1px solid #e2e8f0; padding-bottom: 20px; margin-bottom: 24px; }
    h1 { margin: 0; font-size: 22px; }
    .muted { color: #64748b; font-size: 13px; margin-top: 4px; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; background: ${badgeColors.bg}; color: ${badgeColors.fg}; border: 1px solid ${badgeColors.border}; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 13px; }
    th, td { padding: 12px 8px; border-bottom: 1px solid #e2e8f0; text-align: left; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; }
    .total { display: flex; justify-content: flex-end; margin-top: 20px; font-size: 16px; font-weight: 700; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div>
        <h1>AWAS Workspace Invoice</h1>
        <div class="muted">Invoice #${safeInvoiceNumber} • Issued ${invoice.issuedAt.toISOString().slice(0, 10)}</div>
      </div>
      <span class="badge">${safeStatus}</span>
    </div>
    <div class="muted">
      <strong>Billed To:</strong> ${safeBilledTo} (${safeEmail})<br />
      <strong>Period:</strong> ${safePeriod}
    </div>
    <table>
      <thead>
        <tr><th>Description</th><th style="text-align:right">Qty</th><th style="text-align:right">Amount (USD)</th></tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div class="total">${totalLabel}: $${invoice.amountUsd.toFixed(2)} USD</div>
  </div>
</body>
</html>`;

    return {
      invoiceNumber: invoice.invoiceNumber,
      html,
    };
  }
}

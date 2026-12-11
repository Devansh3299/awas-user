import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../common/object-id.util';

/**
 * Set UNLIMITED_TOKENS=true in environment to bypass credit metering in local dev.
 * Defaults to real DB-backed credit metering against User.tokenBalance.
 */
function isUnlimitedMode(): boolean {
  return process.env.UNLIMITED_TOKENS === 'true';
}

@Injectable()
export class TokensService {
  constructor(private prisma: PrismaService) {}

  async getBalance(userId: string): Promise<number> {
    if (isUnlimitedMode()) {
      return Number.MAX_SAFE_INTEGER;
    }
    if (!isValidObjectId(userId)) {
      return 0;
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { tokenBalance: true },
    });
    if (!user) return 0;
    const balance = Number(user.tokenBalance ?? 0);
    return Number.isFinite(balance) ? balance : 0;
  }

  async deductTokens(
    userId: string,
    amount: number,
    description = 'Platform execution credit usage',
    referenceId?: string,
  ): Promise<number> {
    if (isUnlimitedMode()) {
      return Number.MAX_SAFE_INTEGER;
    }
    if (!isValidObjectId(userId) || !Number.isFinite(amount) || amount <= 0) {
      return 0;
    }
    const deductAmount = Math.ceil(amount);
    // Atomic conditional decrement prevents race-condition negative balances
    const res = await this.prisma.user.updateMany({
      where: { id: userId, tokenBalance: { gte: deductAmount } },
      data: { tokenBalance: { decrement: deductAmount } },
    });
    if (res.count === 0) {
      // Clamp remaining balance to 0 atomically if user dropped below cost during streaming
      const current = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { tokenBalance: true },
      });
      if (!current || (current.tokenBalance ?? 0) <= 0) return 0;
      const clamped = Math.min(deductAmount, current.tokenBalance);
      await this.prisma.user.updateMany({
        where: { id: userId, tokenBalance: { gte: clamped } },
        data: { tokenBalance: { decrement: clamped } },
      });
      await this.prisma.creditTransaction
        .create({
          data: {
            userId,
            type: 'usage',
            amount: -clamped,
            balanceAfter: Math.max(0, current.tokenBalance - clamped),
            description,
            referenceId: referenceId || null,
          },
        })
        .catch(() => {});
      return Math.max(0, current.tokenBalance - clamped);
    }

    const updated = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { tokenBalance: true },
    });
    const balanceAfter = Number(updated?.tokenBalance ?? 0);

    await this.prisma.creditTransaction
      .create({
        data: {
          userId,
          type: 'usage',
          amount: -deductAmount,
          balanceAfter,
          description,
          referenceId: referenceId || null,
        },
      })
      .catch(() => {});

    return balanceAfter;
  }

  async hasSufficientBalance(
    userId: string,
    requiredTokens: number,
  ): Promise<boolean> {
    if (isUnlimitedMode()) {
      return true;
    }
    const balance = await this.getBalance(userId);
    return balance >= requiredTokens;
  }
}

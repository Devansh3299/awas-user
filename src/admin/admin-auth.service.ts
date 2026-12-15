import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../common/object-id.util';
import {
  CRM_ACCESS_TTL_SEC,
  CRM_JWT_AUDIENCE,
  CRM_JWT_ISSUER,
  CRM_REFRESH_TTL_MS,
  getPermissionsForRole,
  isStaffRole,
} from './admin.constants';
import {
  hashOpaqueToken,
  requireCrmConfigured,
  verifyOpaqueToken,
} from './admin.helpers';
import { recordLoginEvent } from './admin-activity.util';
import type { StaffUserContext } from './staff.guard';

@Injectable()
export class AdminAuthService {
  private readonly jwt = new JwtService();

  constructor(private readonly prisma: PrismaService) {}

  private serializeStaffUser(user: {
    id: string;
    email: string;
    name?: string | null;
    avatarUrl?: string | null;
    staffRole: string;
  }): StaffUserContext {
    return {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      avatarUrl: user.avatarUrl ?? null,
      staffRole: user.staffRole as StaffUserContext['staffRole'],
    };
  }

  private signAccessToken(user: StaffUserContext, sessionId: string, secret: string): string {
    return this.jwt.sign(
      {
        sub: user.id,
        email: user.email,
        staffRole: user.staffRole,
        typ: 'crm_access',
        sid: sessionId,
      },
      {
        secret,
        expiresIn: CRM_ACCESS_TTL_SEC,
        issuer: CRM_JWT_ISSUER,
        audience: CRM_JWT_AUDIENCE,
      },
    );
  }

  private parseCookieToken(rawCookie: unknown): { sessionId: string; rawHex: string } | null {
    if (typeof rawCookie !== 'string' || !rawCookie.includes(':')) return null;
    const idx = rawCookie.indexOf(':');
    const sessionId = rawCookie.slice(0, idx).trim();
    const rawHex = rawCookie.slice(idx + 1).trim();
    if (!isValidObjectId(sessionId) || rawHex.length < 32) return null;
    return { sessionId, rawHex };
  }

  async login(
    email: string,
    password: string,
    ip: string | null,
    userAgent: string | null,
  ) {
    const secret = requireCrmConfigured();
    const trimmedEmail = (email || '').trim();
    if (!trimmedEmail || !password) {
      throw new UnauthorizedException('The email or password is not correct.');
    }

    const userSelect = {
      id: true,
      email: true,
      passwordHash: true,
      name: true,
      avatarUrl: true,
      staffRole: true,
    };

    const user =
      (await this.prisma.user.findUnique({
        where: { email: trimmedEmail },
        select: userSelect,
      })) ||
      (await this.prisma.user.findFirst({
        where: { email: { equals: trimmedEmail, mode: 'insensitive' } },
        select: userSelect,
      }));

    if (!user || !user.passwordHash) {
      throw new UnauthorizedException('The email or password is not correct.');
    }

    const passwordOk = await bcrypt.compare(password, user.passwordHash);
    if (!passwordOk) {
      throw new UnauthorizedException('The email or password is not correct.');
    }

    if (!isStaffRole(user.staffRole)) {
      throw new ForbiddenException('This account does not have CRM access.');
    }

    const now = new Date();
    const rawHex = randomBytes(40).toString('hex');
    const session = await this.prisma.staffSession.create({
      data: {
        userId: user.id,
        tokenHash: hashOpaqueToken(rawHex),
        ip,
        userAgent,
        expiresAt: new Date(now.getTime() + CRM_REFRESH_TTL_MS),
      },
      select: { id: true },
    });

    await recordLoginEvent(this.prisma, {
      userId: user.id,
      method: 'crm_password',
      ip,
      userAgent,
      at: now,
    });

    const staffUser = this.serializeStaffUser({
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      staffRole: user.staffRole,
    });
    const permissions = getPermissionsForRole(user.staffRole);
    const access_token = this.signAccessToken(staffUser, session.id, secret);

    return {
      access_token,
      refresh_token: `${session.id}:${rawHex}`,
      user: staffUser,
      permissions,
    };
  }

  async refresh(rawCookie: unknown, ip: string | null, userAgent: string | null) {
    const secret = requireCrmConfigured();
    const parsed = this.parseCookieToken(rawCookie);
    if (!parsed) {
      throw new UnauthorizedException('No valid session cookie.');
    }

    const session = await this.prisma.staffSession.findUnique({
      where: { id: parsed.sessionId },
      select: {
        id: true,
        userId: true,
        tokenHash: true,
        expiresAt: true,
        revokedAt: true,
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            avatarUrl: true,
            staffRole: true,
          },
        },
      },
    });

    const now = new Date();
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt.getTime() <= now.getTime() ||
      !verifyOpaqueToken(parsed.rawHex, session.tokenHash)
    ) {
      throw new UnauthorizedException('Session has expired. Please sign in again.');
    }

    if (!session.user) {
      throw new UnauthorizedException('Account not found.');
    }

    if (!isStaffRole(session.user.staffRole)) {
      await this.prisma.staffSession
        .update({ where: { id: session.id }, data: { revokedAt: now } })
        .catch(() => {});
      throw new ForbiddenException('This account does not have CRM access.');
    }

    // Rotate opaque refresh token on every successful refresh
    const nextRawHex = randomBytes(40).toString('hex');
    await this.prisma.staffSession.update({
      where: { id: session.id },
      data: {
        tokenHash: hashOpaqueToken(nextRawHex),
        expiresAt: new Date(now.getTime() + CRM_REFRESH_TTL_MS),
        ip: ip ?? undefined,
        userAgent: userAgent ?? undefined,
      },
    });

    const staffUser = this.serializeStaffUser({
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      avatarUrl: session.user.avatarUrl,
      staffRole: session.user.staffRole,
    });
    const permissions = getPermissionsForRole(session.user.staffRole);
    const access_token = this.signAccessToken(staffUser, session.id, secret);

    return {
      access_token,
      refresh_token: `${session.id}:${nextRawHex}`,
      user: staffUser,
      permissions,
    };
  }

  async logout(rawCookie: unknown): Promise<{ ok: true }> {
    const parsed = this.parseCookieToken(rawCookie);
    if (!parsed) return { ok: true };

    try {
      const session = await this.prisma.staffSession.findUnique({
        where: { id: parsed.sessionId },
        select: { id: true, tokenHash: true, revokedAt: true },
      });
      if (session && !session.revokedAt && verifyOpaqueToken(parsed.rawHex, session.tokenHash)) {
        await this.prisma.staffSession.update({
          where: { id: session.id },
          data: { revokedAt: new Date() },
        });
      }
    } catch {
      // Logout always clears cookie and returns ok
    }
    return { ok: true };
  }

  async revokeAllSessionsForUser(userId: string): Promise<void> {
    if (!isValidObjectId(userId)) return;
    await this.prisma.staffSession.updateMany({
      where: {
        userId,
        OR: [{ revokedAt: { isSet: false } }, { revokedAt: null }],
      },
      data: { revokedAt: new Date() },
    });
  }
}

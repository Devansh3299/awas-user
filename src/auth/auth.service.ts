import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { PrismaService } from '../prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { isValidObjectId } from '../common/object-id.util';
import { recordLoginEvent } from '../admin/admin-activity.util';

@Injectable()
export class AuthService {
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private prisma: PrismaService,
  ) {}

  async validateUser(email: string, pass: string): Promise<any> {
    const user = await this.usersService.findByEmail(email);
    if (user && (await bcrypt.compare(pass, user.passwordHash))) {
      const { passwordHash, ...result } = user;
      return result;
    }
    return null;
  }

  async signup(email: string, pass: string, _role?: string, name?: string) {
    const hash = await bcrypt.hash(pass, 10);
    // Always register public signups with the standard 'user' role to prevent privilege escalation
    const user = await this.usersService.create(email, hash, 'user', name);
    const { passwordHash, ...result } = user;
    return result;
  }

  private serializeOrg(org: any) {
    if (!org) return null;
    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      website: org.website || '',
      industry: org.industry || '',
      logoUrl: org.logoUrl || '',
    };
  }

  async login(user: any, meta?: { ip?: string | null; userAgent?: string | null }) {
    const payload = { email: user.email, sub: user.id, role: user.role };
    const access_token = this.jwtService.sign(payload);

    // Generate a secure random refresh token and hash it before storing
    const rawRefreshToken = randomBytes(40).toString('hex');
    const hashedRefreshToken = await bcrypt.hash(rawRefreshToken, 10);
    const updatedUser = await this.prisma.user.update({
      where: { id: user.id },
      data: { refreshToken: hashedRefreshToken },
      select: {
        id: true,
        email: true,
        name: true,
        jobTitle: true,
        avatarUrl: true,
        role: true,
        tokenBalance: true,
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            website: true,
            industry: true,
            logoUrl: true,
          },
        },
      },
    });

    // Embed userId so the refresh endpoint can look up the user without a DB scan
    const refresh_token = `${user.id}:${rawRefreshToken}`;

    await recordLoginEvent(this.prisma, {
      userId: user.id,
      method: 'password',
      ip: meta?.ip ?? null,
      userAgent: meta?.userAgent ?? null,
    });

    return {
      access_token,
      refresh_token,
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        name: updatedUser.name ?? null,
        jobTitle: updatedUser.jobTitle ?? null,
        avatarUrl: updatedUser.avatarUrl ?? null,
        role: updatedUser.role,
        tokenBalance: updatedUser.tokenBalance ?? 1000,
      },
      organization: this.serializeOrg(updatedUser.organization),
    };
  }

  async refreshAccessToken(userId: string, rawRefreshToken: string) {
    if (!isValidObjectId(userId)) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        jobTitle: true,
        avatarUrl: true,
        role: true,
        tokenBalance: true,
        refreshToken: true,
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            website: true,
            industry: true,
            logoUrl: true,
          },
        },
      },
    });
    if (!user?.refreshToken) throw new UnauthorizedException('No refresh token');

    const valid = await bcrypt.compare(rawRefreshToken, user.refreshToken);
    if (!valid) throw new UnauthorizedException('Invalid refresh token');

    const payload = { email: user.email, sub: user.id, role: user.role };
    return {
      access_token: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        name: user.name ?? null,
        jobTitle: user.jobTitle ?? null,
        avatarUrl: user.avatarUrl ?? null,
        role: user.role,
        tokenBalance: user.tokenBalance ?? 1000,
      },
      organization: this.serializeOrg(user.organization),
    };
  }

  async getProfile(userId: string) {
    if (!isValidObjectId(userId)) {
      throw new UnauthorizedException('User not found');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        jobTitle: true,
        avatarUrl: true,
        role: true,
        tokenBalance: true,
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            website: true,
            industry: true,
            logoUrl: true,
          },
        },
      },
    });
    if (!user) throw new UnauthorizedException('User not found');
    return {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      jobTitle: user.jobTitle ?? null,
      avatarUrl: user.avatarUrl ?? null,
      role: user.role,
      tokenBalance: user.tokenBalance ?? 1000,
      organization: this.serializeOrg(user.organization),
    };
  }

  async logout(userId: string) {
    await this.prisma.user.updateMany({
      where: { id: userId },
      data: { refreshToken: null },
    });
  }

  async logoutByRefreshToken(userId: string, rawRefreshToken: string) {
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, refreshToken: true },
      });
      if (!user?.refreshToken) return;

      const valid = await bcrypt.compare(rawRefreshToken, user.refreshToken);
      if (valid) {
        await this.prisma.user.update({
          where: { id: userId },
          data: { refreshToken: null },
        });
      }
    } catch {
      // Ignore malformed ObjectId or missing user on cookie-based logout fallback
    }
  }
}

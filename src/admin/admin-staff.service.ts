import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../common/object-id.util';
import { AUDIT_ACTIONS, STAFF_ROLES, isStaffRole, type StaffRole } from './admin.constants';
import { parsePagination, toIso } from './admin.helpers';
import { AdminAuthService } from './admin-auth.service';

@Injectable()
export class AdminStaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adminAuthService: AdminAuthService,
  ) {}

  async listStaff() {
    const users = await this.prisma.user.findMany({
      where: { staffRole: { in: [...STAFF_ROLES] } },
      orderBy: [{ staffRole: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        staffRole: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    return {
      rows: users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name ?? null,
        avatarUrl: u.avatarUrl ?? null,
        staffRole: isStaffRole(u.staffRole) ? u.staffRole : null,
        lastLoginAt: toIso(u.lastLoginAt),
        createdAt: u.createdAt.toISOString(),
      })),
    };
  }

  async updateStaffRole(email: string, staffRole: StaffRole | null) {
    const trimmed = (email || '').trim();
    const select = {
      id: true,
      email: true,
      name: true,
      avatarUrl: true,
      staffRole: true,
      lastLoginAt: true,
      createdAt: true,
    };

    const user =
      (await this.prisma.user.findUnique({ where: { email: trimmed }, select })) ||
      (await this.prisma.user.findFirst({
        where: { email: { equals: trimmed, mode: 'insensitive' } },
        select,
      }));

    if (!user) {
      throw new NotFoundException('No account found with that email address.');
    }

    const previousRole = isStaffRole(user.staffRole) ? user.staffRole : null;
    if (previousRole === 'admin' && staffRole !== 'admin') {
      const adminCount = await this.prisma.user.count({
        where: { staffRole: 'admin' },
      });
      if (adminCount <= 1) {
        throw new ConflictException('Cannot remove or demote the last CRM admin.');
      }
    }

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { staffRole },
      select,
    });

    if (staffRole === null) {
      await this.adminAuthService.revokeAllSessionsForUser(user.id);
    }

    return {
      id: updated.id,
      email: updated.email,
      name: updated.name ?? null,
      avatarUrl: updated.avatarUrl ?? null,
      staffRole: isStaffRole(updated.staffRole) ? updated.staffRole : null,
      lastLoginAt: toIso(updated.lastLoginAt),
      createdAt: updated.createdAt.toISOString(),
    };
  }

  async listAudit(query: Record<string, any>) {
    const { page, pageSize, skip } = parsePagination(query.page, query.pageSize, 25);
    const where: Record<string, any> = {};

    if (
      typeof query.action === 'string' &&
      (AUDIT_ACTIONS as readonly string[]).includes(query.action.trim())
    ) {
      where.action = query.action.trim();
    }
    if (typeof query.actorId === 'string' && query.actorId.trim()) {
      const aid = query.actorId.trim();
      if (!isValidObjectId(aid)) {
        return { rows: [], total: 0, page, pageSize };
      }
      where.actorId = aid;
    }

    const [total, logs] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
        select: {
          id: true,
          actorId: true,
          action: true,
          targetType: true,
          targetId: true,
          meta: true,
          ip: true,
          createdAt: true,
          actor: { select: { id: true, email: true } },
        },
      }),
    ]);

    return {
      rows: logs.map((l) => ({
        id: l.id,
        actor: l.actor
          ? { id: l.actor.id, email: l.actor.email }
          : { id: l.actorId, email: '' },
        action: l.action,
        targetType: l.targetType ?? null,
        targetId: l.targetId ?? null,
        meta: l.meta ?? null,
        ip: l.ip ?? null,
        createdAt: l.createdAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    };
  }
}

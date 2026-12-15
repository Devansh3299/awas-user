import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../common/object-id.util';
import {
  CRM_JWT_AUDIENCE,
  CRM_JWT_ISSUER,
  getPermissionsForRole,
  isStaffRole,
  type AdminPermission,
  type StaffRole,
} from './admin.constants';
import { isOriginAllowedForCrm, requireCrmConfigured } from './admin.helpers';

export interface StaffUserContext {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  staffRole: StaffRole;
}

export const REQUIRED_PERMISSION_KEY = 'awas_crm_required_permission';

export const RequirePermission = (permission: AdminPermission) =>
  SetMetadata(REQUIRED_PERMISSION_KEY, permission);

@Injectable()
export class CrmOriginGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const origin = req?.headers?.origin;
    if (typeof origin === 'string' && !isOriginAllowedForCrm(origin)) {
      throw new ForbiddenException('Origin is not permitted for CRM access.');
    }
    return true;
  }
}

/**
 * Standalone authentication and authorization guard for /admin/* endpoints.
 * Signs/verifies strictly with CRM_JWT_SECRET (never the gateway JWT_SECRET)
 * and re-reads User.staffRole from the database on every request.
 */
@Injectable()
export class StaffGuard implements CanActivate {
  private readonly jwt = new JwtService();

  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const secret = requireCrmConfigured();
    const req = context.switchToHttp().getRequest();
    const authHeader = req?.headers?.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Authentication required.');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new UnauthorizedException('Authentication required.');
    }

    let payload: { sub?: string; typ?: string };
    try {
      payload = await this.jwt.verifyAsync(token, {
        secret,
        issuer: CRM_JWT_ISSUER,
        audience: CRM_JWT_AUDIENCE,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired session token.');
    }

    if (payload.typ !== 'crm_access' || !isValidObjectId(payload.sub)) {
      throw new UnauthorizedException('Invalid session token.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        staffRole: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('Account not found.');
    }
    if (!isStaffRole(user.staffRole)) {
      throw new ForbiddenException('This account does not have CRM access.');
    }

    const permissions = getPermissionsForRole(user.staffRole);
    const required = this.reflector.getAllAndOverride<AdminPermission | undefined>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (required && !permissions.includes(required)) {
      throw new ForbiddenException('You do not have permission to access this resource.');
    }

    const staffUser: StaffUserContext = {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      avatarUrl: user.avatarUrl ?? null,
      staffRole: user.staffRole,
    };
    req.staffUser = staffUser;
    req.staffPermissions = permissions;
    req.user = staffUser;
    return true;
  }
}

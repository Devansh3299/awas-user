import {
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { of, lastValueFrom } from 'rxjs';
import { AdminAuthService } from './admin-auth.service';
import { CRM_JWT_AUDIENCE, CRM_JWT_ISSUER } from './admin.constants';
import { hashOpaqueToken } from './admin.helpers';
import { AuditInterceptor, AuditService } from './audit.service';
import { CrmOriginGuard, StaffGuard } from './staff.guard';

const OID_USER = '507f1f77bcf86cd799439011';
const OID_SESSION = '507f1f77bcf86cd799439022';

function makeContext(req: any) {
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    getHandler: () => (() => {}),
    getClass: () => class {},
  } as any;
}

describe('AdminAuthService, StaffGuard, CrmOriginGuard & AuditService', () => {
  const origEnv = { ...process.env };
  const jwt = new JwtService();
  let prisma: any;

  beforeEach(() => {
    process.env = { ...origEnv };
    process.env.CRM_JWT_SECRET = 'super-strong-crm-secret-for-tests-123456';
    process.env.JWT_SECRET = 'separate-gateway-secret-for-tests-123456';
    prisma = {
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      staffSession: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: OID_SESSION }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      loginEvent: {
        create: jest.fn().mockResolvedValue({ id: 'le1' }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'al1' }),
      },
    };
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('refuses login and guard checks with 503 when CRM_JWT_SECRET is unset', async () => {
    delete process.env.CRM_JWT_SECRET;
    const auth = new AdminAuthService(prisma);
    await expect(auth.login('a@b.com', 'pass', null, null)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    const guard = new StaffGuard(prisma, new Reflector());
    await expect(guard.canActivate(makeContext({ headers: {} }))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('rejects non-staff user on login with 403 and valid staff user succeeds', async () => {
    const auth = new AdminAuthService(prisma);
    const hash = await bcrypt.hash('secret123', 4);

    prisma.user.findUnique.mockResolvedValueOnce({
      id: OID_USER,
      email: 'user@example.com',
      passwordHash: hash,
      name: 'Regular',
      avatarUrl: null,
      staffRole: null,
    });
    await expect(auth.login('user@example.com', 'secret123', '127.0.0.1', 'UA')).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    prisma.user.findUnique.mockResolvedValueOnce({
      id: OID_USER,
      email: 'admin@example.com',
      passwordHash: hash,
      name: 'Admin',
      avatarUrl: null,
      staffRole: 'admin',
    });
    prisma.staffSession.create.mockResolvedValueOnce({ id: OID_SESSION });

    const res = await auth.login('admin@example.com', 'secret123', '127.0.0.1', 'UA');
    expect(res.user).toEqual({
      id: OID_USER,
      email: 'admin@example.com',
      name: 'Admin',
      avatarUrl: null,
      staffRole: 'admin',
    });
    expect(res.permissions).toContain('staff');
    expect(res.refresh_token.startsWith(`${OID_SESSION}:`)).toBe(true);
    expect(prisma.loginEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: OID_USER, method: 'crm_password' }),
      }),
    );
  });

  it('rejects wrong password with 401', async () => {
    const auth = new AdminAuthService(prisma);
    const hash = await bcrypt.hash('correct', 4);
    prisma.user.findUnique.mockResolvedValueOnce({
      id: OID_USER,
      email: 'admin@example.com',
      passwordHash: hash,
      staffRole: 'admin',
    });
    await expect(auth.login('admin@example.com', 'wrong', null, null)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rotates refresh token and revokes session if staffRole was removed', async () => {
    const auth = new AdminAuthService(prisma);
    const rawHex = 'f'.repeat(80);
    prisma.staffSession.findUnique.mockResolvedValueOnce({
      id: OID_SESSION,
      userId: OID_USER,
      tokenHash: hashOpaqueToken(rawHex),
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      user: {
        id: OID_USER,
        email: 'support@example.com',
        name: 'Sup',
        avatarUrl: null,
        staffRole: 'support',
      },
    });
    prisma.staffSession.update.mockResolvedValueOnce({ id: OID_SESSION });

    const res = await auth.refresh(`${OID_SESSION}:${rawHex}`, '1.2.3.4', 'UA');
    expect(res.refresh_token).not.toBe(`${OID_SESSION}:${rawHex}`);
    expect(res.user.staffRole).toBe('support');

    prisma.staffSession.findUnique.mockResolvedValueOnce({
      id: OID_SESSION,
      userId: OID_USER,
      tokenHash: hashOpaqueToken(rawHex),
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      user: {
        id: OID_USER,
        email: 'support@example.com',
        staffRole: null,
      },
    });
    await expect(auth.refresh(`${OID_SESSION}:${rawHex}`, null, null)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.staffSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: OID_SESSION },
        data: expect.objectContaining({ revokedAt: expect.any(Date) }),
      }),
    );
  });

  it('StaffGuard rejects gateway-signed tokens and re-reads staffRole from DB', async () => {
    const reflector = new Reflector();
    const guard = new StaffGuard(prisma, reflector);

    // Token signed with gateway JWT_SECRET instead of CRM_JWT_SECRET must fail with 401
    const gatewayToken = jwt.sign(
      { sub: OID_USER, typ: 'crm_access' },
      {
        secret: process.env.JWT_SECRET,
        issuer: CRM_JWT_ISSUER,
        audience: CRM_JWT_AUDIENCE,
      },
    );
    await expect(
      guard.canActivate(makeContext({ headers: { authorization: `Bearer ${gatewayToken}` } })),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // Valid CRM token, but staffRole revoked in DB -> 403
    const crmToken = jwt.sign(
      { sub: OID_USER, typ: 'crm_access', staffRole: 'admin' },
      {
        secret: process.env.CRM_JWT_SECRET,
        issuer: CRM_JWT_ISSUER,
        audience: CRM_JWT_AUDIENCE,
      },
    );
    prisma.user.findUnique.mockResolvedValueOnce({
      id: OID_USER,
      email: 'ex@example.com',
      name: 'Ex',
      avatarUrl: null,
      staffRole: null,
    });
    await expect(
      guard.canActivate(makeContext({ headers: { authorization: `Bearer ${crmToken}` } })),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Valid CRM token, DB role is marketing, route requires staff -> 403
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValueOnce('staff');
    prisma.user.findUnique.mockResolvedValueOnce({
      id: OID_USER,
      email: 'mkt@example.com',
      name: 'Mkt',
      avatarUrl: null,
      staffRole: 'marketing',
    });
    await expect(
      guard.canActivate(makeContext({ headers: { authorization: `Bearer ${crmToken}` } })),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Valid CRM token, DB role is marketing, route requires users.export -> passes
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValueOnce('users.export');
    prisma.user.findUnique.mockResolvedValueOnce({
      id: OID_USER,
      email: 'mkt@example.com',
      name: 'Mkt',
      avatarUrl: null,
      staffRole: 'marketing',
    });
    const req: any = { headers: { authorization: `Bearer ${crmToken}` } };
    await expect(guard.canActivate(makeContext(req))).resolves.toBe(true);
    expect(req.staffUser.staffRole).toBe('marketing');
  });

  it('CrmOriginGuard blocks disallowed origins and allows configured ones', () => {
    process.env.CRM_ORIGINS = 'https://crm.example.com';
    const guard = new CrmOriginGuard();
    expect(guard.canActivate(makeContext({ headers: {} }))).toBe(true);
    expect(
      guard.canActivate(makeContext({ headers: { origin: 'https://crm.example.com' } })),
    ).toBe(true);
    expect(() =>
      guard.canActivate(makeContext({ headers: { origin: 'https://evil.example.com' } })),
    ).toThrow(ForbiddenException);
  });

  it('AuditService strips forbidden secret keys and AuditInterceptor records audited calls', async () => {
    const audit = new AuditService(prisma);
    await audit.log({
      actorId: OID_USER,
      action: 'staff.update',
      targetType: 'user',
      targetId: OID_USER,
      meta: {
        email: 'a@b.com',
        passwordHash: 'secret',
        apiKey: 'sk-123',
        nested: { token: 'abc', ok: true },
      },
      ip: '127.0.0.1',
    });

    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        meta: { email: 'a@b.com', nested: { ok: true } },
      }),
    });

    const reflector = new Reflector();
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValueOnce({
      action: 'user.view',
      targetType: 'user',
      targetIdParam: 'id',
    });
    const interceptor = new AuditInterceptor(reflector, audit);
    const req = { staffUser: { id: OID_USER }, params: { id: '507f1f77bcf86cd799439033' }, ip: '::1' };
    await lastValueFrom(interceptor.intercept(makeContext(req), { handle: () => of({ ok: true }) }));
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(2);
  });
});

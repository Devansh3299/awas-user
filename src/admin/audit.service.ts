import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { PrismaService } from '../prisma/prisma.service';
import type { AuditAction } from './admin.constants';
import { extractClientIp } from './admin.helpers';

const FORBIDDEN_META_KEYS =
  /password|token|secret|apikey|api_key|authorization|cookie|hash|content|input|output/i;

function sanitizeMeta(meta?: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (FORBIDDEN_META_KEYS.test(key)) continue;
    if (value === undefined) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      clean[key] = sanitizeMeta(value as Record<string, unknown>);
    } else {
      clean[key] = value;
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(entry: {
    actorId?: string | null;
    action: AuditAction;
    targetType?: string | null;
    targetId?: string | null;
    meta?: Record<string, unknown> | null;
    ip?: string | null;
  }): Promise<void> {
    if (!entry.actorId) return;
    if (typeof (this.prisma as any)?.auditLog?.create !== 'function') return;
    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: entry.actorId,
          action: entry.action,
          targetType: entry.targetType ?? null,
          targetId: entry.targetId ?? null,
          meta: (sanitizeMeta(entry.meta) ?? undefined) as any,
          ip: entry.ip ?? null,
        },
      });
    } catch {
      // Audit failures must not crash a completed read/write handler
    }
  }
}

export const AUDIT_METADATA_KEY = 'awas_crm_audit_action';

export interface AuditMetadata {
  action: AuditAction;
  targetType?: string;
  targetIdParam?: string;
  buildMeta?: (req: any, result: any) => Record<string, unknown> | null;
}

export const Audited = (meta: AuditMetadata) => SetMetadata(AUDIT_METADATA_KEY, meta);

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditService: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const meta = this.reflector.getAllAndOverride<AuditMetadata | undefined>(
      AUDIT_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!meta) return next.handle();

    const req = context.switchToHttp().getRequest();
    const ip = extractClientIp(req);

    return next.handle().pipe(
      tap((result) => {
        const actorId = req?.staffUser?.id || result?.user?.id || null;
        const targetId =
          (meta.targetIdParam ? req?.params?.[meta.targetIdParam] : null) ??
          result?.id ??
          result?.user?.id ??
          null;
        const extra = meta.buildMeta ? meta.buildMeta(req, result) : null;
        void this.auditService.log({
          actorId,
          action: meta.action,
          targetType: meta.targetType ?? null,
          targetId: targetId ? String(targetId) : null,
          meta: extra,
          ip,
        });
      }),
    );
  }
}

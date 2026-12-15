import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  decryptSecret,
  encryptSecret,
  maskSecretValue,
} from '../common/crypto.util';
import { isValidObjectId } from '../common/object-id.util';
import { CreateEnvVarDto, UpdateEnvVarDto } from './dto/env-var.dto';

@Injectable()
export class EnvVarsService {
  constructor(private readonly prisma: PrismaService) {}

  private serialize(row: any, reveal = false) {
    let plaintext = '';
    try {
      plaintext = decryptSecret(row.encryptedValue);
    } catch {
      plaintext = '';
    }
    return {
      id: row.id,
      key: row.key,
      maskedValue: maskSecretValue(plaintext),
      ...(reveal ? { value: plaintext } : {}),
      scope: row.scope,
      tags: Array.isArray(row.tags) ? row.tags : [],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async findAll(userId: string, scope?: string) {
    const where: any = { userId };
    if (scope && scope !== 'All') {
      where.scope = scope;
    }
    const rows = await this.prisma.envVar.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((r) => this.serialize(r, false));
  }

  async revealOne(userId: string, id: string) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException('Environment variable not found');
    }
    const row = await this.prisma.envVar.findFirst({
      where: { id, userId },
    });
    if (!row) throw new NotFoundException('Environment variable not found');
    return this.serialize(row, true);
  }

  async create(userId: string, dto: CreateEnvVarDto) {
    const normalizedKey = dto.key.trim().toUpperCase();
    const scope = dto.scope || 'Global';
    const tags = Array.isArray(dto.tags)
      ? dto.tags.map((t) => t.trim()).filter(Boolean)
      : [];

    const existing = await this.prisma.envVar.findFirst({
      where: { userId, key: normalizedKey, scope },
    });
    if (existing) {
      throw new ConflictException(
        `Variable ${normalizedKey} already exists in ${scope} scope`,
      );
    }

    const created = await this.prisma.envVar.create({
      data: {
        userId,
        key: normalizedKey,
        encryptedValue: encryptSecret(dto.value),
        scope,
        tags,
      },
    });
    return this.serialize(created, false);
  }

  async update(userId: string, id: string, dto: UpdateEnvVarDto) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException('Environment variable not found');
    }
    const existing = await this.prisma.envVar.findFirst({
      where: { id, userId },
    });
    if (!existing) {
      throw new NotFoundException('Environment variable not found');
    }

    const nextKey = dto.key ? dto.key.trim().toUpperCase() : existing.key;
    const nextScope = dto.scope || existing.scope;

    if (nextKey !== existing.key || nextScope !== existing.scope) {
      const dup = await this.prisma.envVar.findFirst({
        where: { userId, key: nextKey, scope: nextScope, id: { not: id } },
      });
      if (dup) {
        throw new ConflictException(
          `Variable ${nextKey} already exists in ${nextScope} scope`,
        );
      }
    }

    const data: any = {
      key: nextKey,
      scope: nextScope,
    };
    if (dto.value !== undefined && dto.value !== '') {
      data.encryptedValue = encryptSecret(dto.value);
    }
    if (dto.tags !== undefined) {
      data.tags = dto.tags.map((t) => t.trim()).filter(Boolean);
    }

    const updated = await this.prisma.envVar.update({
      where: { id },
      data,
    });
    return this.serialize(updated, false);
  }

  async remove(userId: string, id: string) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException('Environment variable not found');
    }
    const existing = await this.prisma.envVar.findFirst({
      where: { id, userId },
    });
    if (!existing) {
      throw new NotFoundException('Environment variable not found');
    }
    await this.prisma.envVar.delete({ where: { id } });
    return { deleted: true, id };
  }

  /**
   * Decrypts all environment variables for a user into a key -> value map
   * (Global scope applied first, overridden by Production/Development if requested).
   */
  async resolveUserEnvMap(
    userId: string,
    preferredScope?: string,
  ): Promise<Record<string, string>> {
    if (!userId || userId === 'anonymous') return {};
    const rows = await this.prisma.envVar.findMany({ where: { userId } });
    const envMap: Record<string, string> = {};

    // Apply Global first
    for (const row of rows) {
      if (row.scope === 'Global') {
        try {
          envMap[row.key] = decryptSecret(row.encryptedValue);
        } catch {
          // skip corrupt entry
        }
      }
    }
    // Override with specific scope (or all remaining scopes if none preferred)
    for (const row of rows) {
      if (
        row.scope !== 'Global' &&
        (!preferredScope || row.scope === preferredScope)
      ) {
        try {
          envMap[row.key] = decryptSecret(row.encryptedValue);
        } catch {
          // skip corrupt entry
        }
      }
    }
    return envMap;
  }

  /**
   * Recursively resolves `{{env.VARIABLE_NAME}}` placeholders inside strings, arrays, and objects.
   */
  interpolatePayload<T>(payload: T, envMap: Record<string, string>): T {
    if (!payload || !envMap || Object.keys(envMap).length === 0) {
      return payload;
    }
    if (typeof payload === 'string') {
      return payload.replace(/\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, key) => {
        return Object.prototype.hasOwnProperty.call(envMap, key) ? envMap[key] : match;
      }) as unknown as T;
    }
    if (Array.isArray(payload)) {
      return payload.map((item) => this.interpolatePayload(item, envMap)) as unknown as T;
    }
    if (typeof payload === 'object') {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(payload as Record<string, any>)) {
        out[k] = this.interpolatePayload(v, envMap);
      }
      return out as T;
    }
    return payload;
  }
}

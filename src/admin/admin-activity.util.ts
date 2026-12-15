import { isValidObjectId } from '../common/object-id.util';

/**
 * Fire-and-forget safe activity tracking helpers for gateway lifecycle hooks.
 * Never throws or blocks user requests, and tolerates minimal mocked database
 * clients in isolated unit tests.
 */
export async function touchUserLastActive(
  prisma: any,
  userId?: string | null,
  at = new Date(),
): Promise<void> {
  if (!isValidObjectId(userId)) return;
  if (typeof prisma?.user?.updateMany !== 'function') return;
  try {
    await prisma.user.updateMany({
      where: {
        id: userId,
        OR: [{ lastActiveAt: { isSet: false } }, { lastActiveAt: null }, { lastActiveAt: { lt: at } }],
      },
      data: { lastActiveAt: at },
    });
  } catch {
    // Activity tracking must never break a user-facing operation
  }
}

export async function recordLoginEvent(
  prisma: any,
  input: {
    userId?: string | null;
    method?: string;
    ip?: string | null;
    userAgent?: string | null;
    at?: Date;
  },
): Promise<void> {
  if (!isValidObjectId(input.userId)) return;
  const at = input.at ?? new Date();
  try {
    const ops: Promise<unknown>[] = [];
    if (typeof prisma?.loginEvent?.create === 'function') {
      ops.push(
        prisma.loginEvent.create({
          data: {
            userId: input.userId,
            method: input.method || 'password',
            ip: input.ip ?? null,
            userAgent: input.userAgent ?? null,
            createdAt: at,
          },
        }),
      );
    }
    if (typeof prisma?.user?.updateMany === 'function') {
      ops.push(
        prisma.user.updateMany({
          where: { id: input.userId },
          data: { lastLoginAt: at, lastActiveAt: at },
        }),
      );
    }
    await Promise.all(ops);
  } catch {
    // Login telemetry must never fail authentication
  }
}

export async function recordItemEvent(
  prisma: any,
  input: {
    userId?: string | null;
    action: 'install' | 'uninstall' | 'publish' | 'unpublish';
    itemType: 'agent' | 'workflow';
    itemId: string;
    itemName?: string | null;
    at?: Date;
  },
): Promise<void> {
  if (!isValidObjectId(input.userId)) return;
  const at = input.at ?? new Date();
  try {
    const ops: Promise<unknown>[] = [];
    if (typeof prisma?.itemEvent?.create === 'function') {
      ops.push(
        prisma.itemEvent.create({
          data: {
            userId: input.userId,
            action: input.action,
            itemType: input.itemType,
            itemId: input.itemId,
            itemName: input.itemName ?? null,
            createdAt: at,
          },
        }),
      );
    }
    ops.push(touchUserLastActive(prisma, input.userId, at));
    await Promise.all(ops);
  } catch {
    // Lifecycle event recording must never fail user mutations
  }
}

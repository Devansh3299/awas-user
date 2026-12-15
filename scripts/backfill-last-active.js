#!/usr/bin/env node
/**
 * Backfill (or recompute with --reset) User.lastActiveAt and User.lastLoginAt
 * from real human activity (excludes scheduled/webhook automation runs,
 * automation usage events, and seeded sample runs/templates).
 *
 * Defaults to dry-run. Pass --apply to persist updates.
 *
 * Usage:
 *   node scripts/backfill-last-active.js --dry-run
 *   node scripts/backfill-last-active.js --apply
 *   node scripts/backfill-last-active.js --reset --dry-run
 *   node scripts/backfill-last-active.js --reset --apply
 */
require('dotenv/config');
const { PrismaClient } = require('@prisma/client');

const NOT_SAMPLE_RUN_EXPR = {
  $not: {
    $and: [
      { $eq: [{ $type: '$result' }, 'object'] },
      { $ne: [{ $ifNull: ['$result.target', ''] }, ''] },
    ],
  },
};

function unwrapOid(v) {
  return v && typeof v === 'object' && typeof v.$oid === 'string' ? v.$oid : String(v || '');
}

function unwrapDate(v) {
  if (!v) return null;
  const raw = typeof v === 'object' && v.$date !== undefined ? v.$date : v;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function maxDate(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

function sameInstant(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.getTime() === b.getTime();
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const reset = args.has('--reset');
  const apply = args.has('--apply') && !args.has('--dry-run');
  const prisma = new PrismaClient();

  try {
    const users = await prisma.user.findMany({
      select: { id: true, email: true, lastLoginAt: true, lastActiveAt: true },
    });
    const targets = reset ? users : users.filter((u) => !u.lastActiveAt || !u.lastLoginAt);
    console.log(
      `Scanned ${users.length} users (${targets.length} ${reset ? 'in --reset mode' : 'missing lastActiveAt or lastLoginAt'}).`,
    );
    if (targets.length === 0) return;

    const ids = targets.map((u) => u.id);
    const idSet = new Set(ids);

    const [logins, usages, wfRuns, userMsgs, itemEvents, agents, workflows, automations] =
      await Promise.all([
        prisma.loginEvent.findMany({
          where: { userId: { in: ids } },
          select: { userId: true, createdAt: true },
        }),
        prisma.usageEvent.findMany({
          where: { userId: { in: ids }, entityType: { not: 'automation' } },
          select: { userId: true, createdAt: true },
        }),
        prisma.workflowRun.findMany({
          where: { userId: { in: ids } },
          select: { userId: true, createdAt: true },
        }),
        prisma.chatMessage.findMany({
          where: { role: 'user', thread: { userId: { in: ids } } },
          select: { createdAt: true, thread: { select: { userId: true } } },
        }),
        prisma.itemEvent.findMany({
          where: { userId: { in: ids } },
          select: { userId: true, createdAt: true },
        }),
        prisma.agent.findMany({
          select: { ownerId: true, source: true, installedBy: true, createdAt: true },
        }),
        prisma.workflow.findMany({
          select: { ownerId: true, userId: true, source: true, installedBy: true, createdAt: true },
        }),
        prisma.automation.findMany({
          where: { userId: { in: ids } },
          select: { id: true, userId: true },
        }),
      ]);

    const autoOwner = new Map(automations.map((a) => [a.id, a.userId]));
    const autoRuns =
      automations.length > 0
        ? await prisma.automationRun.aggregateRaw({
            pipeline: [
              {
                $match: {
                  automationId: { $in: Array.from(autoOwner.keys()).map((id) => ({ $oid: id })) },
                  triggerSource: 'manual',
                  $expr: NOT_SAMPLE_RUN_EXPR,
                },
              },
              { $group: { _id: '$automationId', lastAt: { $max: '$startedAt' } } },
            ],
          })
        : [];

    const latestLogin = new Map();
    const latestActive = new Map();
    const bump = (map, uid, at) => {
      if (!uid || !at || !idSet.has(uid)) return;
      const d = at instanceof Date ? at : new Date(at);
      if (Number.isNaN(d.getTime())) return;
      map.set(uid, maxDate(map.get(uid), d));
    };

    for (const r of logins) {
      bump(latestLogin, r.userId, r.createdAt);
      bump(latestActive, r.userId, r.createdAt);
    }
    for (const r of usages) bump(latestActive, r.userId, r.createdAt);
    for (const r of wfRuns) bump(latestActive, r.userId, r.createdAt);
    for (const r of userMsgs) bump(latestActive, r.thread?.userId, r.createdAt);
    for (const r of itemEvents) bump(latestActive, r.userId, r.createdAt);
    for (const a of agents) {
      if (a.ownerId && a.source !== 'mastra') bump(latestActive, a.ownerId, a.createdAt);
      for (const rec of Array.isArray(a.installedBy) ? a.installedBy : []) {
        bump(latestActive, String(rec.userId), rec.installedAt);
      }
    }
    for (const w of workflows) {
      const ownerId = w.ownerId || (w.source !== 'mastra' ? w.userId : null);
      if (ownerId && w.source !== 'mastra') bump(latestActive, ownerId, w.createdAt);
      for (const rec of Array.isArray(w.installedBy) ? w.installedBy : []) {
        bump(latestActive, String(rec.userId), rec.installedAt);
      }
    }
    for (const r of autoRuns) {
      bump(latestActive, autoOwner.get(unwrapOid(r._id)), unwrapDate(r.lastAt));
    }

    let updatedCount = 0;
    for (const u of targets) {
      const computedLogin = latestLogin.get(u.id) || null;
      const computedActive = maxDate(u.lastLoginAt || computedLogin, latestActive.get(u.id) || null);

      const data = {};
      if (reset) {
        if (!sameInstant(u.lastLoginAt, computedLogin)) data.lastLoginAt = computedLogin;
        if (!sameInstant(u.lastActiveAt, maxDate(computedLogin, latestActive.get(u.id) || null))) {
          data.lastActiveAt = maxDate(computedLogin, latestActive.get(u.id) || null);
        }
      } else {
        if (!u.lastLoginAt && computedLogin) data.lastLoginAt = computedLogin;
        if (!u.lastActiveAt && computedActive) data.lastActiveAt = computedActive;
      }

      if (Object.keys(data).length === 0) continue;
      updatedCount++;
      if (apply) {
        await prisma.user.update({ where: { id: u.id }, data });
      } else {
        console.log(
          `[dry-run] ${u.email}: ${JSON.stringify(
            Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v ? v.toISOString() : null])),
          )}`,
        );
      }
    }

    console.log(
      apply
        ? `Updated ${updatedCount} user(s).`
        : `Dry-run complete: ${updatedCount} user(s) would be updated. Pass --apply to write.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Backfill failed:', err?.message || err);
  process.exit(1);
});

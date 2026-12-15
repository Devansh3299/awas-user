#!/usr/bin/env node
/**
 * Manage User.staffRole for AWAS CRM access.
 *
 * Usage:
 *   node scripts/set-staff-role.js --list
 *   node scripts/set-staff-role.js <email> <admin|support|marketing|product|none>
 */
require('dotenv/config');
const { PrismaClient } = require('@prisma/client');

const VALID_ROLES = new Set(['admin', 'support', 'marketing', 'product']);

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log('Usage:');
    console.log('  node scripts/set-staff-role.js --list');
    console.log('  node scripts/set-staff-role.js <email> <admin|support|marketing|product|none>');
    process.exit(0);
  }

  const prisma = new PrismaClient();
  try {
    if (args[0] === '--list') {
      const users = await prisma.user.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          name: true,
          staffRole: true,
          lastLoginAt: true,
          createdAt: true,
        },
      });
      if (users.length === 0) {
        console.log('No users found.');
        return;
      }
      console.table(
        users.map((u) => ({
          id: u.id,
          email: u.email,
          name: u.name || '—',
          staffRole: u.staffRole || '—',
          lastLoginAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : '—',
          createdAt: u.createdAt.toISOString(),
        })),
      );
      return;
    }

    const email = (args[0] || '').trim();
    const rawRole = (args[1] || '').trim().toLowerCase();
    if (!email || !rawRole) {
      console.error('Error: both <email> and <role|none> are required.');
      process.exit(1);
    }

    const nextRole = rawRole === 'none' || rawRole === 'null' ? null : rawRole;
    if (nextRole !== null && !VALID_ROLES.has(nextRole)) {
      console.error(
        `Error: invalid role "${rawRole}". Expected one of: admin, support, marketing, product, none.`,
      );
      process.exit(1);
    }

    const select = { id: true, email: true, name: true, staffRole: true };
    const user =
      (await prisma.user.findUnique({ where: { email }, select })) ||
      (await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select,
      }));

    if (!user) {
      console.error(`Error: no account found for "${email}".`);
      process.exit(1);
    }

    if (user.staffRole === 'admin' && nextRole !== 'admin') {
      const adminCount = await prisma.user.count({ where: { staffRole: 'admin' } });
      if (adminCount <= 1) {
        console.error('Error: refusing to remove or demote the last CRM admin.');
        process.exit(1);
      }
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { staffRole: nextRole },
    });

    if (nextRole === null) {
      await prisma.staffSession.updateMany({
        where: {
          userId: user.id,
          OR: [{ revokedAt: { isSet: false } }, { revokedAt: null }],
        },
        data: { revokedAt: new Date() },
      });
    }

    console.log(
      `Updated ${user.email}: staffRole ${user.staffRole || 'none'} -> ${nextRole || 'none'}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Failed to update staff role:', err?.message || err);
  process.exit(1);
});

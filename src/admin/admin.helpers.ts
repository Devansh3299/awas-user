import { ServiceUnavailableException } from '@nestjs/common';
import * as crypto from 'crypto';
import {
  DAY_MS,
  SEED_AUTOMATION_NAMES,
  type RunStatus,
  type UserStatus,
} from './admin.constants';

export function getCrmJwtSecret(): string | null {
  const raw = (process.env.CRM_JWT_SECRET || '').trim();
  if (!raw || raw === 'change-me') return null;
  return raw;
}

export function requireCrmConfigured(): string {
  const secret = getCrmJwtSecret();
  if (!secret) {
    throw new ServiceUnavailableException('The CRM admin service is not configured.');
  }
  return secret;
}

export function getAllowedCrmOrigins(): string[] {
  return (process.env.CRM_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isOriginAllowedForCrm(origin?: string | null): boolean {
  if (!origin) return true;
  const configured = getAllowedCrmOrigins();
  if (configured.length > 0) {
    return configured.includes(origin);
  }
  if (process.env.NODE_ENV === 'production') {
    return false;
  }
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

export function getCrmRefreshCookieOptions(includeMaxAge = true) {
  const isProd = process.env.NODE_ENV === 'production';
  // Use path '/' so the cookie is forwarded cleanly through same-origin reverse proxies (e.g. /api/admin/auth/*).
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isProd,
    path: '/',
    ...(includeMaxAge ? { maxAge: 14 * DAY_MS } : {}),
  };
}

export function clampDays(raw: unknown, fallback: 7 | 30 | 90 = 30): 7 | 30 | 90 {
  const n = Number(raw);
  if (n === 7 || n === 30 || n === 90) return n;
  return fallback;
}

export function clampWeeks(raw: unknown, fallback = 12): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(52, n);
}

const dayFormatterCache = new Map<string, Intl.DateTimeFormat>();

export function sanitizeTimeZone(raw: unknown): string {
  if (typeof raw !== 'string') return 'UTC';
  const candidate = raw.trim();
  if (!candidate || candidate.length > 64) return 'UTC';
  if (dayFormatterCache.has(candidate)) return candidate;
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: candidate,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (dayFormatterCache.size > 128) {
      const oldest = dayFormatterCache.keys().next().value;
      if (oldest) dayFormatterCache.delete(oldest);
    }
    dayFormatterCache.set(candidate, fmt);
    return candidate;
  } catch {
    return 'UTC';
  }
}

export function formatDayKey(date: Date, tz = 'UTC'): string {
  const safeTz = sanitizeTimeZone(tz);
  let fmt = dayFormatterCache.get(safeTz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormatterCache.set(safeTz, fmt);
  }
  return fmt.format(date);
}

export function buildDayKeys(days: number, tz = 'UTC', now = new Date()): string[] {
  const safeTz = sanitizeTimeZone(tz);
  const todayKey = formatDayKey(now, safeTz);
  const [y, m, d] = todayKey.split('-').map(Number);
  const anchorUtc = Date.UTC(y, m - 1, d);
  const keys: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    keys.push(new Date(anchorUtc - i * DAY_MS).toISOString().slice(0, 10));
  }
  return keys;
}

export function getMondayKey(date: Date, tz = 'UTC'): string {
  const dayKey = formatDayKey(date, tz);
  const [y, m, d] = dayKey.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  const dow = utc.getUTCDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? 6 : dow - 1;
  return new Date(utc.getTime() - offset * DAY_MS).toISOString().slice(0, 10);
}

export function dayKeyDiffDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / DAY_MS);
}

export function buildRangeWindow(days: 7 | 30 | 90, tz = 'UTC', now = new Date()) {
  const safeTz = sanitizeTimeZone(tz);
  const dayKeys = buildDayKeys(days, safeTz, now);
  // Pad query start by 1 day to cover timezone offsets (-12..+14), then filter precisely by dayKey.
  const to = new Date(now.getTime());
  const from = new Date(now.getTime() - (days - 1) * DAY_MS);
  const queryFrom = new Date(now.getTime() - (days + 1) * DAY_MS);
  const prevQueryFrom = new Date(now.getTime() - (days * 2 + 2) * DAY_MS);

  const [fy, fm, fd] = dayKeys[0].split('-').map(Number);
  const firstUtc = Date.UTC(fy, fm - 1, fd);
  const prevDayKeys: string[] = [];
  for (let i = days; i >= 1; i--) {
    prevDayKeys.push(new Date(firstUtc - i * DAY_MS).toISOString().slice(0, 10));
  }

  return {
    tz: safeTz,
    days,
    from,
    to,
    queryFrom,
    prevQueryFrom,
    dayKeys,
    dayKeySet: new Set(dayKeys),
    prevDayKeys,
    prevDayKeySet: new Set(prevDayKeys),
  };
}

export function parsePagination(
  pageRaw: unknown,
  pageSizeRaw: unknown,
  defaultPageSize = 25,
): { page: number; pageSize: number; skip: number } {
  const parsedPage = Math.floor(Number(pageRaw));
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
  const parsedSize = Math.floor(Number(pageSizeRaw));
  const pageSize =
    Number.isFinite(parsedSize) && parsedSize >= 1
      ? Math.min(100, parsedSize)
      : defaultPageSize;
  return { page, pageSize, skip: (page - 1) * pageSize };
}

export function parseSortOrder(raw: unknown, fallback: 'asc' | 'desc' = 'desc'): 'asc' | 'desc' {
  if (raw === 'asc' || raw === 'desc') return raw;
  return fallback;
}

export function toIso(value?: Date | string | null): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function maxDate(...values: Array<Date | string | null | undefined>): Date | null {
  let best: Date | null = null;
  for (const v of values) {
    if (!v) continue;
    const d = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(d.getTime())) continue;
    if (!best || d.getTime() > best.getTime()) best = d;
  }
  return best;
}

export function truncateError(value?: string | null, max = 300): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export function parseDurationMs(value?: string | number | null): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));

  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    matched = true;
    const num = Number(m[1]);
    const unit = m[2];
    if (unit === 'ms') total += num;
    else if (unit.startsWith('s')) total += num * 1000;
    else if (unit.startsWith('m')) total += num * 60_000;
    else if (unit.startsWith('h')) total += num * 3_600_000;
  }
  return matched ? Math.round(total) : null;
}

/**
 * Classifies user lifecycle status:
 * - new: signed up within the last 7 days
 * - never_active: no recorded real activity
 * - active: last activity within 14 days
 * - at_risk: last activity 15–30 days ago
 * - dormant: last activity > 30 days ago
 */
export function computeUserStatus(
  createdAt: Date,
  lastActiveAt: Date | null,
  now = new Date(),
): UserStatus {
  const ageMs = now.getTime() - createdAt.getTime();
  if (ageMs <= 7 * DAY_MS) return 'new';
  if (!lastActiveAt) return 'never_active';
  const idleMs = now.getTime() - lastActiveAt.getTime();
  if (idleMs <= 14 * DAY_MS) return 'active';
  if (idleMs <= 30 * DAY_MS) return 'at_risk';
  return 'dormant';
}

export function isSampleAutomation(auto: { name?: string | null }): boolean {
  return Boolean(auto?.name && SEED_AUTOMATION_NAMES.has(auto.name.trim()));
}

/** Legacy seeded automation runs have `result.target` populated. */
export function isSampleAutomationRun(run: { result?: unknown }): boolean {
  if (!run || !run.result || typeof run.result !== 'object' || Array.isArray(run.result)) {
    return false;
  }
  const target = (run.result as Record<string, unknown>).target;
  return target !== undefined && target !== null && target !== '';
}

export function deriveAutomationRunOutcome(
  run: { status?: string | null; result?: unknown; error?: string | null },
  automation?: { targetType?: string | null } | null,
): RunStatus {
  if (automation?.targetType === 'crewstudio') return 'not_executed';
  if (run.result && typeof run.result === 'object' && !Array.isArray(run.result)) {
    const res = run.result as Record<string, unknown>;
    if (res.simulated === true || res.success === false) return 'failed';
  }
  const s = (run.status || '').trim().toLowerCase();
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'running') return 'running';
  if (s === 'stopped' || s === 'canceled' || s === 'cancelled') return 'stopped';
  if (s === 'success' || s === 'completed') {
    return run.error && String(run.error).trim() ? 'failed' : 'success';
  }
  return 'unknown';
}

export function normalizeRunStatus(status?: string | null): RunStatus {
  const s = (status || '').trim().toLowerCase();
  if (s === 'success' || s === 'completed' || s === 'ok') return 'success';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'running' || s === 'pending' || s === 'in_progress') return 'running';
  if (s === 'stopped' || s === 'canceled' || s === 'cancelled' || s === 'aborted') return 'stopped';
  if (s === 'not_executed') return 'not_executed';
  return 'unknown';
}

export function normalizeLower(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Neutralize spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function extractClientIp(req: any): string | null {
  const raw = req?.ip || req?.socket?.remoteAddress;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 100) : null;
}

export function extractUserAgent(req: any): string | null {
  const raw = req?.headers?.['user-agent'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 300) : null;
}

export function hashOpaqueToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function verifyOpaqueToken(raw: string, expectedHash: string): boolean {
  if (!raw || !expectedHash) return false;
  const actual = hashOpaqueToken(raw);
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expectedHash, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function compareNullable<T extends string | number | Date>(
  a: T | null | undefined,
  b: T | null | undefined,
  order: 'asc' | 'desc',
): number {
  const aMissing = a === null || a === undefined || a === '';
  const bMissing = b === null || b === undefined || b === '';
  if (aMissing && bMissing) return 0;
  // Always keep nulls/missing values at the end for predictable CRM sorting
  if (aMissing) return 1;
  if (bMissing) return -1;
  let cmp = 0;
  if (a instanceof Date && b instanceof Date) {
    cmp = a.getTime() - b.getTime();
  } else if (typeof a === 'number' && typeof b === 'number') {
    cmp = a - b;
  } else {
    cmp = String(a).localeCompare(String(b), undefined, { sensitivity: 'base' });
  }
  return order === 'asc' ? cmp : -cmp;
}

export function paginateArray<T>(items: T[], page: number, pageSize: number) {
  const total = items.length;
  const start = (page - 1) * pageSize;
  return {
    rows: items.slice(start, start + pageSize),
    total,
    page,
    pageSize,
  };
}

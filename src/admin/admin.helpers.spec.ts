import { DAY_MS, getPermissionsForRole } from './admin.constants';
import {
  buildDayKeys,
  clampDays,
  clampWeeks,
  computeUserStatus,
  csvEscape,
  deriveAutomationRunOutcome,
  formatDayKey,
  getMondayKey,
  hashOpaqueToken,
  isOriginAllowedForCrm,
  isSampleAutomation,
  isSampleAutomationRun,
  parseDurationMs,
  parsePagination,
  sanitizeTimeZone,
  truncateError,
  verifyOpaqueToken,
} from './admin.helpers';

describe('admin helpers & permissions', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('returns exact role permission matrix', () => {
    expect(getPermissionsForRole('admin')).toHaveLength(11);
    expect(getPermissionsForRole('support')).toEqual([
      'overview',
      'users',
      'users.notes',
      'organizations',
      'catalog',
      'support',
    ]);
    expect(getPermissionsForRole('marketing')).toEqual([
      'overview',
      'users',
      'users.export',
      'organizations',
      'catalog',
      'marketing',
    ]);
    expect(getPermissionsForRole('product')).toEqual([
      'overview',
      'catalog',
      'marketing',
      'support',
      'product',
    ]);
    expect(getPermissionsForRole(null)).toEqual([]);
    expect(getPermissionsForRole('superadmin')).toEqual([]);
  });

  it('classifies user lifecycle statuses accurately', () => {
    const now = new Date('2026-12-15T12:00:00Z');
    expect(computeUserStatus(new Date(now.getTime() - 2 * DAY_MS), null, now)).toBe('new');
    expect(
      computeUserStatus(new Date(now.getTime() - 2 * DAY_MS), new Date(now.getTime() - 1000), now),
    ).toBe('new');
    expect(computeUserStatus(new Date(now.getTime() - 20 * DAY_MS), null, now)).toBe(
      'never_active',
    );
    expect(
      computeUserStatus(
        new Date(now.getTime() - 20 * DAY_MS),
        new Date(now.getTime() - 5 * DAY_MS),
        now,
      ),
    ).toBe('active');
    expect(
      computeUserStatus(
        new Date(now.getTime() - 40 * DAY_MS),
        new Date(now.getTime() - 20 * DAY_MS),
        now,
      ),
    ).toBe('at_risk');
    expect(
      computeUserStatus(
        new Date(now.getTime() - 90 * DAY_MS),
        new Date(now.getTime() - 45 * DAY_MS),
        now,
      ),
    ).toBe('dormant');
  });

  it('identifies sample automations and derives real automation run outcomes', () => {
    expect(isSampleAutomation({ name: 'Lead Enrichment Pipeline' })).toBe(true);
    expect(isSampleAutomation({ name: 'Invoice Processing & Ledger Entry' })).toBe(true);
    expect(isSampleAutomation({ name: 'Content & Web Moderation Crawler' })).toBe(true);
    expect(isSampleAutomation({ name: 'Customer Onboarding Sequence' })).toBe(true);
    expect(isSampleAutomation({ name: 'Multi-Agent Research Crew' })).toBe(true);
    expect(isSampleAutomation({ name: 'Custom Invoice Flow' })).toBe(false);

    expect(isSampleAutomationRun({ result: { target: 'demo' } })).toBe(true);
    expect(isSampleAutomationRun({ result: { ok: true } })).toBe(false);
    expect(isSampleAutomationRun({ result: null })).toBe(false);

    expect(deriveAutomationRunOutcome({ status: 'Success' }, { targetType: 'crewstudio' })).toBe(
      'not_executed',
    );
    expect(
      deriveAutomationRunOutcome({ status: 'Success', result: { simulated: true } }),
    ).toBe('failed');
    expect(
      deriveAutomationRunOutcome({ status: 'Success', result: { success: false } }),
    ).toBe('failed');
    expect(deriveAutomationRunOutcome({ status: 'Success', error: 'Boom' })).toBe('failed');
    expect(deriveAutomationRunOutcome({ status: 'Success', result: { ok: true } })).toBe(
      'success',
    );
    expect(deriveAutomationRunOutcome({ status: 'Running' })).toBe('running');
  });

  it('parses duration strings and numbers', () => {
    expect(parseDurationMs(420)).toBe(420);
    expect(parseDurationMs('450ms')).toBe(450);
    expect(parseDurationMs('1.5s')).toBe(1500);
    expect(parseDurationMs('2m 5s')).toBe(125_000);
    expect(parseDurationMs('1200')).toBe(1200);
    expect(parseDurationMs('')).toBeNull();
    expect(parseDurationMs(null)).toBeNull();
  });

  it('escapes CSV values and neutralizes formula injection', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(csvEscape('+1234')).toBe("'+1234");
    expect(csvEscape('-cmd')).toBe("'-cmd");
    expect(csvEscape('@user')).toBe("'@user");
    expect(csvEscape(null)).toBe('');
  });

  it('formats day keys and Monday cohort keys safely across time zones', () => {
    expect(sanitizeTimeZone('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(sanitizeTimeZone('Invalid/Zone')).toBe('UTC');
    const utcLate = new Date('2026-12-15T20:00:00Z');
    expect(formatDayKey(utcLate, 'UTC')).toBe('2026-12-15');
    expect(formatDayKey(utcLate, 'Asia/Kolkata')).toBe('2026-12-16');
    // 2026-12-16 is Wednesday -> Monday is 2026-12-14
    expect(getMondayKey(utcLate, 'Asia/Kolkata')).toBe('2026-12-14');
    // 2026-12-13 is Sunday -> Monday is 2026-12-07
    expect(getMondayKey(new Date('2026-12-13T10:00:00Z'), 'UTC')).toBe('2026-12-07');
    expect(buildDayKeys(7, 'UTC', new Date('2026-12-15T12:00:00Z'))).toEqual([
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
      '2026-12-14',
      '2026-12-15',
    ]);
  });

  it('enforces CRM_ORIGINS and fails closed in production when unset', () => {
    delete process.env.CRM_ORIGINS;
    process.env.NODE_ENV = 'development';
    expect(isOriginAllowedForCrm('http://localhost:5175')).toBe(true);
    expect(isOriginAllowedForCrm('https://evil.example')).toBe(false);

    process.env.NODE_ENV = 'production';
    expect(isOriginAllowedForCrm('http://localhost:5175')).toBe(false);
    expect(isOriginAllowedForCrm(undefined)).toBe(true);

    process.env.CRM_ORIGINS = 'https://crm.example.com, https://crm2.example.com';
    expect(isOriginAllowedForCrm('https://crm.example.com')).toBe(true);
    expect(isOriginAllowedForCrm('https://studio.example.com')).toBe(false);
  });

  it('hashes and verifies opaque tokens and clamps query params', () => {
    const h = hashOpaqueToken('a'.repeat(80));
    expect(verifyOpaqueToken('a'.repeat(80), h)).toBe(true);
    expect(verifyOpaqueToken('b'.repeat(80), h)).toBe(false);
    expect(truncateError('x'.repeat(350), 300)).toHaveLength(300);
    expect(clampDays('7')).toBe(7);
    expect(clampDays('45', 30)).toBe(30);
    expect(clampWeeks('24')).toBe(24);
    expect(clampWeeks('999')).toBe(52);
    expect(parsePagination('0', '500')).toEqual({ page: 1, pageSize: 100, skip: 0 });
  });
});

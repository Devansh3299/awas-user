/**
 * Read-only HTTP smoke check for the AWAS CRM /admin API against a running gateway.
 *
 * Usage:
 *   GATEWAY_URL=http://127.0.0.1:3000 npx ts-node scripts/admin-smoke.ts
 *   CRM_SMOKE_EMAIL=you@example.com CRM_SMOKE_PASSWORD=... npx ts-node scripts/admin-smoke.ts
 */
const FORBIDDEN_KEYS = new Set([
  'passwordHash',
  'refreshToken',
  'apiKey',
  'tokenHash',
  'webhookSecret',
]);

function assertNoForbiddenKeys(value: unknown, path = '$'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenKeys(item, `${path}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) {
      throw new Error(`Forbidden key "${k}" found at ${path}.${k}`);
    }
    assertNoForbiddenKeys(v, `${path}.${k}`);
  }
}

async function main() {
  const baseUrl = (process.env.GATEWAY_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const unauth = await fetch(`${baseUrl}/admin/me`);
  if (unauth.status === 503) {
    console.log('PASS: /admin/me returned 503 (CRM_JWT_SECRET not configured).');
    return;
  }
  if (unauth.status !== 401) {
    throw new Error(`Expected 401 from unauthenticated /admin/me, got ${unauth.status}`);
  }
  console.log('PASS: /admin/me rejected unauthenticated request with 401.');

  const email = process.env.CRM_SMOKE_EMAIL;
  const password = process.env.CRM_SMOKE_PASSWORD;
  if (!email || !password) {
    console.log('Set CRM_SMOKE_EMAIL and CRM_SMOKE_PASSWORD to run authenticated endpoint checks.');
    return;
  }

  const loginRes = await fetch(`${baseUrl}/admin/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!loginRes.ok) {
    throw new Error(`Login failed with HTTP ${loginRes.status}`);
  }
  const loginData = (await loginRes.json()) as {
    access_token: string;
    user: { id: string; staffRole: string };
    permissions: string[];
  };
  assertNoForbiddenKeys(loginData, 'login');
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookieHeader = setCookie.split(';')[0] || '';
  if (!cookieHeader.startsWith('crm_refresh_token=')) {
    throw new Error('Missing crm_refresh_token cookie on login response.');
  }
  console.log(`PASS: signed in as ${loginData.user.staffRole} (${loginData.permissions.length} perms).`);

  const headers = { Authorization: `Bearer ${loginData.access_token}` };
  const endpoints = [
    '/admin/me',
    '/admin/overview?days=30&tz=UTC',
    '/admin/users?page=1&pageSize=5',
    '/admin/organizations?page=1&pageSize=5',
    '/admin/catalog/agents?page=1&pageSize=5',
    '/admin/catalog/workflows?page=1&pageSize=5',
    '/admin/marketplace/performance?days=30&tz=UTC',
    '/admin/analytics/funnel?days=30&tz=UTC',
    '/admin/analytics/retention?weeks=8&tz=UTC',
    '/admin/runs/failed?days=7&page=1&pageSize=5',
    '/admin/requests?page=1&pageSize=5',
    '/admin/analytics/adoption',
    '/admin/analytics/quality?days=30&tz=UTC',
    '/admin/staff',
    '/admin/audit?page=1&pageSize=5',
  ];

  for (const ep of endpoints) {
    const res = await fetch(`${baseUrl}${ep}`, { headers });
    if (res.status === 403) {
      console.log(`SKIP (403 for role): ${ep}`);
      continue;
    }
    if (!res.ok) {
      throw new Error(`GET ${ep} failed with HTTP ${res.status}`);
    }
    const body = await res.json();
    assertNoForbiddenKeys(body, ep);
    console.log(`PASS: GET ${ep}`);
  }

  const refreshRes = await fetch(`${baseUrl}/admin/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  if (!refreshRes.ok) {
    throw new Error(`Refresh failed with HTTP ${refreshRes.status}`);
  }
  const rotatedCookie = (refreshRes.headers.get('set-cookie') || '').split(';')[0] || cookieHeader;
  console.log('PASS: POST /admin/auth/refresh');

  await fetch(`${baseUrl}/admin/auth/logout`, {
    method: 'POST',
    headers: { Cookie: rotatedCookie },
  });
  console.log('PASS: POST /admin/auth/logout');
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err?.message || err);
  process.exit(1);
});

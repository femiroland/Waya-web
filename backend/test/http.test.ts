import { test } from 'node:test'; import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApi, ROUTES } from '../src/server.ts';
import { naira } from '../src/core.ts';
import { totpAt } from '../src/crypto.ts';
import { AdminService } from '../src/admin.ts';
import { ADMIN_PW, mkAdmin, setup, sign } from './helpers.ts';

async function boot(over: any = {}, admin2fa = false) {
  const c = await setup(over.cfg ?? {}), a = admin2fa ? new AdminService(c.w, { ints: c.ints, vault: c.vault, require2fa: true }) : c.a, srv = createApi(c.w, a, { userOrigins: ['https://usewaya.com'], adminOrigins: ['https://admin.usewaya.com'], rateLimit: { perMin: 1000, authPerMin: 1000 }, ...over.api });
  await new Promise<void>(r => srv.listen(0, r)); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (m: string, p: string, body?: unknown, h: Record<string, string> = {}, raw?: string) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...h }, body: raw ?? (body ? JSON.stringify(body) : undefined) }); const t = await r.text(); return { r, j: t ? JSON.parse(t) as any : {} }; };
  return { c, a, srv, call };
}
test('HTTP end-to-end: register → login → fund via signed webhook → username transfer → history; response shaping and CORS', async () => {
  const { c, srv, call } = await boot();
  try {
    const reg = (u: string, n: string) => call('POST', '/api/v1/auth/register', { fullName: `Test ${u}`, username: u, email: `${u}@x.com`, phone: n, password: 'correct-horse-9' });
    assert.equal((await reg('alice', '08011112222')).r.status, 201); await reg('bola', '08033334444'); assert.equal((await reg('alice', '08055556666')).j.error.code, 'USERNAME_TAKEN');
    const la = (await call('POST', '/api/v1/auth/login', { identifier: 'alice', password: 'correct-horse-9' })).j, tb = (await call('POST', '/api/v1/auth/login', { identifier: 'bola', password: 'correct-horse-9' })).j.token; assert.ok(la.refreshToken);
    const A = { authorization: `Bearer ${la.token}` }, B = { authorization: `Bearer ${tb}` }; assert.equal((await call('GET', '/api/v1/wallet')).r.status, 401);
    const f = await call('POST', '/api/v1/wallet/fund', { amountKobo: naira(1000) }, { ...A, 'idempotency-key': 'http-fund-0001' }); assert.equal(f.r.status, 201); assert.deepEqual(Object.keys(f.j).sort(), ['amountKobo', 'authorizationUrl', 'createdAt', 'id', 'reference', 'status']);
    c.gateway.settle(f.j.reference, 'success'); const hook = JSON.stringify({ event: 'charge.success', data: { id: 7, reference: f.j.reference } });
    assert.equal((await call('POST', '/api/v1/webhooks/paystack', undefined, { 'x-paystack-signature': 'bad' }, hook)).r.status, 401); assert.equal((await call('POST', '/api/v1/webhooks/paystack', undefined, { 'x-paystack-signature': sign(hook) }, hook)).j.status, 'SUCCESS');
    assert.equal((await call('GET', '/api/v1/wallet', undefined, A)).j.availableKobo, naira(1000)); assert.equal((await call('GET', '/api/v1/users/username/bola', undefined, A)).j.displayName, 'Test bola');
    assert.equal((await call('POST', '/api/v1/transfers', { toUsername: 'bola', amountKobo: naira(250) }, { ...A, 'idempotency-key': 'http-trf-00001' })).r.status, 201); assert.equal((await call('GET', '/api/v1/wallet', undefined, B)).j.availableKobo, naira(250));
    assert.equal((await call('GET', '/api/v1/transactions', undefined, B)).j[0].type, 'transfer_in');
    const bill = await call('POST', '/api/v1/bill-payments', { productCode: 'MTN-AIRTIME', amountKobo: naira(100), beneficiary: { identifier: '08031234567' } }, { ...A, 'idempotency-key': 'http-bill-0001' }); assert.equal(bill.j.status, 'SUCCESS'); for (const leak of ['providerId', 'contactPhone', 'meta', 'payerId', 'commissionKobo']) assert.equal(leak in bill.j, false, leak);
    assert.equal((await call('GET', `/api/v1/wallet/fund/verify?reference=${f.j.reference}`, undefined, B)).r.status, 404);                       // someone else's reference
    assert.equal((await call('GET', '/api/v1/services?category=airtime', undefined, A)).j.length, 4); assert.equal('meta' in (await call('GET', '/api/v1/services', undefined, A)).j[0], false);
    const rf = await call('POST', '/api/v1/auth/refresh', { refreshToken: la.refreshToken }); assert.ok(rf.j.token); assert.equal((await call('POST', '/api/v1/auth/refresh', { refreshToken: la.refreshToken })).r.status, 401);
    const ok = await call('GET', '/api/v1/wallet', undefined, { ...A, origin: 'https://usewaya.com' }); assert.equal(ok.r.headers.get('access-control-allow-origin'), 'https://usewaya.com'); assert.equal(ok.r.headers.get('x-content-type-options'), 'nosniff'); assert.match(ok.r.headers.get('strict-transport-security')!, /max-age/);
    assert.equal((await call('GET', '/api/v1/wallet', undefined, { ...A, origin: 'https://evil.example' })).r.headers.get('access-control-allow-origin'), null); assert.equal((await call('GET', '/api/v1/wallet', undefined, { ...A, origin: 'https://admin.usewaya.com' })).r.headers.get('access-control-allow-origin'), null);    // admin origin is not a customer origin
    assert.ok(Object.keys((await call('GET', '/api/v1/openapi.json')).j.paths).length > 40); assert.equal((await call('POST', '/api/v1/auth/login', undefined, {}, '{not json')).j.error.code, 'BAD_JSON'); assert.equal((await call('POST', '/api/v1/auth/login', undefined, {}, 'x'.repeat(70_000))).r.status, 413);
    assert.equal((await call('GET', '/api/v1/nope', undefined, A)).r.status, 404); assert.equal((await call('GET', '/health/live')).r.status, 200); const h = await call('GET', '/health'); assert.deepEqual([h.r.status, h.j.db], [200, 'up']);
  } finally { srv.close(); }
});
test('HTTP admin: separate origins, user tokens are not admin tokens, 2FA-enrolment sessions are fenced, full flow works', async () => {
  const { c, a, srv, call } = await boot({}, true);
  try {
    const id = await a.createAdmin('sec@waya.test', ADMIN_PW, 'SUPER_ADMIN'), ut = (await (async () => { await call('POST', '/api/v1/auth/register', { fullName: 'Test alice', username: 'alice', email: 'a@x.com', phone: '08011112222', password: 'correct-horse-9' }); return call('POST', '/api/v1/auth/login', { identifier: 'alice', password: 'correct-horse-9' }); })()).j.token;
    assert.equal((await call('GET', '/api/v1/admin/users', undefined, { authorization: `Bearer ${ut}` })).r.status, 401); assert.equal((await call('GET', '/api/v1/admin/users')).r.status, 401);
    const l1 = (await call('POST', '/api/v1/admin/auth/login', { email: 'sec@waya.test', password: ADMIN_PW })).j, E = { authorization: `Bearer ${l1.token}` }; assert.equal(l1.scope, 'enroll');
    assert.equal((await call('GET', '/api/v1/admin/dashboard', undefined, E)).j.error.code, 'TWO_FACTOR_REQUIRED'); assert.equal((await call('GET', '/api/v1/admin/me', undefined, E)).j.email, 'sec@waya.test');
    const setup2 = (await call('POST', '/api/v1/admin/auth/totp/setup', {}, E)).j; assert.equal((await call('POST', '/api/v1/admin/auth/totp/confirm', { code: totpAt(setup2.secret, c.clock.t) }, E)).j.ok, true);
    assert.equal((await call('POST', '/api/v1/admin/auth/login', { email: 'sec@waya.test', password: ADMIN_PW })).j.error.code, 'TOTP_REQUIRED');
    const l2 = (await call('POST', '/api/v1/admin/auth/login', { email: 'sec@waya.test', password: ADMIN_PW, totp: totpAt(setup2.secret, c.clock.t) })).j, F = { authorization: `Bearer ${l2.token}`, origin: 'https://admin.usewaya.com' }; assert.equal(l2.scope, 'full');
    const dash = await call('GET', '/api/v1/admin/dashboard', undefined, F); assert.equal(dash.j.users.total, 1); assert.equal(dash.r.headers.get('access-control-allow-origin'), 'https://admin.usewaya.com');
    assert.equal((await call('GET', '/api/v1/admin/dashboard', undefined, { ...F, origin: 'https://usewaya.com' })).r.headers.get('access-control-allow-origin'), null);            // customer site cannot call admin APIs from a browser
    const put = await call('PUT', '/api/v1/admin/integrations/paystack', { mode: 'test', secrets: { secretKey: 'sk_test_http_key_12345' }, enabled: true, confirmPassword: ADMIN_PW }, F); assert.equal(put.r.status, 200); const list = await call('GET', '/api/v1/admin/integrations', undefined, F); assert.ok(!JSON.stringify(list.j).includes('http_key_12345'));
    assert.equal((await call('PUT', '/api/v1/admin/integrations/paystack', { secrets: { secretKey: 'sk_test_x_0000000' } }, F)).j.error.code, 'STEPUP_REQUIRED'); assert.equal((await call('GET', '/api/v1/admin/audit?action=integration.update', undefined, F)).j.total, 1);
    assert.equal((await call('POST', '/api/v1/admin/auth/logout', {}, F)).r.status, 200); assert.equal((await call('GET', '/api/v1/admin/dashboard', undefined, F)).r.status, 401); void id;
  } finally { srv.close(); }
});
test('HTTP: rate limiting on auth endpoints; admin IP allow-list; trusted-proxy client IP', async () => {
  const lim = await boot({ api: { rateLimit: { perMin: 1000, authPerMin: 3 } } });
  try { const codes: number[] = []; for (let i = 0; i < 5; i++) codes.push((await lim.call('POST', '/api/v1/auth/login', { identifier: 'x', password: 'y' })).r.status); assert.deepEqual(codes, [401, 401, 401, 429, 429]); } finally { lim.srv.close(); }
  const ip = await boot({ api: { adminIpAllowlist: ['10.9.9.9'] } }); try { assert.equal((await ip.call('POST', '/api/v1/admin/auth/login', { email: 'a@b.com', password: 'x' })).r.status, 403); assert.equal((await ip.call('GET', '/api/v1/wallet')).r.status, 401); } finally { ip.srv.close(); }
  const px = await boot({ api: { trustProxy: true, rateLimit: { perMin: 1000, authPerMin: 2 } } });
  try { const hit = (xff: string) => px.call('POST', '/api/v1/auth/login', { identifier: 'x', password: 'y' }, { 'x-forwarded-for': xff }); await hit('1.1.1.1, 9.9.9.9'); await hit('6.6.6.6, 9.9.9.9'); assert.equal((await hit('7.7.7.7, 9.9.9.9')).r.status, 429); assert.equal((await hit('7.7.7.7, 8.8.8.8')).r.status, 401); } finally { px.srv.close(); }   // spoofed left-most entries don't evade limits
});
test('HTTP: webhook for provider callbacks only triggers a requery (never trusts the payload); every route is documented and authenticated correctly', async () => {
  const { c, srv, call } = await boot();
  try {
    await call('POST', '/api/v1/auth/register', { fullName: 'Test alice', username: 'alice', email: 'a@x.com', phone: '08011112222', password: 'correct-horse-9' }); const ta = (await call('POST', '/api/v1/auth/login', { identifier: 'alice', password: 'correct-horse-9' })).j.token;
    const d = await c.w.initiateFunding((await c.read(r => r.users.one({ username: 'alice' }))).id, naira(5000), 'cb-fund-0001'); c.gateway.settle(d.reference, 'success'); await c.w.verifyFunding(d.reference);
    c.provider.script = ['timeout']; c.provider.timeoutFinal = 'success'; const p = (await call('POST', '/api/v1/bill-payments', { productCode: 'MTN-AIRTIME', amountKobo: naira(100), beneficiary: { identifier: '08031234567' } }, { authorization: `Bearer ${ta}`, 'idempotency-key': 'cb-bill-00001' })).j; assert.equal(p.status, 'PENDING');
    const evil = await call('POST', '/api/v1/webhooks/provider/mock', { data: { requestId: 'whatever-unmatched', status: 'delivered' } }); assert.equal(evil.j.response, 'success'); assert.equal((await c.read(r => r.payments.get(p.id))).status, 'PENDING');          // payload claiming success changes nothing
    await call('POST', '/api/v1/webhooks/provider/mock', { requestId: p.reference.replace(/[^A-Za-z0-9]/g, '') }); assert.equal((await c.read(r => r.payments.get(p.id))).status, 'SUCCESS');                              // matching hint → authoritative requery
    for (const r of ROUTES) assert.ok(r.summary.length > 5 && ['user', 'admin', null].includes(r.auth)); const unauth = ROUTES.filter(r => !r.auth).map(r => r.path); assert.ok(unauth.every(p => /\/auth\/|\/webhooks\//.test(p) || p === ''), unauth.join());
  } finally { srv.close(); }
});
void mkAdmin;

import { test } from 'node:test'; import assert from 'node:assert/strict';
import { naira } from '../src/core.ts';
import { totpAt } from '../src/crypto.ts';
import { AdminService } from '../src/admin.ts';
import { ADMIN_PW, fund, key, mkAdmin, mkUser, rejects, setup } from './helpers.ts';

const qs = (s = '') => new URLSearchParams(s);
test('admin identity is separate: own passwords (12+ chars), own sessions, lockout, audit of failures', async () => {
  const c = await setup(); await rejects(c.a.createAdmin('x@waya.test', 'short', 'SUPPORT'), 'WEAK_PASSWORD'); await rejects(c.a.createAdmin('x@waya.test', ADMIN_PW, 'GOD' as any), 'INVALID_ROLE');
  const id = await mkAdmin(c); await rejects(mkAdmin(c), 'EMAIL_TAKEN'); const ut = await mkUser(c, 'alice'); void ut;
  const ua = (await c.w.login('alice', 'correct-horse-9')).token, t = await c.a.adminLogin('root@waya.test', ADMIN_PW);
  await rejects(c.a.adminAuthenticate(ua), 'UNAUTHENTICATED'); await rejects(c.w.authenticate(t.token), 'UNAUTHENTICATED'); assert.equal((await c.a.adminAuthenticate(t.token)).id, id);
  for (let i = 0; i < 5; i++) await rejects(c.a.adminLogin('root@waya.test', 'wrong-password-123'), 'BAD_CREDENTIALS'); await rejects(c.a.adminLogin('root@waya.test', ADMIN_PW), 'LOCKED');
  assert.ok((await c.read(r => r.audit.find({ action: 'admin.login_failed' }))).length >= 5); await c.a.adminLogout(t.token); await rejects(c.a.adminAuthenticate(t.token), 'UNAUTHENTICATED');
});
test('admin 2FA (TOTP): enrolment, required at login, wrong codes rejected, forced for production-style deployments', async () => {
  const c = await setup(), strict = new AdminService(c.w, { ints: c.ints, vault: c.vault, require2fa: true }), id = await strict.createAdmin('sec@waya.test', ADMIN_PW, 'SUPER_ADMIN');
  const l1 = await strict.adminLogin('sec@waya.test', ADMIN_PW); assert.equal(l1.scope, 'enroll');                         // no 2FA yet → enrol-only session
  const s = await strict.totpSetup(id); assert.match(s.otpauth, /^otpauth:\/\/totp\//); await rejects(strict.totpConfirm(id, '000000'), 'INVALID_CODE'); await strict.totpConfirm(id, totpAt(s.secret, c.clock.t));
  await rejects(strict.adminAuthenticate(l1.token), 'UNAUTHENTICATED');                                                  // old session revoked
  await rejects(strict.adminLogin('sec@waya.test', ADMIN_PW), 'TOTP_REQUIRED'); await rejects(strict.adminLogin('sec@waya.test', ADMIN_PW, '123456'), 'BAD_CREDENTIALS');
  const ok = await strict.adminLogin('sec@waya.test', ADMIN_PW, totpAt(s.secret, c.clock.t)); assert.equal(ok.scope, 'full'); assert.equal((await strict.adminMe(id)).totpEnabled, true);
  assert.ok(!JSON.stringify(await c.read(r => r.admins.get(id))).includes(s.secret));                                     // secret encrypted at rest
});
test('RBAC: each role can do only its job; denials are audited', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), root = await mkAdmin(c), sup = await mkAdmin(c, 'sup@waya.test', 'SUPPORT'), ops = await mkAdmin(c, 'ops@waya.test', 'OPERATIONS'), fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE'), cmp = await mkAdmin(c, 'cmp@waya.test', 'COMPLIANCE');
  await c.a.dashboard(sup); await c.a.userDetail(sup, a.id); await rejects(c.a.setUserStatus(sup, a.id, 'suspended', 'nope'), 'FORBIDDEN'); await rejects(c.a.listAudit(sup, qs()), 'FORBIDDEN'); await rejects(c.a.listIntegrations(ops), 'FORBIDDEN'); await rejects(c.a.updateSettings(fin, { moneyMovementEnabled: false, confirmPassword: ADMIN_PW }), 'FORBIDDEN');
  await c.a.setUserStatus(ops, a.id, 'suspended', 'review'); await c.a.setUserStatus(cmp, a.id, 'active', 'cleared'); await c.a.listAudit(cmp, qs()); await rejects(c.a.refund(ops, 'x', { reason: 'r', providerReversalRef: 'p' }), 'FORBIDDEN'); await rejects(c.a.listAdmins(fin), 'FORBIDDEN');
  await rejects(c.a.setUserTier(ops, a.id, 2, 'bvn seen'), 'FORBIDDEN'); await c.a.setUserTier(root, a.id, 2, 'manual review'); assert.equal((await c.w.me(a.id)).kycTier, 2);
  assert.ok((await c.a.listAudit(root, qs('outcome=DENIED'))).total >= 5);
});
test('admin management: create/role-change/deactivate need step-up; cannot demote yourself or remove the last super admin', async () => {
  const c = await setup(), root = await mkAdmin(c), root2 = await c.a.inviteAdmin(root, { email: 'r2@waya.test', password: 'another-strong-pass', role: 'SUPER_ADMIN', confirmPassword: ADMIN_PW });
  await rejects(c.a.inviteAdmin(root, { email: 'r3@waya.test', password: 'another-strong-pass', role: 'SUPPORT', confirmPassword: 'wrong' }), 'STEPUP_REQUIRED'); await rejects(c.a.updateAdmin(root, root, { role: 'SUPPORT', password: ADMIN_PW }), 'FORBIDDEN');
  await c.a.updateAdmin(root, root2, { role: 'FINANCE', password: ADMIN_PW }); await rejects(c.a.updateAdmin(root2, root, { active: false, password: 'another-strong-pass' }), 'FORBIDDEN');
  await c.a.updateAdmin(root, root2, { role: 'SUPER_ADMIN', password: ADMIN_PW }); const t = await c.a.adminLogin('r2@waya.test', 'another-strong-pass'); await c.a.updateAdmin(root, root2, { active: false, password: ADMIN_PW });
  await rejects(c.a.adminAuthenticate(t.token), 'UNAUTHENTICATED'); await rejects(c.a.adminLogin('r2@waya.test', 'another-strong-pass'), 'BAD_CREDENTIALS');
  const solo = await setup(), only = await mkAdmin(solo), x = await solo.a.inviteAdmin(only, { email: 'x@waya.test', password: 'another-strong-pass', role: 'SUPER_ADMIN', confirmPassword: ADMIN_PW }); await solo.a.updateAdmin(only, x, { active: false, password: ADMIN_PW });
  const sup = await solo.a.inviteAdmin(only, { email: 's@waya.test', password: 'another-strong-pass', role: 'SUPER_ADMIN', confirmPassword: ADMIN_PW }); await solo.a.updateAdmin(only, sup, { role: 'SUPPORT', password: ADMIN_PW });
  await rejects(solo.a.updateAdmin(sup, only, { role: 'SUPPORT', password: 'another-strong-pass' }), 'FORBIDDEN');
});
test('dashboard: users, volumes, statuses, revenue, wallet liabilities and queues are computed from real records', async () => {
  const c = await setup(), root = await mkAdmin(c), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); c.provider.commissionKobo = naira(10); await fund(c, a.id, naira(10_000));
  await c.w.purchase(a.id, { productCode: 'MTN-AIRTIME', amountKobo: naira(1000), beneficiary: { identifier: '08031234567' } }, key()); c.provider.script = ['failed']; await c.w.purchase(a.id, { productCode: 'MTN-AIRTIME', amountKobo: naira(500), beneficiary: { identifier: '08031234567' } }, key());
  c.provider.script = ['timeout']; await c.w.purchase(a.id, { productCode: 'MTN-AIRTIME', amountKobo: naira(200), beneficiary: { identifier: '08031234567' } }, key()); await c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(300) }, key());
  const d = await c.a.dashboard(root); assert.deepEqual(d.users, { total: 2, active: 2, suspended: 0, new7d: 2 }); assert.deepEqual([d.transactions.success, d.transactions.failed, d.transactions.pending], [1, 1, 1]);
  assert.equal(d.transactions.billVolumeKobo, naira(1000)); assert.equal(d.transactions.fundingVolumeKobo, naira(10_000)); assert.equal(d.transactions.transferVolumeKobo, naira(300)); assert.equal(d.revenueKobo, naira(10));
  assert.equal(d.platform.walletLiabilityKobo, naira(10_000 - 1000 - 200 - 300 + 300)); assert.equal(d.platform.heldKobo, naira(200)); assert.equal(d.platform.ledger.balanced, true); assert.equal(d.byCategory.find(x => x.status === 'SUCCESS')!.category, 'airtime'); assert.ok(d.series14d.length >= 1); void b;
});
test('user search is injection-safe and finds by username, email, phone and name; detail shows wallet, activity and risk', async () => {
  const c = await setup(), root = await mkAdmin(c), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola');
  assert.equal((await c.a.listUsers(root, qs('q=ali'))).rows[0].username, 'alice'); assert.equal((await c.a.listUsers(root, qs('q=%40bola'))).rows[0].username, 'bola'); assert.equal((await c.a.listUsers(root, qs('q=bola%40example'))).total, 1); assert.equal((await c.a.listUsers(root, qs('q=Test%20alice'))).total, 1);
  for (const evil of ["' OR 1=1 --", "'; DROP TABLE users; --", '%', '_', '\\']) assert.equal((await c.a.listUsers(root, new URLSearchParams({ q: evil }))).total, 0); assert.equal((await c.a.listUsers(root, qs())).total, 2);
  await c.a.setUserStatus(root, b.id, 'suspended', 'test'); assert.equal((await c.a.listUsers(root, qs('status=suspended'))).total, 1); const det = await c.a.userDetail(root, a.id); assert.equal(det.wallet.availableKobo, 0); assert.ok(det.user.createdAt); assert.ok(!JSON.stringify(det).includes('passwordHash'));
});
test('payment search/filter, detail (provider responses + ledger entries), requery', async () => {
  const c = await setup(), root = await mkAdmin(c), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(5000));
  const p1 = await c.w.purchase(a.id, { productCode: 'MTN-AIRTIME', amountKobo: naira(500), beneficiary: { identifier: '08031234567' } }, key()); c.provider.script = ['timeout']; const p2 = await c.w.purchase(a.id, { productCode: 'DStv-BASIC', beneficiary: { identifier: '7023118552' } }, key());
  assert.equal((await c.a.listPayments(root, qs('category=cable'))).rows[0].id, p2.id); assert.equal((await c.a.listPayments(root, qs('status=SUCCESS'))).total, 1); assert.equal((await c.a.listPayments(root, new URLSearchParams({ q: p1.reference }))).rows[0].id, p1.id);
  const d = await c.a.paymentDetail(root, p1.id); assert.deepEqual(d.ledger.map(l => l.kind), ['hold', 'settle']); assert.equal(d.providerLog[0].op, 'purchase'); assert.equal((await c.a.requeryPayment(root, p2.id)).status, 'SUCCESS'); assert.equal((await c.a.listDeposits(root, qs())).total, 1); assert.equal((await c.a.listTransfers(root, qs())).total, 0);
});
test('reconciliation report and ledger integrity expose stuck items and verify stored balances against immutable entries', async () => {
  const c = await setup(), root = await mkAdmin(c), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000)); c.provider.script = ['timeout']; c.provider.timeoutFinal = 'pending'; await c.w.purchase(a.id, { productCode: 'MTN-AIRTIME', amountKobo: naira(500), beneficiary: { identifier: '08031234567' } }, key());
  const rep = await c.a.reconciliationReport(root); assert.equal(rep.stuckPayments.length, 1); assert.equal(rep.heldFundsKobo, naira(500)); assert.deepEqual(rep.ledger.mismatches, []); assert.equal((await c.a.ledgerIntegrity(root)).trial.balanced, true);
  assert.deepEqual(await c.a.runReconcile(root), { resolved: 0, stillPending: 1, flagged: 0, deposits: 0, expiredRewards: 0 });
});
test('settings: limits validated and audited; changes take effect', async () => {
  const c = await setup(), root = await mkAdmin(c), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); await mkUser(c, 'cara'); await fund(c, a.id, naira(5000)); await c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(1000) }, key());
  await rejects(c.a.updateSettings(root, { limits: { '1': { dailyKobo: -1, balanceKobo: 5 } }, confirmPassword: ADMIN_PW }), 'INVALID_VALUE'); await c.a.updateSettings(root, { limits: { '1': { dailyKobo: naira(1500), balanceKobo: naira(300_000) } }, confirmPassword: ADMIN_PW });
  await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(600) }, key()), 'LIMIT_EXCEEDED'); await c.a.setUserTier(root, a.id, 2, 'bvn verified offline'); await c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(600) }, key());
  assert.ok((await c.a.listAudit(root, qs('action=settings.update'))).total === 1); assert.equal((await c.a.getSettings(root)).envGateLiveFunds, true); void b;
});
test('products and catalogue management: approve/activate/edit are audited; invalid ranges refused', async () => {
  const c = await setup(), root = await mkAdmin(c), sup = await mkAdmin(c, 's@waya.test', 'SUPPORT'); await rejects(c.a.updateProduct(sup, 'MTN-AIRTIME', { active: false }), 'FORBIDDEN'); await rejects(c.a.updateProduct(root, 'NOPE', { active: false }), 'NOT_FOUND');
  await rejects(c.a.updateProduct(root, 'MTN-AIRTIME', { minKobo: naira(10_000_000) }), 'INVALID_AMOUNT'); await c.a.updateProduct(root, 'MTN-AIRTIME', { name: 'MTN Airtime VTU', minKobo: naira(100) }); assert.equal((await c.a.listProducts(root, qs('category=airtime'))).rows.find(p => p.id === 'MTN-AIRTIME').minKobo, naira(100));
  assert.ok((await c.a.listAudit(root, qs('action=product.update'))).total === 1);
});

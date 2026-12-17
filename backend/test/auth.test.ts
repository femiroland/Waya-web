import { test } from 'node:test'; import assert from 'node:assert/strict';
import { naira } from '../src/core.ts';
import { ADMIN_PW, key, mkAdmin, mkUser, rejects, setup } from './helpers.ts';

test('registration: validation, uniqueness, hashing, email verification', async () => {
  const c = await setup(), a = await mkUser(c, 'femiroland'); assert.equal((await c.w.wallet(a.id)).availableKobo, 0);
  const base = { fullName: 'Other Person', username: 'other', email: 'o@y.com', phone: '08099999999', password: 'longenough1' };
  await rejects(c.w.register({ ...base, username: '@FemiRoland' }), 'USERNAME_TAKEN'); await rejects(c.w.register({ ...base, username: 'ab' }), 'INVALID_USERNAME');
  await rejects(c.w.register({ ...base, email: 'femiroland@example.com' }), 'EMAIL_TAKEN'); await rejects(c.w.register({ ...base, password: 'short' }), 'WEAK_PASSWORD'); await rejects(c.w.register({ ...base, phone: '12345' }), 'INVALID_PHONE');
  const u = await c.read(r => r.users.get(a.id)); assert.ok(!JSON.stringify(u).includes('correct-horse-9')); assert.match(u.passwordHash, /^scrypt|^\$|:/);
  await c.w.verifyEmail(a.vt!); assert.equal((await c.read(r => r.users.get(a.id))).emailVerified, true); await rejects(c.w.verifyEmail(a.vt!), 'INVALID_TOKEN');
});
test('phone numbers are normalised (+234 / 234 / 0 prefixes) and login works with username, email or phone', async () => {
  const c = await setup(); await c.w.register({ fullName: 'Pho Ne', username: 'phone1', email: 'p1@x.com', phone: '+2348031230000', password: 'longenough1' });
  await rejects(c.w.register({ fullName: 'Pho Ne', username: 'phone2', email: 'p2@x.com', phone: '08031230000', password: 'longenough1' }), 'PHONE_TAKEN');
  for (const id of ['phone1', '@PHONE1', 'p1@x.com', '08031230000', '2348031230000']) assert.ok((await c.w.login(id, 'longenough1')).token);
});
test('login, logout, lockout, password reset, suspended accounts', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); const { token } = await c.w.login('alice', 'correct-horse-9'); assert.equal(await c.w.authenticate(token), a.id);
  await c.w.logout(token); await rejects(c.w.authenticate(token), 'UNAUTHENTICATED');
  for (let i = 0; i < 5; i++) await rejects(c.w.login('alice', 'wrong-password'), 'BAD_CREDENTIALS'); await rejects(c.w.login('alice', 'correct-horse-9'), 'LOCKED');
  assert.ok((await c.read(r => r.audit.find({ action: 'auth.login_failed' }))).length >= 5);                           // login attempts are monitored
  c.clock.t += 16 * 60_000; const t2 = (await c.w.login('alice', 'correct-horse-9')).token;
  const { token: rt } = await c.w.requestPasswordReset('alice@example.com'); await c.w.resetPassword(rt!, 'brand-new-pass-1'); await rejects(c.w.authenticate(t2), 'UNAUTHENTICATED');
  await rejects(c.w.resetPassword(rt!, 'another-pass-123'), 'INVALID_TOKEN'); await c.w.login('alice', 'brand-new-pass-1'); assert.equal((await c.w.requestPasswordReset('nobody@example.com')).token, null);
  const ops = await mkAdmin(c, 'ops@waya.test', 'OPERATIONS'); await c.a.setUserStatus(ops, a.id, 'suspended', 'fraud review'); await rejects(c.w.login('alice', 'brand-new-pass-1'), 'ACCOUNT_RESTRICTED');
});
test('refresh tokens rotate; reusing an old one kills the whole session family', async () => {
  const c = await setup(); await mkUser(c, 'alice'); const l = await c.w.login('alice', 'correct-horse-9');
  const r1 = await c.w.refresh(l.refreshToken); assert.notEqual(r1.refreshToken, l.refreshToken); assert.equal((await c.w.authenticate(r1.token)).length > 0, true);
  await rejects(c.w.refresh(l.refreshToken), 'UNAUTHENTICATED');                      // replay of a used token = theft signal
  await rejects(c.w.authenticate(r1.token), 'UNAUTHENTICATED'); await rejects(c.w.refresh(r1.refreshToken), 'UNAUTHENTICATED');
  assert.ok((await c.read(r => r.audit.find({ action: 'auth.refresh_reuse_detected' }))).length === 1);
  const l2 = await c.w.login('alice', 'correct-horse-9'); await c.w.logout(l2.token, l2.refreshToken); await rejects(c.w.refresh(l2.refreshToken), 'UNAUTHENTICATED');
  const l3 = await c.w.login('alice', 'correct-horse-9'); c.clock.t += 31 * 864e5; await rejects(c.w.refresh(l3.refreshToken), 'UNAUTHENTICATED');
});
test('change password: needs current password, revokes other sessions, keeps this one alive', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), s1 = await c.w.login('alice', 'correct-horse-9'), s2 = await c.w.login('alice', 'correct-horse-9');
  await rejects(c.w.changePassword(a.id, 'wrong', 'new-password-12'), 'BAD_CREDENTIALS'); const n = await c.w.changePassword(a.id, 'correct-horse-9', 'new-password-12');
  await rejects(c.w.authenticate(s1.token), 'UNAUTHENTICATED'); await rejects(c.w.authenticate(s2.token), 'UNAUTHENTICATED'); assert.equal(await c.w.authenticate(n.token), a.id); await rejects(c.w.login('alice', 'correct-horse-9'), 'BAD_CREDENTIALS');
});
test('phone OTP: delivered by SMS, expires, limited attempts, resend cooldown', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); const o = await c.w.requestPhoneOtp(a.id); assert.match(o.code!, /^\d{6}$/);
  await rejects(c.w.requestPhoneOtp(a.id), 'TOO_SOON'); await c.w.flushOutbox(); assert.ok(c.sender.sent.some(m => m.channel === 'sms' && m.text.includes(o.code!)));
  await rejects(c.w.verifyPhoneOtp(a.id, '000000'), 'INVALID_CODE'); await c.w.verifyPhoneOtp(a.id, o.code!); assert.equal((await c.w.me(a.id)).phoneVerified, true);
  const b = await mkUser(c, 'bola'); c.clock.t += 61_000; const o2 = await c.w.requestPhoneOtp(b.id); for (let i = 0; i < 5; i++) await rejects(c.w.verifyPhoneOtp(b.id, '111111'), 'INVALID_CODE'); await rejects(c.w.verifyPhoneOtp(b.id, o2.code!), 'INVALID_CODE');
  const d = await mkUser(c, 'dayo'); c.clock.t += 61_000; const o3 = await c.w.requestPhoneOtp(d.id); c.clock.t += 11 * 60_000; await rejects(c.w.verifyPhoneOtp(d.id, o3.code!), 'INVALID_CODE');
});
test('outbox: verification emails are sent, bodies scrubbed after sending, failures retried with backoff', async () => {
  const c = await setup(); await mkUser(c, 'alice'); await c.w.flushOutbox(); const m = c.sender.sent.find(x => x.channel === 'email')!; assert.match(m.text, /#verify\//);
  assert.ok((await c.read(r => r.outbox.find({ status: 'SENT' }))).every(x => x.text === '[sent]'));                   // token no longer sits in the database
  const failing = { send: async () => { throw new Error('smtp down'); } }; (c.w.messenger as any).dev = failing; await c.w.requestPasswordReset('alice@example.com'); assert.equal(await c.w.flushOutbox(), 0);
  const q = (await c.read(r => r.outbox.find({ status: 'PENDING' })))[0]; assert.equal(q.attempts, 1); assert.ok(q.nextAt > c.clock.t);
});
test('verification/reset tokens and OTPs are NOT returned unless dev mode is on', async () => {
  const c = await setup({ exposeDevTokens: false }), r = await c.w.register({ fullName: 'No Leak', username: 'noleak', email: 'n@x.com', phone: '08077770000', password: 'longenough1' });
  assert.equal(r.emailVerificationToken, undefined); assert.equal((await c.w.requestPasswordReset('n@x.com')).token, null); assert.equal((await c.w.requestPhoneOtp(r.user.id)).code, undefined);
});
test('username lookup exposes only username + display name', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await mkUser(c, 'bola'); const r = await c.w.lookupUsername(a.id, '@Bola');
  assert.deepEqual(Object.keys(r).sort(), ['displayName', 'username']); assert.equal(r.displayName, 'Test bola'); await rejects(c.w.lookupUsername(a.id, 'ghost'), 'NOT_FOUND');
});
test('KYC is never simulated: submissions are refused until a verification partner adapter exists; a fake adapter upgrades the tier and stores no raw ID', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await rejects(c.w.submitKyc(a.id, { kind: 'BVN', number: '12345678901' }), 'KYC_UNAVAILABLE'); await rejects(c.w.submitKyc(a.id, { kind: 'BVN', number: '123' }), 'INVALID_ID');
  c.w.kycProvider = { verify: async () => ({ status: 'VERIFIED', providerRef: 'T1', nameMatch: true }) }; assert.equal((await c.w.submitKyc(a.id, { kind: 'BVN', number: '12345678901' })).status, 'VERIFIED');
  assert.equal((await c.w.me(a.id)).kycTier, 2); const rec = await c.read(r => r.kyc.find({ userId: a.id })); assert.equal(rec[0].last4, '8901'); assert.ok(!JSON.stringify(rec).includes('12345678901'));
  void naira; void key; void ADMIN_PW;
});

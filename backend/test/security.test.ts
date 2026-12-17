import { test } from 'node:test'; import assert from 'node:assert/strict';
import { naira } from '../src/core.ts';
import { signJwt, verifyJwt } from '../src/crypto.ts';
import { Waya } from '../src/waya.ts';
import { fund, key, mkUser, rejects, setup } from './helpers.ts';

test('production safety: sandbox mocks can never move money when live funds are on', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); const prod = await Waya.create({ cfg: { ...c.w.cfg, env: 'production' }, db: c.db, gateway: c.w.gateway, providers: c.w.providers, ints: c.ints });
  await rejects(prod.initiateFunding(a.id, naira(1000), key()), 'SANDBOX_IN_PRODUCTION'); await fund(c, a.id, naira(1000));
  await rejects(prod.purchase(a.id, { productCode: 'MTN-AIRTIME', amountKobo: naira(500), beneficiary: { identifier: '08031234567' } }, key()), 'SANDBOX_IN_PRODUCTION');
  const off = await Waya.create({ cfg: { ...c.w.cfg, env: 'production', liveFunds: false }, db: c.db, gateway: c.w.gateway, providers: c.w.providers, ints: c.ints }); await rejects(off.initiateFunding(a.id, naira(1000), key()), 'FEATURE_DISABLED');
});
test('tokens: tampering, wrong secret, expiry and audience confusion are rejected', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), { token } = await c.w.login('alice', 'correct-horse-9'); const [h, p, s] = token.split('.');
  const forged = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), sub: 'usr_other' })).toString('base64url')}.${s}`; await rejects(c.w.authenticate(forged), 'UNAUTHENTICATED');
  await rejects(c.w.authenticate(signJwt({ sub: a.id, jti: 'x', aud: 'user' }, 'z'.repeat(32), 900, c.clock.t)), 'UNAUTHENTICATED'); await rejects(c.w.authenticate(signJwt({ sub: a.id, jti: 'x', aud: 'user' }, 'j'.repeat(32), 1, c.clock.t - 5000)), 'UNAUTHENTICATED');
  assert.throws(() => verifyJwt('garbage', 'j'.repeat(32), 0)); c.clock.t += 16 * 60_000; await rejects(c.w.authenticate(token), 'UNAUTHENTICATED');                // access tokens are short-lived
  await rejects(c.w.authenticate(signJwt({ sub: a.id, jti: 'nope', aud: 'admin' }, 'j'.repeat(32), 900, c.clock.t)), 'UNAUTHENTICATED');
});
test('idempotency keys are scoped per user and per operation; a different user cannot replay someone else\'s key', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'), z = await mkUser(c, 'cara'); await fund(c, a.id, naira(1000)); await fund(c, b.id, naira(1000));
  const t1 = await c.w.transfer(a.id, { toUsername: 'cara', amountKobo: naira(100) }, 'shared-key-0001'), t2 = await c.w.transfer(b.id, { toUsername: 'cara', amountKobo: naira(100) }, 'shared-key-0001'); assert.notEqual(t1.id, t2.id); assert.equal((await c.w.wallet(z.id)).availableKobo, naira(200));
});
test('hostile input is treated as data: SQL metacharacters, huge or odd values never corrupt state', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000));
  for (const u of ["x' OR '1'='1", 'a;DROP TABLE users', '<script>alert(1)</script>', '../../etc/passwd', '\u0000', 'a'.repeat(5000)]) await rejects(c.w.lookupUsername(a.id, u), 'NOT_FOUND');
  await rejects(c.w.transfer(a.id, { toUsername: "bola'; DELETE FROM ledger_entries;--", amountKobo: 100 }, key()), 'NOT_FOUND'); await rejects(c.w.transfer(a.id, { toUsername: 'alice', amountKobo: Number.MAX_SAFE_INTEGER + 1 }, key()), 'INVALID_AMOUNT');
  for (const amt of [0, -5, NaN, Infinity, '100' as any, null as any, 1e21]) await rejects(c.w.transfer(a.id, { toUsername: 'alice', amountKobo: amt }, key()), 'INVALID_AMOUNT');
  await rejects(c.w.register({ fullName: '<img src=x onerror=1> Bob', username: 'xss', email: 'x@y.com', phone: '08012340000', password: 'longenough1' }), 'INVALID_NAME'); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000));
  assert.equal((await c.read(r => r.ledger.integrity())).trial.balanced, true);
});
test('passwords: hashed with a per-user salt, never logged or returned; login for unknown users costs the same and reveals nothing', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); const [ua, ub] = await Promise.all([a.id, b.id].map(id => c.read(r => r.users.get(id)))); assert.notEqual(ua.passwordHash, ub.passwordHash);
  const e1 = await c.w.login('alice', 'wrong-password').catch(e => e), e2 = await c.w.login('ghost-user', 'wrong-password').catch(e => e); assert.equal(e1.code, e2.code); assert.equal(e1.message, e2.message);
  assert.ok(!JSON.stringify(await c.w.me(a.id)).includes('passwordHash')); assert.ok(!JSON.stringify(await c.read(r => r.audit.find())).includes('correct-horse'));
});
test('a suspended user\'s existing sessions stop working immediately', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), { token, refreshToken } = await c.w.login('alice', 'correct-horse-9'), ops = await c.a.createAdmin('o@waya.test', 'admin-pass-12345', 'OPERATIONS');
  await c.a.setUserStatus(ops, a.id, 'suspended', 'investigation'); await rejects(c.w.authenticate(token), 'UNAUTHENTICATED'); await rejects(c.w.refresh(refreshToken), 'UNAUTHENTICATED'); await rejects(c.w.requestPasswordReset('alice@example.com').then(r => { if (r.token) throw Object.assign(new Error('x'), { code: 'LEAK' }); throw Object.assign(new Error('x'), { code: 'NOLEAK' }); }), 'NOLEAK');
});

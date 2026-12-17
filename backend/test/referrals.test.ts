import { test } from 'node:test'; import assert from 'node:assert/strict';
import { acct, naira } from '../src/core.ts';
import { fund, key, mkAdmin, mkUser, rejects, setup, type Ctx } from './helpers.ts';

const buy = (c: Ctx, uid: string, amt = naira(2000), code = 'MTN-AIRTIME', ident = '08031234567') => c.w.purchase(uid, { productCode: code, amountKobo: amt, beneficiary: { identifier: ident } }, key());
async function referred(c: Ctx, referrer: { code: string }, name: string) { const u = await mkUser(c, name, referrer.code); await fund(c, u.id, naira(5000)); return u; }
const on = (c: Ctx, root: string) => c.a.setReferralConfig(root, { enabled: true });

test('referrals disabled by default: no reward accrues until an administrator activates', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await referred(c, a, 'bola'); await buy(c, b.id);
  assert.equal((await c.w.referralSummary(a.id)).availableKobo, 0); await rejects(c.w.redeemRewards(a.id), 'FEATURE_DISABLED');
});
test('only SUPER_ADMIN can configure referrals; values validated', async () => {
  const c = await setup(), ops = await mkAdmin(c, 'o@waya.test', 'OPERATIONS'), root = await mkAdmin(c);
  await rejects(c.a.setReferralConfig(ops, { enabled: true }), 'FORBIDDEN'); await on(c, root); assert.equal((await c.read(r => r.settings.get('main'))).referralEnabled, true);
  await rejects(c.a.setReferralConfig(root, { rewardKobo: -5 }), 'INVALID_VALUE'); await c.a.setReferralConfig(root, { rewardKobo: naira(200) });
  const a = await mkUser(c, 'alice'), b = await referred(c, a, 'bola'); await buy(c, b.id); assert.equal((await c.w.referralSummary(a.id)).availableKobo, naira(200));
});
test('eligible referral earns ₦100 once; below-threshold, betting, invalid and duplicate referrals earn nothing', async () => {
  const c = await setup(), root = await mkAdmin(c); await on(c, root);
  const a = await mkUser(c, 'alice'), b = await referred(c, a, 'bola'), d = await referred(c, a, 'dayo'); await referred(c, a, 'emeka');
  await buy(c, b.id, naira(500)); assert.equal((await c.w.referralSummary(a.id)).availableKobo, 0);
  await buy(c, d.id, naira(2000), 'Bet9ja-FUND', 'BX-220931'); assert.equal((await c.w.referralSummary(a.id)).availableKobo, 0);
  await buy(c, b.id); await buy(c, b.id); assert.equal((await c.w.referralSummary(a.id)).availableKobo, naira(100));
  await buy(c, d.id); assert.equal((await c.w.referralSummary(a.id)).availableKobo, naira(200)); assert.equal(await c.read(r => r.rewards.count()), 2);
  const self = await c.w.register({ fullName: 'Self Ref', username: 'selfref', email: 's@x.com', phone: '08055550000', password: 'longenough1', referralCode: 'NOPE' }); assert.equal(self.referralApplied, false);
  assert.equal(await c.read(r => r.referrals.count()), 3); assert.equal((await c.read(r => r.ledger.integrity())).trial.balanced, true);
});
test('referrals from the same network are flagged and earn nothing until an admin approves', async () => {
  const c = await setup(), root = await mkAdmin(c); await on(c, root); const a = (await c.w.register({ fullName: 'Ali Ce', username: 'alice', email: 'a@x.com', phone: '08011110001', password: 'longenough1' }, { ipHash: 'same' })).user;
  const b = await c.w.register({ fullName: 'Bo La', username: 'bola', email: 'b@x.com', phone: '08011110002', password: 'longenough1', referralCode: a.referralCode }, { ipHash: 'same' }); await fund(c, b.user.id, naira(5000)); await buy(c, b.user.id);
  assert.equal((await c.w.referralSummary(a.id)).availableKobo, 0); const ov = await c.a.referralOverview(root); assert.equal(ov.summary.flagged, 1);
  await c.a.decideReferral(root, ov.rows[0].id, 'approve', 'verified different households'); await buy(c, b.user.id); assert.equal((await c.w.referralSummary(a.id)).availableKobo, naira(100));
});
test('monthly cap of 10, redemption minimum ₦1,000, redemption credits wallet from the rewards ledger', async () => {
  const c = await setup(), root = await mkAdmin(c); await on(c, root); const a = await mkUser(c, 'alice');
  for (let i = 0; i < 11; i++) { const u = await referred(c, a, `ref${i}x`); await buy(c, u.id); if (i === 0) await rejects(c.w.redeemRewards(a.id), 'BELOW_MINIMUM'); }
  const s = await c.w.referralSummary(a.id); assert.equal(s.rewards.length, 10); assert.equal(s.availableKobo, naira(1000)); assert.equal(await c.read(r => r.referrals.count({ status: 'CAPPED' })), 1);
  assert.equal((await c.w.redeemRewards(a.id)).redeemedKobo, naira(1000)); assert.deepEqual(await c.w.wallet(a.id), { availableKobo: naira(1000), pendingKobo: 0, rewardsKobo: 0 });
  assert.equal((await c.read(r => r.ledger.account(acct.promo)))!.balance, naira(1000)); await rejects(c.w.redeemRewards(a.id), 'BELOW_MINIMUM');
});
test('rewards expire after 30 days and cannot be redeemed; budget is returned', async () => {
  const c = await setup(), root = await mkAdmin(c); await on(c, root); const a = await mkUser(c, 'alice');
  for (let i = 0; i < 10; i++) { const u = await referred(c, a, `exp${i}x`); await buy(c, u.id); }
  c.clock.t += 31 * 864e5; await rejects(c.w.redeemRewards(a.id), 'BELOW_MINIMUM'); assert.equal((await c.w.referralSummary(a.id)).availableKobo, 0);
  assert.equal((await c.read(r => r.ledger.account(acct.promo)))!.balance, 0); assert.equal((await c.w.wallet(a.id)).rewardsKobo, 0);
});

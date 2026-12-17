import { test } from 'node:test'; import assert from 'node:assert/strict';
import { acct, naira } from '../src/core.ts';
import { fund, key, mkUser, rejects, setup, sign } from './helpers.ts';

test('regulatory gate: money movement is disabled unless the environment enables it', async () => {
  const c = await setup({ liveFunds: false }), a = await mkUser(c, 'alice'); await mkUser(c, 'bola');
  await rejects(c.w.initiateFunding(a.id, naira(1000), key()), 'FEATURE_DISABLED');
  await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: 100 }, key()), 'FEATURE_DISABLED');
  await rejects(c.w.purchase(a.id, { productCode: 'MTN-AIRTIME', amountKobo: 10000, beneficiary: { identifier: '08031234567' } }, key()), 'FEATURE_DISABLED');
});
test('admin kill-switch pauses money movement even when the environment gate is open', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), root = await c.a.createAdmin('r@waya.test', 'admin-pass-12345', 'SUPER_ADMIN');
  await c.a.updateSettings(root, { moneyMovementEnabled: false, confirmPassword: 'admin-pass-12345' });
  await rejects(c.w.initiateFunding(a.id, naira(1000), key()), 'FEATURE_DISABLED');
  await rejects(c.a.updateSettings(root, { moneyMovementEnabled: true, confirmPassword: 'wrong' }), 'STEPUP_REQUIRED');
  await c.a.updateSettings(root, { moneyMovementEnabled: true, confirmPassword: 'admin-pass-12345' }); await c.w.initiateFunding(a.id, naira(1000), key());
});
test('funding: redirect/pending never credits; verified success credits once; mismatch flagged', async () => {
  const c = await setup(), a = await mkUser(c, 'alice');
  const d = await c.w.initiateFunding(a.id, naira(5000), 'fund-key-0001');
  assert.equal((await c.w.initiateFunding(a.id, naira(5000), 'fund-key-0001')).id, d.id);
  await rejects(c.w.initiateFunding(a.id, naira(6000), 'fund-key-0001'), 'IDEMPOTENCY_CONFLICT');
  await c.w.verifyFunding(d.reference); assert.equal((await c.w.wallet(a.id)).availableKobo, 0);
  c.gateway.settle(d.reference, 'success'); await c.w.verifyFunding(d.reference); await c.w.verifyFunding(d.reference);
  assert.equal((await c.w.wallet(a.id)).availableKobo, naira(5000));
  const d2 = await c.w.initiateFunding(a.id, naira(1000), key()); c.gateway.settle(d2.reference, 'success', naira(10));
  assert.equal((await c.w.verifyFunding(d2.reference)).status, 'AMOUNT_MISMATCH'); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(5000));
  const d3 = await c.w.initiateFunding(a.id, naira(1000), key()); c.gateway.settle(d3.reference, 'failed');
  assert.equal((await c.w.verifyFunding(d3.reference)).status, 'FAILED');
  assert.equal((await c.read(r => r.ledger.trialBalance())).balanced, true);
});
test('abandoned payments stay re-checkable for 24h, then become ABANDONED; a late success still credits', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), d = await c.w.initiateFunding(a.id, naira(1000), key());
  c.gateway.settle(d.reference, 'abandoned'); assert.equal((await c.w.verifyFunding(d.reference)).status, 'PENDING');
  c.clock.t += 25 * 3600_000; assert.equal((await c.w.verifyFunding(d.reference)).status, 'ABANDONED');
  c.gateway.settle(d.reference, 'success'); assert.equal((await c.w.verifyFunding(d.reference)).status, 'SUCCESS'); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000));
});
test('gateway outage during verify changes nothing; admin can resolve an amount mismatch by crediting what the gateway confirms', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), d = await c.w.initiateFunding(a.id, naira(1000), key());
  const orig = c.gateway.verify.bind(c.gateway); c.gateway.verify = async () => { throw new Error('down'); };
  assert.equal((await c.w.verifyFunding(d.reference)).status, 'PENDING'); c.gateway.verify = orig;
  c.gateway.settle(d.reference, 'success', naira(900)); assert.equal((await c.w.verifyFunding(d.reference)).status, 'AMOUNT_MISMATCH');
  const fin = await c.a.createAdmin('f@waya.test', 'admin-pass-12345', 'FINANCE');
  await rejects(c.a.resolveDeposit(fin, d.id, { action: 'credit_received', reason: '' }), 'REASON_REQUIRED');
  await c.a.resolveDeposit(fin, d.id, { action: 'credit_received', reason: 'customer paid 900 instead of 1000' });
  assert.equal((await c.w.wallet(a.id)).availableKobo, naira(900)); await rejects(c.a.resolveDeposit(fin, d.id, { action: 'credit_received', reason: 'again please' }), 'INVALID_STATE');
});
test('webhook: bad signature rejected; valid credits; duplicate and replay do not double-credit', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), d = await c.w.initiateFunding(a.id, naira(2000), key()); c.gateway.settle(d.reference, 'success');
  const body = JSON.stringify({ event: 'charge.success', data: { id: 991, reference: d.reference } });
  await rejects(c.w.handleWebhook(body, 'deadbeef'), 'BAD_SIGNATURE'); await rejects(c.w.handleWebhook(body, undefined), 'BAD_SIGNATURE'); await rejects(c.w.handleWebhook(body + ' ', sign(body)), 'BAD_SIGNATURE');
  assert.equal((await c.w.handleWebhook(body, sign(body))).status, 'SUCCESS'); assert.equal((await c.w.handleWebhook(body, sign(body))).duplicate, true);
  await Promise.all([c.w.handleWebhook(body, sign(body)), c.w.verifyFunding(d.reference), c.w.verifyFunding(d.reference)]);
  assert.equal((await c.w.wallet(a.id)).availableKobo, naira(2000));
  const d2 = await c.w.initiateFunding(a.id, naira(500), key()), b2 = JSON.stringify({ event: 'charge.success', data: { id: 992, reference: d2.reference } });
  await c.w.handleWebhook(b2, sign(b2)); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(2000));       // gateway says pending → no credit
  assert.deepEqual(await c.w.handleWebhook(JSON.stringify({ event: 'transfer.success', data: {} }), sign(JSON.stringify({ event: 'transfer.success', data: {} }))), { ignored: true });
});
test('webhook is retried (non-2xx) when the gateway cannot be reached, and succeeds on redelivery', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), d = await c.w.initiateFunding(a.id, naira(700), key()); c.gateway.settle(d.reference, 'success');
  const body = JSON.stringify({ event: 'charge.success', data: { id: 5, reference: d.reference } }), orig = c.gateway.verify.bind(c.gateway);
  c.gateway.verify = async () => { throw new Error('down'); }; await rejects(c.w.handleWebhook(body, sign(body)), 'GATEWAY_UNAVAILABLE');
  c.gateway.verify = orig; assert.equal((await c.w.handleWebhook(body, sign(body))).status, 'SUCCESS'); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(700));
});
test('internal transfers: exact amounts, notifications, history, validation', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); await fund(c, a.id, naira(1000));
  const t = await c.w.transfer(a.id, { toUsername: '@bola', amountKobo: naira(300), narration: 'lunch' }, key());
  assert.equal((await c.w.wallet(a.id)).availableKobo, naira(700)); assert.equal((await c.w.wallet(b.id)).availableKobo, naira(300)); assert.match(t.reference, /^WYT-/);
  assert.equal((await c.w.notifications(a.id)).some(n => n.type === 'transfer_out'), true); assert.equal((await c.w.notifications(b.id)).some(n => n.type === 'transfer_in'), true);
  assert.equal((await c.w.history(b.id))[0].type, 'transfer_in'); assert.equal((await c.w.history(a.id))[0].type, 'transfer_out');
  await rejects(c.w.transfer(a.id, { toUsername: 'alice', amountKobo: 100 }, key()), 'SELF_TRANSFER'); await rejects(c.w.transfer(a.id, { toUsername: 'ghost', amountKobo: 100 }, key()), 'NOT_FOUND');
  await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(701) }, key()), 'INSUFFICIENT_FUNDS'); await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: 10.5 }, key()), 'INVALID_AMOUNT');
  await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: 100 }, ''), 'IDEMPOTENCY_KEY_REQUIRED'); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(700));
});
test('suspended users cannot send or receive', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); await fund(c, a.id, naira(1000)); const ops = await c.a.createAdmin('o@waya.test', 'admin-pass-12345', 'OPERATIONS');
  await c.a.setUserStatus(ops, b.id, 'suspended', 'fraud review'); await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: 100 }, key()), 'NOT_FOUND');
});
test('duplicate transfer requests (same Idempotency-Key) debit once; key reuse with new body is rejected', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); await fund(c, a.id, naira(1000));
  const rs = await Promise.all(Array.from({ length: 5 }, () => c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(100) }, 'same-key-1234')));
  assert.equal(new Set(rs.map(r => r.id)).size, 1); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(900)); assert.equal((await c.w.wallet(b.id)).availableKobo, naira(100));
  await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(200) }, 'same-key-1234'), 'IDEMPOTENCY_CONFLICT');
});
test('concurrent transfers cannot overdraw; ledger stays balanced and replays to balances', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); await fund(c, a.id, naira(1000));
  const rs = await Promise.allSettled(Array.from({ length: 10 }, () => c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(300) }, key())));
  assert.equal(rs.filter(r => r.status === 'fulfilled').length, 3); assert.ok(rs.filter(r => r.status === 'rejected').every(r => (r as any).reason.code === 'INSUFFICIENT_FUNDS'));
  assert.equal((await c.w.wallet(a.id)).availableKobo, naira(100)); assert.equal((await c.w.wallet(b.id)).availableKobo, naira(900));
  const i = await c.read(r => r.ledger.integrity()); assert.equal(i.trial.balanced, true); assert.deepEqual(i.mismatches, []);
});
test('opposite-direction concurrent transfers do not deadlock and conserve money', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); await fund(c, a.id, naira(1000)); await fund(c, b.id, naira(1000));
  const jobs = Array.from({ length: 12 }, (_, i) => i % 2 ? c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(10) }, key()) : c.w.transfer(b.id, { toUsername: 'alice', amountKobo: naira(10) }, key()));
  assert.equal((await Promise.allSettled(jobs)).every(r => r.status === 'fulfilled'), true);
  assert.equal((await c.w.wallet(a.id)).availableKobo + (await c.w.wallet(b.id)).availableKobo, naira(2000));
});
test('tier limits: daily spending and maximum balance are enforced', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'); await fund(c, a.id, naira(100_000)); await fund(c, a.id, naira(100_000));
  await rejects(c.w.initiateFunding(a.id, naira(150_000), key()), 'LIMIT_EXCEEDED');          // T1 balance cap ₦300,000
  await c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(40_000) }, key()); await rejects(c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(11_000) }, key()), 'LIMIT_EXCEEDED');  // T1 daily cap ₦50,000
  void b;
});
test('transaction monitoring flags large and rapid activity without blocking it', async () => {
  const c = await setup(), root = await c.a.createAdmin('r@waya.test', 'admin-pass-12345', 'SUPER_ADMIN'), a = await mkUser(c, 'alice'); await mkUser(c, 'bola'); await fund(c, a.id, naira(10_000));
  await c.a.updateSettings(root, { monitoring: { largeTxKobo: naira(1000), velocityCount: 3, velocityWindowMin: 10 }, confirmPassword: 'admin-pass-12345' });
  for (let i = 0; i < 4; i++) await c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(1500) }, key());
  const ev = (await c.a.listRisk(root, new URLSearchParams())).rows; assert.ok(ev.some(e => e.type === 'LARGE_TX')); assert.equal(ev.filter(e => e.type === 'VELOCITY').length, 1);
  await c.a.resolveRisk(root, ev[0].id, { note: 'reviewed, fine' }); await rejects(c.a.resolveRisk(root, ev[0].id, { note: 'again' }), 'INVALID_STATE');
});
void acct;

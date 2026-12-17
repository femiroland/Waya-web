import { test } from 'node:test'; import assert from 'node:assert/strict';
import { acct, naira } from '../src/core.ts';
import { ADMIN_PW, fund, key, mkAdmin, mkUser, rejects, setup } from './helpers.ts';

const airtime = (amt = naira(500), id = '08031234567') => ({ productCode: 'MTN-AIRTIME', amountKobo: amt, beneficiary: { identifier: id } });
const trial = (c: any) => c.read((r: any) => r.ledger.integrity());

test('bill payment for someone else: payer and beneficiary stored separately; wallet debited; receipt', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(10000));
  const p = await c.w.purchase(a.id, { productCode: 'IKEDC-POWER', amountKobo: naira(5000), beneficiary: { identifier: '45002211873', name: 'Mama', meterType: 'prepaid' }, saveBeneficiary: true }, key());
  assert.equal(p.status, 'SUCCESS'); assert.equal(p.payerId, a.id); assert.equal(p.beneficiary.identifier, '45002211873'); assert.ok(p.token);
  assert.deepEqual(await c.w.wallet(a.id), { availableKobo: naira(5000), pendingKobo: 0, rewardsKobo: 0 });
  const r = await c.w.receipt(a.id, p.id); assert.equal(r.environment, 'SANDBOX'); assert.equal(r.beneficiary.name, 'Mama'); assert.equal((await c.w.listBeneficiaries(a.id)).length, 1);
  await c.w.purchase(a.id, { productCode: 'IKEDC-POWER', amountKobo: naira(1000), beneficiary: { identifier: '45002211873', name: 'Mama', meterType: 'prepaid' }, saveBeneficiary: true }, key());
  assert.equal((await c.w.listBeneficiaries(a.id)).length, 1);                                  // saved once
  const b = await mkUser(c, 'bola'); await rejects(c.w.receipt(b.id, p.id), 'NOT_FOUND'); assert.equal((await trial(c)).trial.balanced, true);
});
test('bill validation: amount, identifier, meter type, product, insufficient funds', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000));
  await rejects(c.w.purchase(a.id, airtime(naira(10)), key()), 'INVALID_AMOUNT'); await rejects(c.w.purchase(a.id, airtime(naira(500), '123'), key()), 'INVALID_BENEFICIARY');
  await rejects(c.w.purchase(a.id, { productCode: 'IKEDC-POWER', amountKobo: naira(1000), beneficiary: { identifier: '45002211873' } }, key()), 'INVALID_BENEFICIARY');
  await rejects(c.w.purchase(a.id, { productCode: 'DStv-BASIC', amountKobo: naira(1), beneficiary: { identifier: '7023118552' } }, key()), 'INVALID_AMOUNT');
  await rejects(c.w.purchase(a.id, { productCode: 'NOPE', amountKobo: 1000, beneficiary: { identifier: '1' } }, key()), 'NOT_FOUND'); await rejects(c.w.purchase(a.id, airtime(naira(1001)), key()), 'INSUFFICIENT_FUNDS');
  assert.equal((await c.w.validateBeneficiary('DStv-BASIC', '7023118000')).valid, false); assert.equal((await c.w.validateBeneficiary('DStv-BASIC', '7023118552')).valid, true);
  assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000));
});
test('inactive or unapproved products cannot be bought; catalogue hides them', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), root = await mkAdmin(c); await fund(c, a.id, naira(1000));
  await c.a.updateProduct(root, 'MTN-AIRTIME', { approved: false }); await rejects(c.w.purchase(a.id, airtime(), key()), 'NOT_FOUND');
  assert.ok(!(await c.w.catalog('airtime')).some(p => p.code === 'MTN-AIRTIME')); await c.a.updateProduct(root, 'MTN-AIRTIME', { approved: true }); assert.equal((await c.w.purchase(a.id, airtime(), key())).status, 'SUCCESS');
});
test('duplicate purchase request hits the provider once and debits once', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000));
  const rs = await Promise.all(Array.from({ length: 4 }, () => c.w.purchase(a.id, airtime(), 'dup-buy-key-1')));
  assert.equal(new Set(rs.map(r => r.id)).size, 1); assert.equal(c.provider.calls.length, 1); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(500));
});
test('provider declines: hold released, user whole, status FAILED', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000)); c.provider.script = ['failed'];
  const p = await c.w.purchase(a.id, airtime(), key()); assert.equal(p.status, 'FAILED'); assert.deepEqual(await c.w.wallet(a.id), { availableKobo: naira(1000), pendingKobo: 0, rewardsKobo: 0 });
});
test('provider TIMEOUT stays PENDING (funds held); reconcile settles it as success without re-buying', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000)); c.provider.script = ['timeout']; c.provider.timeoutFinal = 'success';
  const p = await c.w.purchase(a.id, airtime(), key()); assert.equal(p.status, 'PENDING'); assert.deepEqual(await c.w.wallet(a.id), { availableKobo: naira(500), pendingKobo: naira(500), rewardsKobo: 0 });
  assert.equal((await c.w.reconcile()).resolved, 1); assert.equal((await c.read(r => r.payments.get(p.id))).status, 'SUCCESS');
  assert.deepEqual(await c.w.wallet(a.id), { availableKobo: naira(500), pendingKobo: 0, rewardsKobo: 0 }); assert.equal(c.provider.calls.length, 1);
  await c.w.reconcile(); assert.equal((await trial(c)).trial.balanced, true);
});
test('timeout then provider reports failure: reconcile releases the hold', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000)); c.provider.script = ['timeout']; c.provider.timeoutFinal = 'failed';
  const p = await c.w.purchase(a.id, airtime(), key()); assert.equal(p.status, 'PENDING'); await c.w.reconcile();
  assert.equal((await c.read(r => r.payments.get(p.id))).status, 'FAILED'); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000));
});
test('network error is unconfirmed, not failed; unresolved items are flagged for review, never auto-failed; manual resolve needs the flag + evidence', async () => {
  const c = await setup({ reconcileMaxAttempts: 2 }), a = await mkUser(c, 'alice'), fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE'); await fund(c, a.id, naira(1000)); c.provider.script = ['throw'];
  const p = await c.w.purchase(a.id, airtime(), key()); assert.equal(p.status, 'PENDING');
  await rejects(c.a.resolvePayment(fin, p.id, { outcome: 'failed', reason: 'provider says failed' }), 'NOT_READY');
  await c.w.reconcile(); await c.w.reconcile(); const x = await c.read(r => r.payments.get(p.id)); assert.equal(x.status, 'PENDING'); assert.equal(x.needsReview, true); assert.equal((await c.w.wallet(a.id)).pendingKobo, naira(500));
  await rejects(c.a.resolvePayment(fin, p.id, { outcome: 'success', reason: 'confirmed on dashboard' }), 'INVALID_REQUEST');          // success needs providerRef
  await c.a.resolvePayment(fin, p.id, { outcome: 'failed', reason: 'provider dashboard shows failed, ref MOCK-1' });
  assert.equal((await c.read(r => r.payments.get(p.id))).status, 'FAILED'); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000));
  await rejects(c.a.resolvePayment(fin, p.id, { outcome: 'failed', reason: 'second attempt here' }), 'INVALID_STATE');
});
test('provider commission is booked as revenue and reversed on refund; refunds are once-only and role-gated', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000)); c.provider.commissionKobo = naira(15);
  const p = await c.w.purchase(a.id, airtime(), key()); assert.equal((await c.read(r => r.ledger.account(acct.revenue)))!.balance, naira(15)); assert.equal((await c.read(r => r.ledger.account(acct.providers)))!.balance, naira(485));
  const fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE'), sup = await mkAdmin(c, 'sup@waya.test', 'SUPPORT');
  await rejects(c.a.refund(sup, p.id, { reason: 'x', providerReversalRef: 'r1' }), 'FORBIDDEN'); assert.ok((await c.read(r => r.audit.find({ actor: sup, outcome: 'DENIED' }))).length > 0);
  await rejects(c.a.refund(fin, p.id, { reason: '', providerReversalRef: '' }), 'REASON_REQUIRED'); await c.a.refund(fin, p.id, { reason: 'provider reversed', providerReversalRef: 'PRV-1' });
  assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000)); assert.equal((await c.read(r => r.ledger.account(acct.revenue)))!.balance, 0);
  assert.equal((await c.read(r => r.payments.get(p.id))).status, 'REFUNDED'); await rejects(c.a.refund(fin, p.id, { reason: 'again', providerReversalRef: 'PRV-1' }), 'INVALID_STATE');
  assert.equal((await trial(c)).trial.balanced, true); assert.deepEqual((await trial(c)).mismatches, []);
});
test('simultaneous refund attempts refund exactly once', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000)); const p = await c.w.purchase(a.id, airtime(), key()), fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE');
  const rs = await Promise.allSettled(Array.from({ length: 4 }, () => c.a.refund(fin, p.id, { reason: 'dup', providerReversalRef: 'PRV-9' })));
  assert.equal(rs.filter(r => r.status === 'fulfilled').length, 1); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000));
});
test('user refund request flow: one per payment, admin can approve (executes refund) or reject', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(2000)); const p1 = await c.w.purchase(a.id, airtime(), key()), p2 = await c.w.purchase(a.id, airtime(), key()), fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE');
  await rejects(c.w.requestRefund(a.id, p1.id, 'x'), 'REASON_REQUIRED'); const rq = await c.w.requestRefund(a.id, p1.id, 'Number was credited with wrong network');
  await rejects(c.w.requestRefund(a.id, p1.id, 'duplicate request here'), 'REFUND_ALREADY_REQUESTED'); await c.w.requestRefund(a.id, p2.id, 'Did not receive airtime at all');
  assert.equal((await c.a.listRefundRequests(fin, new URLSearchParams('status=PENDING'))).total, 2);
  await c.a.refund(fin, p1.id, { reason: 'confirmed with provider', providerReversalRef: 'PRV-2', requestId: rq.id }); assert.equal((await c.read(r => r.refundRequests.get(rq.id))).status, 'APPROVED');
  const rq2 = (await c.a.listRefundRequests(fin, new URLSearchParams('status=PENDING'))).rows[0]; await c.a.rejectRefundRequest(fin, rq2.id, 'delivered per provider'); assert.equal((await c.read(r => r.refundRequests.get(rq2.id))).status, 'REJECTED');
});
test('refund of a pending payment is blocked (pending ones are reconciled, not refunded)', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'); await fund(c, a.id, naira(1000)); c.provider.script = ['timeout']; const p = await c.w.purchase(a.id, airtime(), key()), fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE');
  await rejects(c.a.refund(fin, p.id, { reason: 'x', providerReversalRef: 'y' }), 'INVALID_STATE');
});
test('adjustments: maker-checker with password step-up; no self-approval; only SUPER approves; ledger inspection replays to balances', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE'), root = await mkAdmin(c);
  const adj = await c.a.proposeAdjustment(fin, { userId: a.id, direction: 'credit', amountKobo: naira(250), reason: 'goodwill' }); assert.equal((await c.w.wallet(a.id)).availableKobo, 0);
  await rejects(c.a.approveAdjustment(fin, adj.id, ADMIN_PW), 'FORBIDDEN'); await rejects(c.a.approveAdjustment(root, adj.id, 'wrong-password'), 'STEPUP_REQUIRED');
  const mine = await c.a.proposeAdjustment(root, { userId: a.id, direction: 'credit', amountKobo: 100, reason: 'x' }); await rejects(c.a.approveAdjustment(root, mine.id, ADMIN_PW), 'FORBIDDEN');
  await c.a.approveAdjustment(root, adj.id, ADMIN_PW); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(250)); await rejects(c.a.approveAdjustment(root, adj.id, ADMIN_PW), 'INVALID_STATE');
  const l = await c.a.ledgerFor(fin, a.id); assert.ok(l.accounts.every(x => x.balance === x.replayed)); assert.equal(l.trial.balanced, true);
  await rejects(c.a.ledgerFor(await mkAdmin(c, 's@waya.test', 'SUPPORT'), a.id), 'FORBIDDEN');
});
test('ledger reversal: reverses a transfer once, audited, refuses when funds were spent, refuses refund-type entries', async () => {
  const c = await setup(), a = await mkUser(c, 'alice'), b = await mkUser(c, 'bola'), root = await mkAdmin(c), fin = await mkAdmin(c, 'f@waya.test', 'FINANCE'); await fund(c, a.id, naira(1000));
  const t = await c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(400) }, key());
  await rejects(c.a.reverseLedgerTx(fin, `transfer:${t.id}`, { reason: 'sent by mistake', password: ADMIN_PW }), 'FORBIDDEN'); await rejects(c.a.reverseLedgerTx(root, `transfer:${t.id}`, { reason: 'sent by mistake', password: 'nope' }), 'STEPUP_REQUIRED');
  await c.a.reverseLedgerTx(root, `transfer:${t.id}`, { reason: 'sent by mistake', password: ADMIN_PW }); assert.equal((await c.w.wallet(a.id)).availableKobo, naira(1000)); assert.equal((await c.w.wallet(b.id)).availableKobo, 0);
  await rejects(c.a.reverseLedgerTx(root, `transfer:${t.id}`, { reason: 'again again', password: ADMIN_PW }), 'ALREADY_REVERSED'); assert.equal((await c.read(r => r.transfers.get(t.id))).status, 'REVERSED');
  const t2 = await c.w.transfer(a.id, { toUsername: 'bola', amountKobo: naira(300) }, key()); await c.w.transfer(b.id, { toUsername: 'alice', amountKobo: naira(300) }, key());
  await rejects(c.a.reverseLedgerTx(root, `transfer:${t2.id}`, { reason: 'recipient spent it', password: ADMIN_PW }), 'INSUFFICIENT_FUNDS');
  const p = await c.w.purchase(a.id, airtime(), key()); await rejects(c.a.reverseLedgerTx(root, `settle:${p.id}`, { reason: 'trying settle', password: ADMIN_PW }), 'NOT_REVERSIBLE');
  assert.equal((await trial(c)).trial.balanced, true);
});

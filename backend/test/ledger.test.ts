import { test } from 'node:test'; import assert from 'node:assert/strict';
import { acct, naira } from '../src/core.ts';
import { mkUser, rejects, setup } from './helpers.ts';

test('ledger: rejects unbalanced, float, duplicate-ref and overdraft; failed posts change nothing; stays balanced', async () => {
  const c = await setup();
  await c.db.tx(async r => { await r.ledger.ensureAccount('a', 'asset'); await r.ledger.ensureAccount('w', 'liability', true); });
  const post = (ref: string, entries: any[]) => c.db.tx(r => r.ledger.post({ ref, kind: 't', entries }, 0));
  await rejects(post('x1', [{ account: 'a', side: 'D', amount: 100 }, { account: 'w', side: 'C', amount: 99 }]), 'LEDGER_UNBALANCED');
  await rejects(post('x2', [{ account: 'a', side: 'D', amount: 10.5 }, { account: 'w', side: 'C', amount: 10.5 }]), 'INVALID_AMOUNT');
  await rejects(post('x3', [{ account: 'a', side: 'D', amount: 5 }]), 'LEDGER_UNBALANCED');
  await rejects(post('x4', [{ account: 'a', side: 'D', amount: 5 }, { account: 'nope', side: 'C', amount: 5 }]), 'UNKNOWN_ACCOUNT');
  await post('ok1', [{ account: 'a', side: 'D', amount: 500 }, { account: 'w', side: 'C', amount: 500 }]);
  await rejects(post('ok1', [{ account: 'a', side: 'D', amount: 1 }, { account: 'w', side: 'C', amount: 1 }]), 'DUPLICATE_LEDGER_REF');
  await rejects(post('od', [{ account: 'w', side: 'D', amount: 501 }, { account: 'a', side: 'C', amount: 501 }]), 'INSUFFICIENT_FUNDS');
  assert.equal((await c.read(r => r.ledger.account('w')))!.balance, 500);
  const i = await c.read(r => r.ledger.integrity()); assert.equal(i.trial.balanced, true); assert.deepEqual(i.mismatches, []);
  assert.equal(await c.read(r => r.ledger.replayBalance('w')), 500);
  assert.equal((await c.read(r => r.ledger.txByRef('ok1')))!.entries.length, 2);
});
test('tx rolls back everything (ledger + records) on error, but commits when AppError.commit is set', async () => {
  const c = await setup();
  await c.db.tx(async r => { await r.ledger.ensureAccount('a', 'asset'); await r.ledger.ensureAccount('w', 'liability'); });
  await assert.rejects(c.db.tx(async r => { await r.ledger.post({ ref: 'r1', kind: 't', entries: [{ account: 'a', side: 'D', amount: 5 }, { account: 'w', side: 'C', amount: 5 }] }, 0); await r.settings.put({ id: 'tmp', x: 1 }); throw new Error('boom'); }));
  assert.equal((await c.read(r => r.ledger.account('w')))!.balance, 0); assert.equal(await c.read(r => r.settings.get('tmp')), undefined); assert.equal(await c.read(r => r.ledger.txByRef('r1')), undefined);
  const { AppError } = await import('../src/core.ts');
  await assert.rejects(c.db.tx(async r => { await r.settings.put({ id: 'kept', x: 1 }); const e = new AppError('X', 'x'); e.commit = true; throw e; }));
  assert.ok(await c.read(r => r.settings.get('kept')));
});
test('collections: unique constraints, detached objects, operators, aggregation', async () => {
  const c = await setup(); const u = (i: number, o: any = {}) => ({ id: `u${i}`, username: `n${i}`, email: `e${i}@x`, phone: `p${i}`, referralCode: `R${i}`, status: 'active', nameLower: `name ${i}`, createdAt: i, ...o });
  await c.db.tx(async r => { for (let i = 1; i <= 5; i++) await r.users.insert(u(i, i === 4 ? { status: 'suspended' } : {})); });
  await rejects(c.db.tx(r => r.users.insert(u(9, { username: 'n1' }))), 'UNIQUE_VIOLATION');
  await c.db.tx(async r => { const x = (await r.users.get('u1'))!; x.status = 'zzz'; assert.equal((await r.users.get('u1'))!.status, 'active'); await r.users.put(x); assert.equal((await r.users.get('u1'))!.status, 'zzz'); });
  await c.db.tx(async r => {
    assert.equal(await r.users.count({ status: { in: ['active', 'suspended'] } }), 4); assert.equal(await r.users.count({ createdAt: { gte: 3, lt: 5 } }), 2);
    assert.deepEqual((await r.users.find({ $or: [{ username: 'n2' }, { email: 'e3@x' }] }, { order: 'createdAt' })).map(x => x.id), ['u2', 'u3']);
    assert.equal((await r.users.find({ username: { like: 'n%' } })).length, 5); assert.equal((await r.users.find({ status: { ne: 'active' } })).length, 2);
    assert.deepEqual((await r.users.find({}, { order: 'createdAt', desc: true, limit: 2, offset: 1 })).map(x => x.id), ['u4', 'u3']);
    const g = await r.users.agg({ groupBy: ['status'], sum: 'createdAt' }); assert.equal(g.find(x => x.status === 'active')!.sum, 2 + 3 + 5);
    assert.equal(await r.users.delete('u5'), true); assert.equal(await r.users.delete('u5'), false);
  });
});
test('wallet accounts are created per user and wallets start at zero', async () => {
  const c = await setup(), a = await mkUser(c, 'alice');
  assert.deepEqual(await c.w.wallet(a.id), { availableKobo: 0, pendingKobo: 0, rewardsKobo: 0 }); assert.ok(await c.read(r => r.ledger.account(acct.avail(a.id)))); void naira;
});

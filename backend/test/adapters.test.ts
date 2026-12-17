import { test } from 'node:test'; import assert from 'node:assert/strict';
import { naira } from '../src/core.ts';
import { GatewayRouter, PaystackGateway } from '../src/gateway.ts';
import { hmacSha512 } from '../src/crypto.ts';
import { DynamicProviders, MockProvider, StaticProviders } from '../src/providers.ts';
import { VtpassProvider, mapVtpass, vtpassRequestId } from '../src/adapters/vtpass.ts';
import { Messenger, ResendEmail, TermiiSms } from '../src/adapters/messaging.ts';
import { Waya, DEFAULT_CONFIG } from '../src/waya.ts';
import { AdminService } from '../src/admin.ts';
import { ADMIN_PW, key, mkAdmin, mkUser, rejects, setup } from './helpers.ts';
import { fakeFetch } from './fakes.ts';

const PK = 'sk_test_abc123456789';
async function paystackSetup(handler: Parameters<typeof fakeFetch>[0], over: Record<string, unknown> = {}) {
  const c = await setup(), root = await mkAdmin(c), fx = fakeFetch(handler), real = new PaystackGateway(c.ints, fx.f, 'https://paystack.test');
  await c.a.updateIntegration(root, 'paystack', { enabled: true, mode: 'test', secrets: { secretKey: PK }, config: { callbackUrl: 'https://usewaya.com/' }, confirmPassword: ADMIN_PW });
  const w = await Waya.create({ cfg: { ...DEFAULT_CONFIG, env: 'test', jwtSecret: 'j'.repeat(32), liveFunds: true, exposeDevTokens: true, providerTimeoutMs: 30, reconcileMinAgeMs: 0, ...over } as any, db: c.db, gateway: new GatewayRouter(c.ints, real, null), providers: new StaticProviders(new MockProvider()), ints: c.ints, seedCatalog: true });
  return { ...c, w, root, fx, real };
}
test('Paystack: initialize sends kobo + reference + bearer key; verify maps statuses; credit only after verified success', async () => {
  const state = new Map<string, any>();
  const s = await paystackSetup(call => {
    if (call.path === '/transaction/initialize') { state.set(call.body.reference, { status: 'abandoned', amount: call.body.amount }); return { json: { status: true, data: { authorization_url: `https://checkout.paystack.test/${call.body.reference}`, access_code: 'AC1', reference: call.body.reference } } }; }
    const ref = decodeURIComponent(call.path.split('/').pop()!), t = state.get(ref); return t ? { json: { status: true, data: { id: 42, status: t.status, amount: t.amount, currency: 'NGN', reference: ref } } } : { status: 404, json: { status: false, message: 'Transaction reference not found' } };
  });
  const a = await mkUser(s as any, 'alice'), d = await s.w.initiateFunding(a.id, naira(2500), key());
  const init = s.fx.calls[0]; assert.equal(init.headers.authorization, `Bearer ${PK}`); assert.equal(init.body.amount, 250000); assert.equal(init.body.currency, 'NGN'); assert.equal(init.body.email, 'alice@example.com'); assert.equal(init.body.callback_url, 'https://usewaya.com/'); assert.match(init.body.reference, /^WYD-/);
  assert.equal(d.authorizationUrl, `https://checkout.paystack.test/${d.reference}`);
  await s.w.verifyFunding(d.reference); assert.equal((await s.w.wallet(a.id)).availableKobo, 0);                           // abandoned/pending: nothing credited
  state.get(d.reference).status = 'success'; await s.w.verifyFunding(d.reference); await s.w.verifyFunding(d.reference); assert.equal((await s.w.wallet(a.id)).availableKobo, naira(2500));
  const body = JSON.stringify({ event: 'charge.success', data: { id: 42, reference: d.reference } });
  await rejects(s.w.handleWebhook(body, hmacSha512('sk_test_wrong', body)), 'BAD_SIGNATURE'); assert.deepEqual(await s.w.handleWebhook(body, hmacSha512(PK, body)), { status: 'SUCCESS' }); assert.equal((await s.w.wallet(a.id)).availableKobo, naira(2500));
});
test('Paystack: wrong amount / currency is flagged, never credited; gateway 5xx and rejects map to safe errors', async () => {
  let mode = 'ok'; const state = new Map<string, any>();
  const s = await paystackSetup(call => {
    if (mode === '5xx') return { status: 503, json: {} }; if (mode === '401') return { status: 401, json: { status: false, message: 'Invalid key' } };
    if (call.path === '/transaction/initialize') { state.set(call.body.reference, { status: 'success', amount: call.body.amount - 100, currency: 'NGN' }); return { json: { status: true, data: { authorization_url: 'https://c.test/x', access_code: 'a' } } }; }
    return { json: { status: true, data: { status: 'success', ...state.get(decodeURIComponent(call.path.split('/').pop()!)) } } };
  });
  const a = await mkUser(s as any, 'alice'), d = await s.w.initiateFunding(a.id, naira(1000), key()); assert.equal((await s.w.verifyFunding(d.reference)).status, 'AMOUNT_MISMATCH'); assert.equal((await s.w.wallet(a.id)).availableKobo, 0);
  mode = '5xx'; await rejects(s.w.initiateFunding(a.id, naira(1000), key()), 'GATEWAY_UNAVAILABLE'); assert.equal((await s.read(r => r.deposits.find({ status: 'FAILED' }))).length, 1);
  mode = '401'; await rejects(s.w.initiateFunding(a.id, naira(1000), key()), 'GATEWAY_REJECTED');
});
test('Paystack: keys rotated in the admin panel take effect immediately; test-key/live-mode mismatch and environment rules are enforced', async () => {
  const s = await paystackSetup(call => ({ json: { status: true, data: { authorization_url: 'https://c.test/x', access_code: 'a', status: 'success', amount: 100000, currency: 'NGN' } } }));
  const a = await mkUser(s as any, 'alice'); await s.w.initiateFunding(a.id, naira(1000), key()); assert.equal(s.fx.calls.at(-1)!.headers.authorization, `Bearer ${PK}`);
  await s.a.updateIntegration(s.root, 'paystack', { secrets: { secretKey: 'sk_test_ROTATED_000000' }, confirmPassword: ADMIN_PW }); await s.w.initiateFunding(a.id, naira(1000), key()); assert.equal(s.fx.calls.at(-1)!.headers.authorization, 'Bearer sk_test_ROTATED_000000');
  await s.a.updateIntegration(s.root, 'paystack', { mode: 'live', secrets: { secretKey: 'sk_live_REAL_KEY_000000' }, confirmPassword: ADMIN_PW });
  const before = s.fx.calls.length; await rejects(s.w.initiateFunding(a.id, naira(1000), key()), 'LIVE_IN_NON_PRODUCTION'); assert.equal(s.fx.calls.length, before);        // live key never leaves a dev/test environment
  const prod = await Waya.create({ cfg: { ...s.w.cfg, env: 'production' }, db: s.db, gateway: s.w.gateway, providers: s.w.providers, ints: s.ints });
  assert.equal((await prod.initiateFunding(a.id, naira(1000), key())).status, 'PENDING');                                                                                          // live key + production + liveFunds → allowed
  await s.a.updateIntegration(s.root, 'paystack', { mode: 'test', secrets: { secretKey: PK }, confirmPassword: ADMIN_PW }); await rejects(prod.initiateFunding(a.id, naira(1000), key()), 'SANDBOX_IN_PRODUCTION');   // test key in production with live money on → refused
});
test('Paystack: not configured and no mock available → clear 503', async () => {
  const c = await setup(), w = await Waya.create({ cfg: c.w.cfg, db: c.db, gateway: new GatewayRouter(c.ints, new PaystackGateway(c.ints), null), providers: c.w.providers, ints: c.ints }), a = await mkUser(c, 'alice');
  await rejects(w.initiateFunding(a.id, naira(1000), key()), 'PAYMENTS_NOT_CONFIGURED');
});

// ---------- VTpass ----------
const VCFG = { mode: 'sandbox', secrets: { apiKey: 'api-key-12345', publicKey: 'PK_public1234', secretKey: 'SK_secret1234' }, confirmPassword: ADMIN_PW };
const ok = (tx: any = {}, extra: any = {}) => ({ json: { code: '000', response_description: 'TRANSACTION SUCCESSFUL', content: { transactions: { status: 'delivered', transactionId: 'T1', commission: 4.5, ...tx } }, ...extra } });
async function vtSetup(handler: Parameters<typeof fakeFetch>[0]) {
  const c = await setup(), root = await mkAdmin(c), fx = fakeFetch(handler), vt = new VtpassProvider(c.ints, fx.f, 'https://vt.test/api');
  await c.a.updateIntegration(root, 'vtpass', { ...VCFG, enabled: true });
  await c.db.tx(async r => { for (const p of await r.products.find()) await r.products.delete(p.id); });          // start from an empty catalogue (no seed data)
  const w = await Waya.create({ cfg: c.w.cfg, db: c.db, gateway: c.w.gateway, providers: new DynamicProviders(c.ints, id => (id === 'vtpass' ? vt : null), ['vtpass'], null), ints: c.ints, seedCatalog: false, now: c.w.now });
  const a = new AdminService(w, { ints: c.ints, vault: c.vault, require2fa: false }); return { ...c, w, a, root, fx, vt };
}
test('VTpass: request ids use Lagos time + the payment reference; auth headers differ for GET and POST; amounts go in naira', async () => {
  assert.equal(vtpassRequestId('WYP-abc_123', Date.UTC(2026, 11, 14, 22, 5, 59)), '202612142305WYPabc123');            // 22:05 UTC = 23:05 Lagos
  const s = await vtSetup(call => (call.path.endsWith('/pay') ? ok() : { json: { contents: { balance: 1234.5 } } }));
  await s.vt.purchase({ reference: 'WYP-r1', createdAt: Date.UTC(2026, 11, 14), category: 'airtime', providerCode: 'MTN', productCode: 'x', meta: {}, amountKobo: naira(500), identifier: '08031234567', contactPhone: '08031234567' });
  const p = s.fx.calls[0]; assert.equal(p.url, 'https://vt.test/api/pay'); assert.equal(p.headers['api-key'], 'api-key-12345'); assert.equal(p.headers['secret-key'], 'SK_secret1234'); assert.equal(p.headers['public-key'], undefined);
  assert.deepEqual(p.body, { request_id: '202612140100WYPr1', serviceID: 'mtn', amount: 500, phone: '08031234567' });
  const ping = await s.vt.ping(); assert.deepEqual(ping, { ok: true, message: 'VTpass reachable', balanceKobo: 123450 }); const g = s.fx.calls[1]; assert.equal(g.headers['public-key'], 'PK_public1234'); assert.equal(g.headers['secret-key'], undefined);
});
test('VTpass: category-specific request bodies (data, electricity, cable, exam)', async () => {
  const s = await vtSetup(() => ok()), base = { reference: 'WYP-r2', createdAt: 0, productCode: 'x', amountKobo: naira(1000), contactPhone: '08031234567' };
  await s.vt.purchase({ ...base, category: 'data', providerCode: 'MTN', meta: { serviceId: 'mtn-data', variationCode: 'mtn-1gb' }, identifier: '08031234567' });
  await s.vt.purchase({ ...base, category: 'electricity', providerCode: 'IKEDC', meta: {}, identifier: '45002211873', meterType: 'postpaid' });
  await s.vt.purchase({ ...base, category: 'cable', providerCode: 'DStv', meta: { variationCode: 'dstv-padi' }, identifier: '7023118552' });
  await s.vt.purchase({ ...base, category: 'exam', providerCode: 'WAEC', meta: { variationCode: 'waecdirect' }, identifier: '08031234567' });
  const [d, e, cb, x] = s.fx.calls.map(c => c.body); assert.deepEqual([d.serviceID, d.billersCode, d.variation_code], ['mtn-data', '08031234567', 'mtn-1gb']); assert.deepEqual([e.serviceID, e.billersCode, e.variation_code, e.amount], ['ikeja-electric', '45002211873', 'postpaid', 1000]);
  assert.deepEqual([cb.serviceID, cb.variation_code, cb.subscription_type], ['dstv', 'dstv-padi', 'change']); assert.deepEqual([x.serviceID, x.variation_code, x.quantity], ['waec', 'waecdirect', 1]);
  await rejects(s.vt.purchase({ ...base, category: 'betting', providerCode: 'Bet9ja', meta: {}, identifier: 'BX-1234' }), 'UNSUPPORTED');
});
test('VTpass status mapping: only a delivered 000 is success; uncertain responses stay PENDING; known terminal failures fail', () => {
  const tx = (status: string, code = '000', extra: any = {}) => ({ code, response_description: 'x', content: { transactions: { status, transactionId: 'T', ...extra } }, ...extra });
  assert.equal(mapVtpass(tx('delivered')).status, 'success'); assert.equal(mapVtpass(tx('pending')).status, 'pending'); assert.equal(mapVtpass(tx('initiated')).status, 'pending'); assert.equal(mapVtpass(tx('failed', '016')).status, 'failed');
  assert.equal(mapVtpass({ code: '099', response_description: 'TRANSACTION IS PROCESSING', content: {} }).status, 'pending'); assert.equal(mapVtpass({ code: '014', content: {} }).status, 'pending');                       // request id exists → unknown
  assert.equal(mapVtpass({ code: '018', content: {} }).status, 'failed'); assert.equal(mapVtpass({ code: '777-unknown', content: {} }).status, 'pending'); assert.equal(mapVtpass({}).status, 'pending'); assert.equal(mapVtpass({ code: '000', content: { transactions: { status: 'delivered' } } , purchased_code: 'Token : 1234-5678' }).token, '1234-5678');
  assert.equal(mapVtpass({ code: '000', content: { transactions: { status: 'delivered', commission: 4.5 } } }).commissionKobo, 450);
  assert.equal(mapVtpass({ code: '000', content: { transactions: { status: 'delivered' } }, cards: [{ Serial: 'S1', Pin: 'P1' }] }).token, 'Serial: S1 PIN: P1');
});
test('VTpass: HTTP errors and non-JSON throw (→ caller keeps payment PENDING); duplicate request id re-queries instead of re-buying', async () => {
  let n = 0; const s = await vtSetup(call => { n++; if (call.path.endsWith('/pay')) return n === 1 ? { status: 502, text: 'bad gateway' } : n === 2 ? { text: '<html>oops</html>' } : { json: { code: '014', content: {} } }; return ok(); });
  const req = { reference: 'WYP-r3', createdAt: 0, category: 'airtime' as const, providerCode: 'MTN', productCode: 'x', meta: {}, amountKobo: naira(100), identifier: '08031234567', contactPhone: '08031234567' };
  await assert.rejects(s.vt.purchase(req), /HTTP 502/); await assert.rejects(s.vt.purchase(req), /non-JSON/); const r = await s.vt.purchase(req); assert.equal(r.status, 'success'); assert.deepEqual(s.fx.calls.map(c => c.path.split('/').pop()), ['pay', 'pay', 'pay', 'requery']);
  assert.equal(s.fx.calls[3].body.request_id, vtpassRequestId('WYP-r3', 0));
});
test('VTpass: customer validation (meter / smartcard) and catalogue import', async () => {
  const s = await vtSetup(call => {
    if (call.path.endsWith('/merchant-verify')) return call.body.billersCode === '0000000000' ? { json: { code: '000', content: { error: 'Invalid meter' } } } : { json: { code: '000', content: { Customer_Name: ' JOHN DOE ', Min_Purchase_Amount: 500 } } };
    return { json: { content: { variations: [{ variation_code: 'mtn-1gb', name: 'MTN 1GB', variation_amount: '300.00' }, { variation_code: 'bad', name: 'No price', variation_amount: '0' }] } } };
  });
  assert.deepEqual(await s.vt.validateCustomer({ category: 'electricity', providerCode: 'IKEDC', identifier: '45002211873', meterType: 'prepaid' }), { valid: true, customerName: 'JOHN DOE', minKobo: 50000 }); assert.equal(s.fx.calls[0].body.type, 'prepaid');
  assert.equal((await s.vt.validateCustomer({ category: 'cable', providerCode: 'DStv', identifier: '0000000000' })).valid, false); assert.equal((await s.vt.validateCustomer({ category: 'airtime', providerCode: 'MTN', identifier: '0803' })).valid, true);
  const seeds = await s.vt.listProducts!('data'); const mtn = seeds.find(x => x.code === 'vtpass:data:mtn-1gb')!; assert.equal(mtn.amountKobo, 30000); assert.equal(mtn.providerCode, 'MTN'); assert.equal(seeds.some(x => x.code.endsWith(':bad')), false);
  assert.equal(s.fx.calls.filter(c => c.path.endsWith('service-variations')).length, 4);
});
test('VTpass end-to-end through Waya: synced products stay inactive until approved; purchase succeeds with commission; timeout → PENDING → reconcile via requery without buying twice', async () => {
  let mode: 'ok' | 'hang' = 'ok'; const delivered = new Set<string>();
  const s = await vtSetup(call => {
    if (call.path.endsWith('/service-variations')) return { json: { content: { variations: [] } } };
    if (call.path.endsWith('/balance')) return { json: { contents: { balance: 1000 } } };
    if (call.path.endsWith('/pay')) { delivered.add(call.body.request_id); return mode === 'hang' ? { hang: true } : ok(); } if (call.path.endsWith('/requery')) return delivered.has(call.body.request_id) ? ok() : { json: { code: '000', content: { transactions: { status: 'pending' } } } };
    return ok();
  });
  const a = await mkUser(s as any, 'alice'); await (async () => { const d = await s.w.initiateFunding(a.id, naira(5000), key()); (s.gateway as any).settle(d.reference, 'success'); await s.w.verifyFunding(d.reference); })();
  assert.deepEqual(await s.a.syncCatalog(s.root, 'vtpass', 'airtime'), { created: 4, updated: 0, note: 'New products are inactive until approved.' }); assert.equal((await s.w.catalog('airtime')).length, 0);
  await rejects(s.w.purchase(a.id, { productCode: 'vtpass:airtime:mtn', amountKobo: naira(500), beneficiary: { identifier: '08031234567' } }, key()), 'NOT_FOUND');
  await s.a.updateProduct(s.root, 'vtpass:airtime:mtn', { approved: true, active: true }); assert.equal((await s.w.catalog('airtime')).length, 1); assert.equal((await s.w.catalog('betting')).length, 0);          // betting has no provider → hidden
  const p = await s.w.purchase(a.id, { productCode: 'vtpass:airtime:mtn', amountKobo: naira(500), beneficiary: { identifier: '08031234567' } }, key()); assert.equal(p.status, 'SUCCESS'); assert.equal(p.commissionKobo, 450); assert.equal(p.providerId, 'vtpass');
  mode = 'hang'; const p2 = await s.w.purchase(a.id, { productCode: 'vtpass:airtime:mtn', amountKobo: naira(500), beneficiary: { identifier: '08031234567' } }, key()); assert.equal(p2.status, 'PENDING'); assert.equal((await s.w.wallet(a.id)).pendingKobo, naira(500));
  const pays = () => s.fx.calls.filter(c => c.path.endsWith('/pay')).length, before = pays(); mode = 'ok'; assert.equal((await s.w.reconcile()).resolved, 1); assert.equal((await s.read(r => r.payments.get(p2.id))).status, 'SUCCESS'); assert.equal(pays(), before);
  const detail = await s.a.paymentDetail(s.root, p2.id); assert.ok(detail.providerLog.some((l: any) => l.op === 'requery')); assert.ok(!JSON.stringify(detail).includes('SK_secret1234'));          // provider log never contains credentials
  const ov = (await s.a.providersOverview(s.root)).find(x => x.id === 'vtpass')!; assert.equal(ov.stats30d.success, 2); assert.equal(ov.stats30d.successRate, 100);
  assert.equal((await s.a.pingIntegration(s.root, 'vtpass')).ok, true);
});
test('provider priority: the lowest-priority-number enabled provider that supports the category is chosen; disabled ones are skipped', async () => {
  const c = await setup(), A = Object.assign(new MockProvider(), { id: 'vtpass' }), B = Object.assign(new MockProvider(), { id: 'paybeta' }), dp = new DynamicProviders(c.ints, id => (id === 'vtpass' ? A : id === 'paybeta' ? B : null), ['vtpass', 'paybeta'], null);
  const put = (id: string, o: any) => c.db.tx(r => r.integrations.put({ id, kind: 'utility', provider: id, enabled: true, mode: 'sandbox', priority: 100, config: {}, secrets: {}, version: 1, updatedAt: 0, updatedBy: 't', ...o }));
  await rejects(dp.pick('airtime'), 'CATEGORY_UNAVAILABLE'); await put('vtpass', { priority: 20 }); await put('paybeta', { priority: 10 }); assert.equal((await dp.pick('airtime')).id, 'paybeta');
  await put('paybeta', { priority: 10, enabled: false }); assert.equal((await dp.pick('airtime')).id, 'vtpass'); await put('paybeta', { priority: 10, categories: ['data'] }); await put('vtpass', { priority: 20, categories: ['airtime'] });
  assert.equal((await dp.pick('data')).id, 'paybeta'); assert.equal((await dp.pick('airtime')).id, 'vtpass'); await rejects(dp.pick('betting'), 'CATEGORY_UNAVAILABLE');
});
// ---------- messaging ----------
test('Resend and Termii adapters build the documented requests from admin-managed credentials', async () => {
  const c = await setup(), root = await mkAdmin(c); const fx = fakeFetch(() => ({ json: { id: 'm1' } }));
  const m = new Messenger(c.ints, new ResendEmail(c.ints, fx.f), new TermiiSms(c.ints, fx.f), null); await rejects(m.send({ channel: 'email', to: 'a@b.com', text: 'x' }), 'MESSAGING_NOT_CONFIGURED');
  await c.a.updateIntegration(root, 'resend', { enabled: true, secrets: { apiKey: 're_abcdef123456' }, config: { from: 'Waya <noreply@usewaya.com>' }, confirmPassword: ADMIN_PW });
  await c.a.updateIntegration(root, 'termii', { enabled: true, secrets: { apiKey: 'TLabcdef123456' }, config: { senderId: 'Waya' }, confirmPassword: ADMIN_PW });
  await m.send({ channel: 'email', to: 'a@b.com', subject: 'Hi', text: 'Body' }); await m.send({ channel: 'sms', to: '08031234567', text: 'Code 123456' });
  const [e, s] = fx.calls; assert.equal(e.url, 'https://api.resend.com/emails'); assert.equal(e.headers.authorization, 'Bearer re_abcdef123456'); assert.deepEqual(e.body, { from: 'Waya <noreply@usewaya.com>', to: ['a@b.com'], subject: 'Hi', text: 'Body' });
  assert.equal(s.url, 'https://api.ng.termii.com/api/sms/send'); assert.deepEqual([s.body.to, s.body.from, s.body.api_key, s.body.channel], ['2348031234567', 'Waya', 'TLabcdef123456', 'generic']);
});

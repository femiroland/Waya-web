// Real-browser smoke test: customer app + admin console against the real API (SANDBOX mocks, in-memory store).
// Run: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node e2e/browser-smoke.mjs   (Playwright is not an npm dependency of the project)
import { createServer } from 'node:http'; import { readFileSync, existsSync } from 'node:fs'; import { extname, join } from 'node:path'; import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const { createApi } = await import('../src/server.ts'); const { DEFAULT_CONFIG, Waya } = await import('../src/waya.ts'); const { AdminService } = await import('../src/admin.ts');
const { MockPaystack, GatewayRouter } = await import('../src/gateway.ts'); const { MockProvider, StaticProviders } = await import('../src/providers.ts');
const { MemoryDb } = await import('../src/store/memory.ts'); const { Vault } = await import('../src/secrets.ts'); const { IntegrationService } = await import('../src/integrations.ts');
const db = new MemoryDb(), vault = new Vault({ id: 't', key: Buffer.alloc(32, 3) }), ints = new IntegrationService(db, vault, Date.now, 0), mock = new MockPaystack(), provider = new MockProvider();
const w = await Waya.create({ cfg: { ...DEFAULT_CONFIG, env: 'development', jwtSecret: 'j'.repeat(32), liveFunds: true, providerTimeoutMs: 50 }, db, gateway: new GatewayRouter(ints, mock, mock), providers: new StaticProviders(provider), ints, seedCatalog: true });
const admin = new AdminService(w, { ints, vault, require2fa: false }); await admin.createAdmin('root@waya.test', 'admin-pass-12345', 'SUPER_ADMIN');
await w.register({ fullName: 'Bola Test', username: 'bola', email: 'bola@x.com', phone: '08033334444', password: 'correct-horse-9' });
const api = createApi(w, admin, { userOrigins: ['http://localhost:3000'], adminOrigins: ['http://localhost:3001'], rateLimit: { perMin: 5000, authPerMin: 5000 } }); await new Promise(r => api.listen(8080, r));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const serve = (dir, port) => new Promise(res => { const s = createServer((q, r) => { let p = new URL(q.url, 'http://x').pathname; if (p === '/') p = '/index.html'; const f = join(dir, p); if (!existsSync(f)) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-type': mime[extname(f)] ?? 'text/plain' }); r.end(readFileSync(f)); }); s.listen(port, () => res(s)); });
const web = await serve(new URL('../../public/', import.meta.url).pathname, 3000), adm = await serve(new URL('../../admin/', import.meta.url).pathname, 3001);
const b = await chromium.launch(), ctx = await b.newContext({ viewport: { width: 1200, height: 900 } }), step = m => console.log('✓', m), errs = [];
const watch = p => { p.on('pageerror', e => errs.push(String(e))); p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errs.push(m.text()); }); };
try {
  const pg = await ctx.newPage(); watch(pg); await pg.route(/cdn\.jsdelivr|fonts\.g/, r => r.abort());
  await pg.route('https://sandbox.invalid/**', async r => { const ref = new URL(r.request().url()).pathname.split('/').pop(); mock.settle(ref, 'success'); await r.fulfill({ status: 302, headers: { location: `http://localhost:3000/?reference=${ref}` } }); });
  const txt = async sel => (await pg.locator(sel).first().innerText()).trim();
  await pg.goto('http://localhost:3000/#login'); await pg.click('#am button:has-text("Create account")');
  await pg.fill('#fn', 'Ada Obi'); await pg.fill('#un', 'adaobi'); await pg.fill('#ph', '08011112222'); await pg.fill('#em', 'ada@x.com'); await pg.fill('#pw', 'correct-horse-9');
  await pg.click('#af button:has-text("Create account")'); await pg.waitForSelector('#bamt'); await pg.waitForFunction(() => document.getElementById('bamt').textContent.includes('₦0'));
  step('customer: sign-up → real account, wallet starts at ₦0');
  await pg.click('.bacts >> text=Fund'); await pg.click('#fund >> text=₦10,000'); await pg.waitForFunction(() => document.getElementById('bamt').textContent.includes('10,000'), null, { timeout: 8000 });
  step('customer: funding → gateway redirect → server-side verify → ₦10,000 (lands in the app without a hash)');
  await pg.goto('http://localhost:3000/#send'); await pg.fill('#su', '@bola'); await pg.press('#su', 'Tab'); await pg.waitForSelector('#sr b'); assert.equal(await txt('#sr b'), 'Bola Test');
  await pg.fill('#sa', '2500'); await pg.click('#sb'); await pg.waitForSelector('text=Your new balance is ₦7,500'); step('customer: send ₦2,500 to @bola by username');
  await pg.goto('http://localhost:3000/#buy'); await pg.waitForSelector('#svc'); await pg.fill('#acct', '08031234567'); await pg.fill('#amt', '500'); await pg.click('#pay'); await pg.waitForSelector('text=Payment successful');
  step('customer: airtime for another number → success (uses the live catalogue)');
  provider.script = ['timeout']; await pg.fill('#amt', '700'); await pg.click('#pay'); await pg.waitForSelector('text=Processing — awaiting confirmation'); step('customer: provider timeout → "Processing", not failed');
  await pg.goto('http://localhost:3000/#history'); await pg.waitForSelector('#all .pill'); const t = await txt('#all'); assert.ok(t.includes('Pending') && t.includes('Delivered') && t.includes('Sent') && t.includes('Wallet funding')); step('customer: orders list from API');
  const ada = (await db.tx(r => r.users.one({ username: 'adaobi' }))).id, bal = await w.wallet(ada); assert.deepEqual([bal.availableKobo, bal.pendingKobo], [1000000 - 250000 - 50000 - 70000, 70000]); step('ledger balances match the UI');
  // token renewal: expire the access token server-side session and keep using the app
  await db.tx(async r => { for (const s of await r.sessions.find({ userId: ada })) { s.revoked = true; await r.sessions.put(s); } }); await pg.goto('http://localhost:3000/#app'); await pg.waitForSelector('#bamt');
  step('customer: revoked access session is renewed transparently with the refresh token');
  assert.equal(await pg.evaluate(() => Object.keys(localStorage).length), 0); step('nothing financial in localStorage');
  // ---- admin ----
  const ap = await ctx.newPage(); watch(ap); await ap.goto('http://localhost:3001/'); await ap.fill('#le', 'root@waya.test'); await ap.fill('#lp', 'wrong-password-123'); await ap.click('#lf button[type=submit]'); await ap.waitForFunction(() => document.getElementById('lerr').textContent.length > 0);
  await ap.fill('#lp', 'admin-pass-12345'); await ap.click('#lf button[type=submit]'); await ap.waitForSelector('#app:not([hidden])'); await ap.waitForSelector('text=Registered users'); step('admin: bad password rejected, good login shows the dashboard');
  for (const v of ['users', 'transactions', 'refunds', 'ledger', 'providers', 'products', 'referrals', 'compliance', 'integrations', 'settings', 'admins', 'audit', 'dashboard']) { await ap.click(`#nav a[data-v="${v}"]`); await ap.waitForFunction(x => document.getElementById('title').textContent.length > 0 && !document.querySelector('#view .err'), v); }
  step('admin: every section renders without errors');
  await ap.click('#nav a[data-v="users"]'); await ap.fill('#uq', 'adaobi'); await ap.click('[data-act=usearch]'); await ap.waitForSelector('tr[data-act=user]'); await ap.click('tr[data-act=user]'); await ap.waitForSelector('dialog[open] >> text=Recent activity'); await ap.click('#dno'); step('admin: user search + profile with wallet and activity');
  await ap.click('#nav a[data-v="transactions"]'); await ap.waitForSelector('tr[data-act=payment]'); await ap.click('tr[data-act=payment] >> nth=0'); await ap.waitForSelector('dialog[open] >> text=Provider responses'); await ap.click('#dno'); step('admin: payment detail shows provider responses and ledger entries');
  await ap.click('#nav a[data-v="integrations"]'); const form = ap.locator('form[data-int=paystack]'); await form.locator('select[name=mode]').selectOption('test'); await form.locator('input[name=s_secretKey]').fill('sk_test_UI_SAVED_KEY_4321'); await form.locator('input[name=enabled]').check(); await form.locator('button[type=submit]').click();
  await ap.fill('dialog input[name=confirmPassword]', 'admin-pass-12345'); await ap.click('dialog button[type=submit]'); await ap.waitForSelector('form[data-int=paystack] >> text=•••• 4321'); step('admin: Paystack key saved from the panel; only the last 4 characters are ever shown');
  assert.ok(!(await ap.content()).includes('UI_SAVED_KEY')); const stored = JSON.stringify(await db.tx(r => r.integrations.find())); assert.ok(!stored.includes('UI_SAVED_KEY')); step('admin: key is encrypted at rest and never in the page');
  assert.equal((await ints.resolve('paystack')).secrets.secretKey, 'sk_test_UI_SAVED_KEY_4321'); step('backend adapters read the new key immediately (no redeploy)');
  await ap.click('#nav a[data-v="audit"]'); await ap.waitForSelector('text=integration.update'); step('admin: change is in the audit log');
  assert.deepEqual(errs, [], 'console errors: ' + errs.join(' | ')); step('no JavaScript errors in either app');
} finally { await b.close(); api.close(); web.close(); adm.close(); }

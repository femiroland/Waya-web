// REST layer (node:http, no framework). The route table drives both routing and the generated OpenAPI document.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { AppError } from './core.ts';
import { sha256 } from './crypto.ts';
import type { AdminService } from './admin.ts';
import type { Waya } from './waya.ts';

type Ctx = { w: Waya; a: AdminService; body: any; params: Record<string, string>; query: URLSearchParams; uid: string; token: string; raw: string; headers: IncomingMessage['headers']; ip: string; ipHash: string };
interface Route { method: string; path: string; auth: 'user' | 'admin' | null; summary: string; h: (c: Ctx) => Promise<unknown> | unknown; status?: number; anyScope?: boolean }
const idem = (c: Ctx) => String(c.headers['idempotency-key'] ?? '');
const ok = async (p: Promise<unknown> | unknown) => { await p; return { ok: true }; };
// Customer-facing shapes: internal fields (provider ids, gateway logs, contact data) never leave the server.
const pubDep = (d: any) => ({ id: d.id, reference: d.reference, amountKobo: d.amountKobo, status: d.status, authorizationUrl: d.authorizationUrl, createdAt: d.createdAt });
const pubPay = (p: any) => ({ id: p.id, reference: p.reference, status: p.status, category: p.category, productCode: p.productCode, providerCode: p.providerCode, amountKobo: p.amountKobo, beneficiary: p.beneficiary, token: p.token, environment: p.environment, createdAt: p.createdAt });

export const ROUTES: Route[] = [
  // ----- customer: auth -----
  { method: 'POST', path: '/api/v1/auth/register', auth: null, summary: 'Create account (username, email, phone, password)', status: 201, h: c => c.w.register(c.body, { ipHash: c.ipHash }) },
  { method: 'POST', path: '/api/v1/auth/login', auth: null, summary: 'Login with username, email or phone', h: c => c.w.login(c.body.identifier, c.body.password) },
  { method: 'POST', path: '/api/v1/auth/refresh', auth: null, summary: 'Rotate refresh token → new access + refresh token', h: c => c.w.refresh(c.body.refreshToken) },
  { method: 'POST', path: '/api/v1/auth/logout', auth: 'user', summary: 'Revoke the current session', h: c => ok(c.w.logout(c.token, c.body?.refreshToken)) },
  { method: 'POST', path: '/api/v1/auth/verify-email', auth: null, summary: 'Verify email with token', h: c => ok(c.w.verifyEmail(c.body.token)) },
  { method: 'POST', path: '/api/v1/auth/resend-verification', auth: 'user', summary: 'Resend the email verification link', h: async c => { await c.w.resendVerification(c.uid); return { ok: true }; } },
  { method: 'POST', path: '/api/v1/auth/forgot-password', auth: null, summary: 'Request password reset (always 200)', h: async c => { const r = await c.w.requestPasswordReset(c.body.email); return c.w.cfg.exposeDevTokens ? { ok: true, token: r.token } : { ok: true }; } },
  { method: 'POST', path: '/api/v1/auth/reset-password', auth: null, summary: 'Reset password with token', h: c => ok(c.w.resetPassword(c.body.token, c.body.password)) },
  { method: 'POST', path: '/api/v1/auth/change-password', auth: 'user', summary: 'Change password (re-issues tokens, revokes other sessions)', h: c => c.w.changePassword(c.uid, c.body.currentPassword, c.body.newPassword) },
  { method: 'POST', path: '/api/v1/auth/phone/request-otp', auth: 'user', summary: 'Send an SMS verification code', h: async c => { const r = await c.w.requestPhoneOtp(c.uid); return c.w.cfg.exposeDevTokens ? r : { ok: true }; } },
  { method: 'POST', path: '/api/v1/auth/phone/verify-otp', auth: 'user', summary: 'Verify the SMS code', h: c => c.w.verifyPhoneOtp(c.uid, c.body.code) },
  // ----- customer: account, wallet, money -----
  { method: 'GET', path: '/api/v1/users/me', auth: 'user', summary: 'Current profile', h: c => c.w.me(c.uid) },
  { method: 'GET', path: '/api/v1/users/username/:username', auth: 'user', summary: 'Look up a user by username (name only)', h: c => c.w.lookupUsername(c.uid, c.params.username) },
  { method: 'GET', path: '/api/v1/kyc', auth: 'user', summary: 'Verification status', h: c => c.w.kycStatus(c.uid) },
  { method: 'POST', path: '/api/v1/kyc', auth: 'user', summary: 'Submit BVN/NIN (503 until a verification partner is configured)', h: c => c.w.submitKyc(c.uid, c.body) },
  { method: 'GET', path: '/api/v1/wallet', auth: 'user', summary: 'Available / pending / rewards balances (ledger-backed)', h: c => c.w.wallet(c.uid) },
  { method: 'POST', path: '/api/v1/wallet/fund', auth: 'user', summary: 'Initiate Paystack funding (Idempotency-Key required)', status: 201, h: async c => pubDep(await c.w.initiateFunding(c.uid, c.body.amountKobo, idem(c))) },
  { method: 'GET', path: '/api/v1/wallet/fund/verify', auth: 'user', summary: 'Server-side verify a funding reference after redirect', h: async c => { const d = await c.w.verifyFunding(String(c.query.get('reference'))); if (d.userId !== c.uid) throw new AppError('NOT_FOUND', 'unknown payment reference', 404); return { status: d.status }; } },
  { method: 'POST', path: '/api/v1/webhooks/paystack', auth: null, summary: 'Paystack webhook (HMAC-SHA512 verified)', h: c => c.w.handleWebhook(c.raw, String(c.headers['x-paystack-signature'] ?? '')) },
  { method: 'POST', path: '/api/v1/webhooks/provider/:id', auth: null, summary: 'Provider status callback — used only as a hint to requery', h: async c => { const rid = String(c.body?.data?.requestId ?? c.body?.requestId ?? c.body?.request_id ?? ''); if (rid) await c.w.providerHint(c.params.id, rid).catch(() => {}); return { response: 'success' }; } },
  { method: 'POST', path: '/api/v1/transfers', auth: 'user', summary: 'Send money to a Waya username (Idempotency-Key required)', status: 201, h: c => c.w.transfer(c.uid, c.body, idem(c)) },
  { method: 'GET', path: '/api/v1/services', auth: 'user', summary: 'Product catalogue', h: c => c.w.catalog((c.query.get('category') as any) ?? undefined) },
  { method: 'POST', path: '/api/v1/services/validate', auth: 'user', summary: 'Validate meter / smartcard / phone with provider', h: c => c.w.validateBeneficiary(c.body.productCode, c.body.identifier, c.body.meterType) },
  { method: 'POST', path: '/api/v1/bill-payments', auth: 'user', summary: 'Buy a service for yourself or someone else (Idempotency-Key required)', status: 201, h: async c => pubPay(await c.w.purchase(c.uid, c.body, idem(c))) },
  { method: 'GET', path: '/api/v1/bill-payments/:id/receipt', auth: 'user', summary: 'Receipt', h: c => c.w.receipt(c.uid, c.params.id) },
  { method: 'POST', path: '/api/v1/bill-payments/:id/refund-request', auth: 'user', summary: 'Ask for a refund of a completed payment', status: 201, h: c => c.w.requestRefund(c.uid, c.params.id, c.body.reason) },
  { method: 'GET', path: '/api/v1/beneficiaries', auth: 'user', summary: 'Saved beneficiaries', h: c => c.w.listBeneficiaries(c.uid) },
  { method: 'DELETE', path: '/api/v1/beneficiaries/:id', auth: 'user', summary: 'Remove beneficiary', h: c => ok(c.w.deleteBeneficiary(c.uid, c.params.id)) },
  { method: 'GET', path: '/api/v1/transactions', auth: 'user', summary: 'Unified transaction history', h: c => c.w.history(c.uid) },
  { method: 'GET', path: '/api/v1/notifications', auth: 'user', summary: 'Notifications', h: c => c.w.notifications(c.uid) },
  { method: 'GET', path: '/api/v1/referrals', auth: 'user', summary: 'Referral summary', h: c => c.w.referralSummary(c.uid) },
  { method: 'POST', path: '/api/v1/referrals/redeem', auth: 'user', summary: 'Redeem rewards', h: c => c.w.redeemRewards(c.uid) },
  // ----- admin -----
  { method: 'POST', path: '/api/v1/admin/auth/login', auth: null, summary: 'Admin login (email, password, TOTP)', h: c => c.a.adminLogin(c.body.email, c.body.password, c.body.totp) },
  { method: 'POST', path: '/api/v1/admin/auth/logout', auth: 'admin', anyScope: true, summary: 'Admin logout', h: c => ok(c.a.adminLogout(c.token)) },
  { method: 'GET', path: '/api/v1/admin/me', auth: 'admin', anyScope: true, summary: 'Current admin + permissions', h: c => c.a.adminMe(c.uid) },
  { method: 'POST', path: '/api/v1/admin/auth/totp/setup', auth: 'admin', anyScope: true, summary: 'Begin authenticator enrolment', h: c => c.a.totpSetup(c.uid) },
  { method: 'POST', path: '/api/v1/admin/auth/totp/confirm', auth: 'admin', anyScope: true, summary: 'Confirm authenticator enrolment (forces re-login)', h: c => c.a.totpConfirm(c.uid, c.body.code) },
  { method: 'GET', path: '/api/v1/admin/dashboard', auth: 'admin', summary: 'Platform overview', h: c => c.a.dashboard(c.uid) },
  { method: 'GET', path: '/api/v1/admin/users', auth: 'admin', summary: 'Search users', h: c => c.a.listUsers(c.uid, c.query) },
  { method: 'GET', path: '/api/v1/admin/users/:id', auth: 'admin', summary: 'User profile, wallet and activity', h: c => c.a.userDetail(c.uid, c.params.id) },
  { method: 'POST', path: '/api/v1/admin/users/:id/status', auth: 'admin', summary: 'Suspend / reactivate user', h: c => ok(c.a.setUserStatus(c.uid, c.params.id, c.body.status, c.body.reason)) },
  { method: 'POST', path: '/api/v1/admin/users/:id/tier', auth: 'admin', summary: 'Set account tier (limits)', h: c => ok(c.a.setUserTier(c.uid, c.params.id, c.body.tier, c.body.reason)) },
  { method: 'GET', path: '/api/v1/admin/payments', auth: 'admin', summary: 'Search bill payments', h: c => c.a.listPayments(c.uid, c.query) },
  { method: 'GET', path: '/api/v1/admin/payments/:id', auth: 'admin', summary: 'Payment detail with provider responses and ledger entries', h: c => c.a.paymentDetail(c.uid, c.params.id) },
  { method: 'POST', path: '/api/v1/admin/payments/:id/requery', auth: 'admin', summary: 'Ask the provider for the real status', h: c => c.a.requeryPayment(c.uid, c.params.id) },
  { method: 'POST', path: '/api/v1/admin/payments/:id/resolve', auth: 'admin', summary: 'Manually resolve a payment flagged for review', h: c => c.a.resolvePayment(c.uid, c.params.id, c.body) },
  { method: 'POST', path: '/api/v1/admin/payments/:id/refund', auth: 'admin', summary: 'Refund a successful payment', h: c => c.a.refund(c.uid, c.params.id, c.body) },
  { method: 'GET', path: '/api/v1/admin/deposits', auth: 'admin', summary: 'Search wallet funding', h: c => c.a.listDeposits(c.uid, c.query) },
  { method: 'POST', path: '/api/v1/admin/deposits/:id/resolve', auth: 'admin', summary: 'Resolve an amount-mismatch deposit', h: c => c.a.resolveDeposit(c.uid, c.params.id, c.body) },
  { method: 'GET', path: '/api/v1/admin/transfers', auth: 'admin', summary: 'Search internal transfers', h: c => c.a.listTransfers(c.uid, c.query) },
  { method: 'GET', path: '/api/v1/admin/refund-requests', auth: 'admin', summary: 'Refund requests', h: c => c.a.listRefundRequests(c.uid, c.query) },
  { method: 'POST', path: '/api/v1/admin/refund-requests/:id/reject', auth: 'admin', summary: 'Reject a refund request', h: c => ok(c.a.rejectRefundRequest(c.uid, c.params.id, c.body.reason)) },
  { method: 'GET', path: '/api/v1/admin/adjustments', auth: 'admin', summary: 'Wallet adjustments', h: c => c.a.listAdjustments(c.uid) },
  { method: 'POST', path: '/api/v1/admin/adjustments', auth: 'admin', summary: 'Propose a wallet adjustment (maker)', status: 201, h: c => c.a.proposeAdjustment(c.uid, c.body) },
  { method: 'POST', path: '/api/v1/admin/adjustments/:id/approve', auth: 'admin', summary: 'Approve adjustment (checker, SUPER_ADMIN, password re-entry)', h: c => c.a.approveAdjustment(c.uid, c.params.id, c.body.confirmPassword) },
  { method: 'GET', path: '/api/v1/admin/ledger/integrity', auth: 'admin', summary: 'Trial balance + stored-vs-replayed balance check', h: c => c.a.ledgerIntegrity(c.uid) },
  { method: 'GET', path: '/api/v1/admin/ledger/:userId', auth: 'admin', summary: "Inspect a user's ledger", h: c => c.a.ledgerFor(c.uid, c.params.userId) },
  { method: 'POST', path: '/api/v1/admin/ledger/reverse', auth: 'admin', summary: 'Reverse a transfer/deposit/adjustment by ledger reference', h: c => c.a.reverseLedgerTx(c.uid, c.body.ref, c.body) },
  { method: 'POST', path: '/api/v1/admin/reconcile', auth: 'admin', summary: 'Run reconciliation', h: c => c.a.runReconcile(c.uid) },
  { method: 'GET', path: '/api/v1/admin/reconciliation', auth: 'admin', summary: 'Reconciliation report', h: c => c.a.reconciliationReport(c.uid) },
  { method: 'GET', path: '/api/v1/admin/providers', auth: 'admin', summary: 'Providers with 30-day performance', h: c => c.a.providersOverview(c.uid) },
  { method: 'POST', path: '/api/v1/admin/integrations/:id/test', auth: 'admin', summary: 'Health-check an integration', h: c => c.a.pingIntegration(c.uid, c.params.id) },
  { method: 'POST', path: '/api/v1/admin/providers/:id/sync-catalog', auth: 'admin', summary: 'Import the provider catalogue (inactive until approved)', h: c => c.a.syncCatalog(c.uid, c.params.id, c.body.category) },
  { method: 'GET', path: '/api/v1/admin/products', auth: 'admin', summary: 'Products', h: c => c.a.listProducts(c.uid, c.query) },
  { method: 'POST', path: '/api/v1/admin/products/:code', auth: 'admin', summary: 'Approve / activate / edit a product', h: c => c.a.updateProduct(c.uid, c.params.code, c.body) },
  { method: 'GET', path: '/api/v1/admin/integrations', auth: 'admin', summary: 'Integrations (secrets are never returned)', h: c => c.a.listIntegrations(c.uid) },
  { method: 'PUT', path: '/api/v1/admin/integrations/:id', auth: 'admin', summary: 'Set keys / mode / priority / enabled (password re-entry)', h: c => c.a.updateIntegration(c.uid, c.params.id, c.body) },
  { method: 'POST', path: '/api/v1/admin/integrations/reencrypt', auth: 'admin', summary: 'Re-encrypt secrets under the current master key', h: c => c.a.reencryptSecrets(c.uid, c.body.confirmPassword) },
  { method: 'GET', path: '/api/v1/admin/referrals', auth: 'admin', summary: 'Referral activity and abuse signals', h: c => c.a.referralOverview(c.uid) },
  { method: 'POST', path: '/api/v1/admin/referrals/config', auth: 'admin', summary: 'Configure referral rewards / enable', h: c => ok(c.a.setReferralConfig(c.uid, c.body)) },
  { method: 'POST', path: '/api/v1/admin/referrals/enabled', auth: 'admin', summary: 'Enable/disable referral rewards', h: c => ok(c.a.setReferralConfig(c.uid, { enabled: !!c.body.enabled })) },
  { method: 'POST', path: '/api/v1/admin/referrals/:id/decide', auth: 'admin', summary: 'Approve/reject a flagged referral', h: c => ok(c.a.decideReferral(c.uid, c.params.id, c.body.action, c.body.reason)) },
  { method: 'GET', path: '/api/v1/admin/risk', auth: 'admin', summary: 'Transaction-monitoring flags', h: c => c.a.listRisk(c.uid, c.query) },
  { method: 'POST', path: '/api/v1/admin/risk/:id/resolve', auth: 'admin', summary: 'Resolve a flag (optionally restrict the user)', h: c => ok(c.a.resolveRisk(c.uid, c.params.id, c.body)) },
  { method: 'GET', path: '/api/v1/admin/settings', auth: 'admin', summary: 'Platform settings', h: c => c.a.getSettings(c.uid) },
  { method: 'PUT', path: '/api/v1/admin/settings', auth: 'admin', summary: 'Update settings (password re-entry)', h: c => c.a.updateSettings(c.uid, c.body) },
  { method: 'GET', path: '/api/v1/admin/audit', auth: 'admin', summary: 'Audit log', h: c => c.a.listAudit(c.uid, c.query) },
  { method: 'GET', path: '/api/v1/admin/admins', auth: 'admin', summary: 'Administrators', h: c => c.a.listAdmins(c.uid) },
  { method: 'POST', path: '/api/v1/admin/admins', auth: 'admin', summary: 'Create administrator', status: 201, h: async c => ({ id: await c.a.inviteAdmin(c.uid, c.body) }) },
  { method: 'PUT', path: '/api/v1/admin/admins/:id', auth: 'admin', summary: 'Change role / deactivate / reset 2FA', h: c => ok(c.a.updateAdmin(c.uid, c.params.id, c.body)) },
];

export function openApi() {
  const paths: Record<string, any> = {};
  for (const r of ROUTES) (paths[r.path.replace(/:(\w+)/g, '{$1}')] ??= {})[r.method.toLowerCase()] = { summary: r.summary, security: r.auth ? [{ bearer: [] }] : [], responses: { [r.status ?? 200]: { description: 'OK' }, 4: { description: 'Error: {error:{code,message}}' } } };
  return { openapi: '3.0.3', info: { title: 'Waya API', version: '1.0.0' }, paths, components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } } };
}
function match(route: string, path: string): Record<string, string> | null {
  const a = route.split('/'), b = path.split('/'); if (a.length !== b.length) return null; const p: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) { if (a[i].startsWith(':')) p[a[i].slice(1)] = decodeURIComponent(b[i]); else if (a[i] !== b[i]) return null; } return p;
}
export interface ApiOptions { userOrigins: string[]; adminOrigins?: string[]; rateLimit?: { perMin: number; authPerMin: number }; trustProxy?: boolean; adminIpAllowlist?: string[]; ipSalt?: string; log?: (l: Record<string, unknown>) => void }

export function createApi(w: Waya, a: AdminService, o: ApiOptions): Server {
  const hits = new Map<string, { n: number; reset: number }>(), rl = o.rateLimit ?? { perMin: 120, authPerMin: 10 }, adminOrigins = o.adminOrigins ?? [];
  const limited = (ip: string, bucket: string, max: number) => { const k = `${bucket}:${ip}`, now = Date.now(), h = hits.get(k); if (!h || h.reset < now) { hits.set(k, { n: 1, reset: now + 60_000 }); return false; } return ++h.n > max; };
  const sweep = setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (v.reset < n) hits.delete(k); }, 60_000); sweep.unref();
  const log = o.log ?? (() => {});
  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now(), rid = randomUUID(), origin = String(req.headers.origin ?? '');
    const url = new URL(req.url ?? '/', 'http://x'), isAdmin = url.pathname.startsWith('/api/v1/admin');
    const ip = (() => { if (o.trustProxy) { const x = String(req.headers['x-forwarded-for'] ?? '').split(',').map(s => s.trim()).filter(Boolean); if (x.length) return x[x.length - 1]; } return req.socket.remoteAddress ?? '?'; })();
    const allowed = (isAdmin ? adminOrigins : o.userOrigins).includes(origin);
    let status = 500;
    const send = (code: number, data: unknown) => {
      status = code;
      res.writeHead(code, { 'content-type': 'application/json', 'x-request-id': rid, 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'strict-transport-security': 'max-age=63072000; includeSubDomains',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-site',
        ...(allowed ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': 'authorization,content-type,idempotency-key', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS', 'access-control-max-age': '600' } : {}) });
      res.end(JSON.stringify(data));
    };
    res.on('finish', () => log({ t: new Date().toISOString(), rid, method: req.method, path: url.pathname, status, ms: Date.now() - started, ipHash: sha256(ip + (o.ipSalt ?? '')).slice(0, 10) }));
    try {
      if (req.method === 'OPTIONS') return send(204, {});
      if (url.pathname === '/api/v1/openapi.json') return send(200, openApi());
      if (url.pathname === '/health/live') return send(200, { ok: true });
      if (url.pathname === '/health' || url.pathname === '/health/ready') { const up = await w.db.health(); return send(up ? 200 : 503, { ok: up, db: up ? 'up' : 'down', env: w.cfg.env }); }
      if (limited(ip, 'all', rl.perMin)) throw new AppError('RATE_LIMITED', 'Too many requests', 429);
      if (url.pathname.startsWith('/api/v1/auth/') || url.pathname === '/api/v1/admin/auth/login') if (limited(ip, 'auth', rl.authPerMin)) throw new AppError('RATE_LIMITED', 'Too many requests', 429);
      if (isAdmin && o.adminIpAllowlist?.length && !o.adminIpAllowlist.includes(ip)) throw new AppError('FORBIDDEN', 'not allowed from this network', 403);
      let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 65_536) throw new AppError('TOO_LARGE', 'body too large', 413); }
      let body: any = {}; if (raw) { try { body = JSON.parse(raw); } catch { throw new AppError('BAD_JSON', 'invalid JSON', 400); } }
      for (const r of ROUTES) {
        const params = r.method === req.method ? match(r.path, url.pathname) : null; if (!params) continue;
        let uid = '', token = '';
        if (r.auth) {
          const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? '')); if (!m) throw new AppError('UNAUTHENTICATED', 'missing bearer token', 401);
          token = m[1];
          if (r.auth === 'admin') { const s = await a.adminAuthenticate(token); uid = s.id; if (s.scope !== 'full' && !r.anyScope) throw new AppError('TWO_FACTOR_REQUIRED', 'Enable two-factor authentication to continue', 403); }
          else uid = await w.authenticate(token);
        }
        return send(r.status ?? 200, await r.h({ w, a, body, params, query: url.searchParams, uid, token, raw, headers: req.headers, ip, ipHash: sha256(ip + (o.ipSalt ?? '')).slice(0, 16) }));
      }
      throw new AppError('NOT_FOUND', 'no such route', 404);
    } catch (e) {
      if (e instanceof AppError) return send(e.status, { error: { code: e.code, message: e.message } });
      log({ t: new Date().toISOString(), rid, level: 'error', path: url.pathname, err: String((e as Error)?.message ?? e).slice(0, 300), stack: String((e as Error)?.stack ?? '').split('\n').slice(0, 4).join(' | ') });
      send(500, { error: { code: 'INTERNAL', message: 'Something went wrong' } });
    }
  });
  srv.on('close', () => clearInterval(sweep));
  return srv;
}

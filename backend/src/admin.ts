// Administration: separate identity + sessions, RBAC, step-up auth, TOTP 2FA, immutable audit, and every money-affecting admin action.
// Admins never touch balances directly: all money effects go through ledger.post() with a unique reference.
import { AppError, acct, id, kobo, normalSide } from './core.ts';
import { hashPassword, newTotpSecret, signJwt, totpVerify, verifyJwt, verifyPassword } from './crypto.ts';
import { INTEGRATION_DEFS, defOf, type IntegrationService } from './integrations.ts';
import type { Vault } from './secrets.ts';
import { ROLE_PERMS, type Waya } from './waya.ts';
import type { Repo } from './store/types.ts';
import type { Category } from './providers.ts';

const DAY = 864e5;
const page = (q: URLSearchParams | Record<string, any>, max = 100) => { const g = (k: string) => (q instanceof URLSearchParams ? q.get(k) : q[k]); return { limit: Math.min(max, Math.max(1, Number(g('limit')) || 50)), offset: Math.max(0, Number(g('offset')) || 0) }; };
const likeEsc = (s: string) => `%${s.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;

export class AdminService {
  w: Waya; ints: IntegrationService | null; vault: Vault | null; require2fa: boolean;
  constructor(w: Waya, o: { ints?: IntegrationService; vault?: Vault; require2fa?: boolean } = {}) { this.w = w; this.ints = o.ints ?? null; this.vault = o.vault ?? null; this.require2fa = o.require2fa ?? w.cfg.env === 'production'; }
  private get db() { return this.w.db; }
  private now() { return this.w.now(); }

  // ---------- identity ----------
  async createAdmin(email: string, password: string, role: keyof typeof ROLE_PERMS, by = 'system') {
    if (!ROLE_PERMS[role]) throw new AppError('INVALID_ROLE', 'unknown role', 400);
    if (typeof password !== 'string' || password.length < 12) throw new AppError('WEAK_PASSWORD', 'Admin passwords must be at least 12 characters', 400);
    const ph = hashPassword(password), em = String(email ?? '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(em)) throw new AppError('INVALID_EMAIL', 'invalid email', 400);
    return this.db.tx(async r => {
      if (await r.admins.one({ email: em })) throw new AppError('EMAIL_TAKEN', 'An administrator with this email already exists', 409);
      const a = { id: id('adm'), email: em, passwordHash: ph, role, active: true, totpEnabled: false, createdAt: this.now() };
      await r.admins.insert(a); await this.w.audit(r, by, 'admin.create', a.id, { role, email: em }); return a.id;
    });
  }
  async adminLogin(email: string, password: string, totp?: string) {
    return this.db.tx(async r => {
      const em = String(email ?? '').trim().toLowerCase(), key = `admin:${em}`, fail = await r.loginFailures.get(key);
      if (fail && fail.until > this.now()) throw new AppError('LOCKED', 'Too many attempts. Try again later.', 429);
      const a = await r.admins.one({ email: em });
      const ok = !!a && a.active && verifyPassword(String(password ?? ''), a.passwordHash);
      const bad = async (why: string) => { const n = (fail?.n ?? 0) + 1; await r.loginFailures.put({ id: key, n, until: n >= 5 ? this.now() + 15 * 60_000 : 0 }); await this.w.audit(r, a?.id ?? `anon:${em.slice(0, 3)}***`, 'admin.login_failed', 'admin', { why }, 'DENIED'); const e = new AppError('BAD_CREDENTIALS', 'Invalid credentials', 401); e.commit = true; return e; };
      if (!ok) throw await bad('password');
      if (a.totpEnabled) {
        if (!totp) throw new AppError('TOTP_REQUIRED', 'Enter your authenticator code', 401);
        if (!totpVerify(this.secretOf(a), totp, this.now())) throw await bad('totp');
      }
      await r.loginFailures.delete(key);
      const scope = a.totpEnabled || !this.require2fa ? 'full' : 'enroll', jti = id('ads');
      await r.adminSessions.insert({ id: jti, adminId: a.id, exp: this.now() + 1800_000, revoked: false, scope });
      await this.w.audit(r, a.id, 'admin.login', a.id, { scope });
      return { token: signJwt({ sub: a.id, jti, aud: 'admin', scope }, this.w.cfg.jwtSecret, 1800, this.now()), scope, role: a.role, email: a.email };
    });
  }
  async adminAuthenticate(token: string): Promise<{ id: string; scope: string }> {
    const p = verifyJwt(token, this.w.cfg.jwtSecret, this.now());
    return this.db.tx(async r => {
      const s = await r.adminSessions.get(p.jti), a = await r.admins.get(p.sub);
      if (p.aud !== 'admin' || !s || s.revoked || s.exp < this.now() || !a?.active) throw new AppError('UNAUTHENTICATED', 'invalid admin session', 401);
      return { id: a.id as string, scope: s.scope as string };
    });
  }
  async adminLogout(token: string) { const p = verifyJwt(token, this.w.cfg.jwtSecret, this.now()); await this.db.tx(async r => { const s = await r.adminSessions.get(p.jti); if (s) { s.revoked = true; await r.adminSessions.put(s); } }); }
  private secretOf(a: any) { return this.vault && a.totpSecretEnc ? this.vault.decrypt(a.totpSecretEnc, `admin:${a.id}:totp`) : a.totpSecret; }
  async adminMe(adminId: string) { return this.db.tx(async r => { const a = await r.admins.get(adminId); return { id: a.id, email: a.email, role: a.role, totpEnabled: !!a.totpEnabled, permissions: ROLE_PERMS[a.role] }; }); }
  async totpSetup(adminId: string) {
    return this.db.tx(async r => { const a = await r.admins.lock(adminId); if (a.totpEnabled) throw new AppError('ALREADY_ENROLLED', 'Two-factor is already enabled', 409);
      const s = newTotpSecret(); if (this.vault) a.pendingTotpEnc = this.vault.encrypt(s, `admin:${a.id}:totp`); else a.pendingTotp = s; await r.admins.put(a);
      return { secret: s, otpauth: `otpauth://totp/Waya%20Admin:${encodeURIComponent(a.email)}?secret=${s}&issuer=Waya%20Admin` }; });
  }
  async totpConfirm(adminId: string, code: string) {
    return this.db.tx(async r => { const a = await r.admins.lock(adminId); const s = this.vault && a.pendingTotpEnc ? this.vault.decrypt(a.pendingTotpEnc, `admin:${a.id}:totp`) : a.pendingTotp;
      if (!s || !totpVerify(s, code, this.now())) throw new AppError('INVALID_CODE', 'Incorrect code', 400);
      if (this.vault) { a.totpSecretEnc = a.pendingTotpEnc; delete a.pendingTotpEnc; } else { a.totpSecret = s; delete a.pendingTotp; }
      a.totpEnabled = true; await r.admins.put(a); await this.w.audit(r, adminId, 'admin.totp_enabled', adminId);
      for (const x of await r.adminSessions.find({ adminId, revoked: false })) { x.revoked = true; await r.adminSessions.put(x); }   // force a fresh login with 2FA
      return { ok: true }; });
  }
  private async can(r: Repo, adminId: string, perm: string) {
    const a = await r.admins.get(adminId), perms = a ? ROLE_PERMS[a.role] ?? [] : [];
    if (!a || !a.active || !(perms.includes('*') || perms.includes(perm))) { await this.w.audit(r, adminId, `DENIED:${perm}`, '-', {}, 'DENIED'); const e = new AppError('FORBIDDEN', 'insufficient permissions', 403); e.commit = true; throw e; }
    return a;
  }
  /** Re-enter the admin password for sensitive actions (keys, admins, reversals, settings). */
  private async stepUp(r: Repo, adminId: string, password: unknown) {
    const a = await r.admins.get(adminId);
    if (typeof password !== 'string' || !a || !verifyPassword(password, a.passwordHash)) { await this.w.audit(r, adminId, 'admin.stepup_failed', adminId, {}, 'DENIED'); const e = new AppError('STEPUP_REQUIRED', 'Re-enter your password to confirm this action', 401); e.commit = true; throw e; }
  }

  // ---------- dashboard ----------
  async dashboard(adminId: string) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'dashboard:read');
      const now = this.now(), d7 = now - 7 * DAY, d14 = now - 14 * DAY;
      const users = { total: await r.users.count(), active: await r.users.count({ status: 'active' }), suspended: await r.users.count({ status: 'suspended' }), new7d: await r.users.count({ createdAt: { gte: d7 } }) };
      const pay = await r.payments.agg({ groupBy: ['status'], sum: 'amountKobo' }), by = (rows: any[], s: string) => rows.find(x => x.status === s) ?? { count: 0, sum: 0 };
      const dep = await r.deposits.agg({ groupBy: ['status'], sum: 'amountKobo' }), [trf] = await r.transfers.agg({ sum: 'amountKobo' });
      const cat = await r.payments.agg({ groupBy: ['category', 'status'], sum: 'amountKobo' });
      const rev = await r.ledger.account(acct.revenue), series: Record<string, number> = {};
      for (const p of await r.payments.find({ status: 'SUCCESS', createdAt: { gte: d14 } }, { limit: 20000 })) { const k = new Date(p.createdAt + 3600_000).toISOString().slice(0, 10); series[k] = (series[k] ?? 0) + p.amountKobo; }
      return { users,
        transactions: { total: pay.reduce((a, x) => a + x.count, 0), success: by(pay, 'SUCCESS').count, failed: by(pay, 'FAILED').count, pending: by(pay, 'PENDING').count + by(pay, 'PROCESSING').count, refunded: by(pay, 'REFUNDED').count,
          billVolumeKobo: by(pay, 'SUCCESS').sum, transferCount: trf?.count ?? 0, transferVolumeKobo: trf?.sum ?? 0, fundingVolumeKobo: by(dep, 'SUCCESS').sum, fundingFailed: by(dep, 'FAILED').count + by(dep, 'ABANDONED').count, fundingMismatch: by(dep, 'AMOUNT_MISMATCH').count },
        revenueKobo: rev?.balance ?? 0, byCategory: cat.map(x => ({ category: x.category, status: x.status, count: x.count, volumeKobo: x.sum })),
        platform: { walletLiabilityKobo: await r.ledger.sumBalances('wallet:available:'), heldKobo: await r.ledger.sumBalances('wallet:pending:'), rewardsLiabilityKobo: await r.ledger.sumBalances('rewards:'), ledger: await r.ledger.trialBalance() },
        queues: { pendingRefunds: await r.refundRequests.count({ status: 'PENDING' }), needsReview: await r.payments.count({ needsReview: true, status: { in: ['PENDING', 'PROCESSING'] } }), openRisk: await r.risk.count({ status: 'OPEN' }), pendingAdjustments: await r.adjustments.count({ status: 'PENDING_APPROVAL' }) },
        series14d: Object.entries(series).sort().map(([day, volumeKobo]) => ({ day, volumeKobo })) };
    });
  }

  // ---------- users ----------
  async listUsers(adminId: string, q: URLSearchParams) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'users:read'); const { limit, offset } = page(q), s = (q.get('q') ?? '').trim(), where: any = {};
      if (q.get('status')) where.status = q.get('status');
      if (s) { const l = likeEsc(s), p = s.toLowerCase().replace(/^@/, ''); where.$or = [{ username: { like: likeEsc(p) } }, { email: { like: l } }, { phone: { like: `%${s.replace(/\D/g, '') || '@@'}%` } }, { nameLower: { like: l } }]; }
      return { total: await r.users.count(where), rows: (await r.users.find(where, { order: 'createdAt', desc: true, limit, offset })).map(u => this.w.publicUser(u)) };
    });
  }
  async userDetail(adminId: string, userId: string) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'users:read'); const u = await r.users.get(userId); if (!u) throw new AppError('NOT_FOUND', 'user not found', 404);
      const accts = [acct.avail(userId), acct.pend(userId), acct.rewards(userId)], bal = await Promise.all(accts.map(a => r.ledger.account(a)));
      return { user: { ...this.w.publicUser(u), createdAt: u.createdAt }, wallet: { availableKobo: bal[0]?.balance, pendingKobo: bal[1]?.balance, rewardsKobo: bal[2]?.balance },
        payments: await r.payments.find({ payerId: userId }, { order: 'createdAt', desc: true, limit: 20 }), deposits: await r.deposits.find({ userId }, { order: 'createdAt', desc: true, limit: 20 }),
        transfers: [...await r.transfers.find({ senderId: userId }, { order: 'at', desc: true, limit: 10 }), ...await r.transfers.find({ recipientId: userId }, { order: 'at', desc: true, limit: 10 })].sort((a, b) => b.at - a.at),
        kyc: (await r.kyc.find({ userId })).map(k => ({ kind: k.kind, status: k.status, last4: k.last4, at: k.at })), risk: await r.risk.find({ userId }, { order: 'at', desc: true, limit: 20 }),
        activity: await r.audit.find({ actor: userId }, { order: 'at', desc: true, limit: 20 }) };
    });
  }
  async setUserStatus(adminId: string, userId: string, status: 'active' | 'suspended', reason: string) {
    if (!['active', 'suspended'].includes(status)) throw new AppError('INVALID_STATUS', 'status must be active or suspended', 400);
    if (!reason || reason.trim().length < 3) throw new AppError('REASON_REQUIRED', 'reason required', 400);
    return this.db.tx(async r => {
      await this.can(r, adminId, 'users:suspend'); const u = await r.users.lock(userId); if (!u) throw new AppError('NOT_FOUND', 'user not found', 404);
      const prev = u.status; u.status = status; await r.users.put(u);
      if (status !== 'active') { for (const x of await r.sessions.find({ userId, revoked: false })) { x.revoked = true; await r.sessions.put(x); } for (const t of await r.refreshTokens.find({ userId, revoked: false })) { t.revoked = true; await r.refreshTokens.put(t); } }
      await this.w.audit(r, adminId, 'user.status', userId, { from: prev, to: status, reason });
    });
  }
  async setUserTier(adminId: string, userId: string, tier: number, reason: string) {
    if (![1, 2, 3].includes(tier) || !reason) throw new AppError('INVALID_REQUEST', 'tier (1-3) and reason required', 400);
    return this.db.tx(async r => { await this.can(r, adminId, 'users:tier'); const u = await r.users.lock(userId); if (!u) throw new AppError('NOT_FOUND', 'user not found', 404); const prev = u.kycTier ?? 1; u.kycTier = tier; await r.users.put(u); await this.w.audit(r, adminId, 'user.tier', userId, { from: prev, to: tier, reason }); });
  }

  // ---------- transactions ----------
  async listPayments(adminId: string, q: URLSearchParams) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'transactions:read'); const { limit, offset } = page(q), where: any = {};
      for (const k of ['status', 'category', 'providerId']) if (q.get(k)) where[k] = q.get(k);
      if (q.get('needsReview') === '1') where.needsReview = true; if (q.get('from')) where.createdAt = { ...(where.createdAt ?? {}), gte: Number(q.get('from')) }; if (q.get('to')) where.createdAt = { ...(where.createdAt ?? {}), lte: Number(q.get('to')) };
      const s = (q.get('q') ?? '').trim(); if (s) where.$or = [{ reference: s }, { payerId: s }, { id: s }];
      return { total: await r.payments.count(where), rows: await r.payments.find(where, { order: 'createdAt', desc: true, limit, offset }) };
    });
  }
  async paymentDetail(adminId: string, paymentId: string) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'transactions:read'); const p = await r.payments.get(paymentId); if (!p) throw new AppError('NOT_FOUND', 'payment not found', 404);
      const ledger = []; for (const k of ['hold', 'settle', 'release', 'refund']) { const t = await r.ledger.txByRef(`${k}:${p.id}`); if (t) ledger.push(t); }
      return { payment: p, providerLog: await r.providerTxs.find({ paymentId }, { order: 'at' }), ledger, refund: await r.refunds.one({ paymentId }), refundRequest: await r.refundRequests.one({ paymentId }), payer: this.w.publicUser((await r.users.get(p.payerId)) ?? {}) };
    });
  }
  /** Ask the provider what happened (authoritative). Safe to run repeatedly. */
  async requeryPayment(adminId: string, paymentId: string) {
    const p = await this.db.tx(async r => { await this.can(r, adminId, 'recon:run'); const x = await r.payments.get(paymentId); if (!x) throw new AppError('NOT_FOUND', 'payment not found', 404); await this.w.audit(r, adminId, 'payment.requery', paymentId); return x; });
    const prov = await this.w.providers.get(p.providerId); const res = await prov.query({ reference: p.reference, createdAt: p.createdAt }).catch((): any => ({ status: 'pending', message: 'query failed' }));
    return this.w.applyProviderResult(paymentId, res, 'admin-requery');
  }
  /** Last resort for payments reconciliation could not resolve. Requires evidence and the needs-review flag. */
  async resolvePayment(adminId: string, paymentId: string, b: { outcome: 'success' | 'failed'; reason: string; providerRef?: string }) {
    if (!['success', 'failed'].includes(b.outcome) || !b.reason || b.reason.trim().length < 5) throw new AppError('INVALID_REQUEST', 'outcome and a reason with evidence are required', 400);
    if (b.outcome === 'success' && !b.providerRef) throw new AppError('INVALID_REQUEST', 'providerRef is required to mark a payment successful', 400);
    await this.db.tx(async r => { await this.can(r, adminId, 'payments:resolve'); const p = await r.payments.get(paymentId); if (!p) throw new AppError('NOT_FOUND', 'payment not found', 404);
      if (!['PENDING', 'PROCESSING'].includes(p.status)) throw new AppError('INVALID_STATE', 'payment is already final', 409);
      if (!p.needsReview) throw new AppError('NOT_READY', 'Let automatic reconciliation run first — this payment has not been flagged for manual review', 409);
      await this.w.audit(r, adminId, 'payment.manual_resolve', paymentId, { outcome: b.outcome, reason: b.reason, providerRef: b.providerRef ?? null }); });
    return this.w.applyProviderResult(paymentId, { status: b.outcome, providerRef: b.providerRef, message: `manual: ${b.reason}`.slice(0, 120) }, 'manual-resolve');
  }
  async listDeposits(adminId: string, q: URLSearchParams) {
    return this.db.tx(async r => { await this.can(r, adminId, 'transactions:read'); const { limit, offset } = page(q), where: any = {}; if (q.get('status')) where.status = q.get('status'); const s = (q.get('q') ?? '').trim(); if (s) where.$or = [{ reference: s }, { userId: s }];
      return { total: await r.deposits.count(where), rows: await r.deposits.find(where, { order: 'createdAt', desc: true, limit, offset }) }; });
  }
  async listTransfers(adminId: string, q: URLSearchParams) {
    return this.db.tx(async r => { await this.can(r, adminId, 'transactions:read'); const { limit, offset } = page(q), where: any = {}; const s = (q.get('q') ?? '').trim(); if (s) where.$or = [{ reference: s }, { senderId: s }, { recipientId: s }];
      return { total: await r.transfers.count(where), rows: await r.transfers.find(where, { order: 'at', desc: true, limit, offset }) }; });
  }
  /** Money arrived at the gateway but did not match what we expected. Credit what the gateway verifies was actually received, or reject. */
  async resolveDeposit(adminId: string, depositId: string, b: { action: 'credit_received' | 'reject'; reason: string }) {
    if (!b.reason || b.reason.trim().length < 5) throw new AppError('REASON_REQUIRED', 'reason required', 400);
    const d0 = await this.db.tx(async r => { await this.can(r, adminId, 'deposits:resolve'); const d = await r.deposits.get(depositId); if (!d) throw new AppError('NOT_FOUND', 'deposit not found', 404); if (d.status !== 'AMOUNT_MISMATCH') throw new AppError('INVALID_STATE', 'only amount-mismatch deposits can be resolved here', 409); return d; });
    const v = b.action === 'credit_received' ? await this.w.gateway.verify(d0.reference) : null;
    if (b.action === 'credit_received' && (v!.status !== 'success' || v!.amountKobo <= 0)) throw new AppError('NOT_VERIFIED', 'The gateway does not confirm a successful payment for this reference', 409);
    return this.db.tx(async r => {
      await this.can(r, adminId, 'deposits:resolve'); const d = await r.deposits.lock(depositId); if (d.status !== 'AMOUNT_MISMATCH') throw new AppError('INVALID_STATE', 'already resolved', 409);
      if (b.action === 'credit_received') {
        await r.lockUser(d.userId); await r.ledger.post({ ref: `deposit:${d.id}`, kind: 'deposit', entries: [{ account: acct.clearing, side: 'D', amount: v!.amountKobo }, { account: acct.avail(d.userId), side: 'C', amount: v!.amountKobo }], meta: { reference: d.reference, resolvedBy: adminId } }, this.now());
        d.status = 'SUCCESS'; d.creditedKobo = v!.amountKobo; await this.w.notify(r, d.userId, 'deposit', 'Wallet funded', 'Your wallet was credited.');
      } else d.status = 'FAILED';
      d.resolution = { by: adminId, action: b.action, reason: b.reason, at: this.now() }; await r.deposits.put(d); await this.w.audit(r, adminId, 'deposit.resolve', d.id, { action: b.action, reason: b.reason, expectedKobo: d.amountKobo, creditedKobo: d.creditedKobo ?? 0 }); return d;
    });
  }

  // ---------- refunds, adjustments, reversals ----------
  async listRefundRequests(adminId: string, q: URLSearchParams) {
    return this.db.tx(async r => { await this.can(r, adminId, 'refunds:read'); const { limit, offset } = page(q), where: any = {}; if (q.get('status')) where.status = q.get('status');
      const rows = await r.refundRequests.find(where, { order: 'at', desc: true, limit, offset }); const out = []; for (const x of rows) { const p = await r.payments.get(x.paymentId); out.push({ ...x, payment: p && { reference: p.reference, status: p.status, amountKobo: p.amountKobo, category: p.category, productCode: p.productCode, beneficiary: p.beneficiary } }); } return { total: await r.refundRequests.count(where), rows: out }; });
  }
  /** Refund = reverse a SUCCESSFUL bill payment back into the wallet. Evidence that the provider reversed/credited it back is mandatory. */
  async refund(adminId: string, paymentId: string, b: { reason: string; providerReversalRef: string; requestId?: string }) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'refunds:execute'); const p = await r.payments.lock(paymentId);
      if (!p) throw new AppError('NOT_FOUND', 'payment not found', 404);
      if (p.status !== 'SUCCESS') throw new AppError('INVALID_STATE', 'only successful payments can be refunded; pending ones are reconciled', 409);
      if (!b.reason || !b.providerReversalRef) throw new AppError('REASON_REQUIRED', 'reason and provider reversal reference required', 400);
      if (await r.refunds.one({ paymentId })) throw new AppError('ALREADY_REFUNDED', 'this payment was already refunded', 409);
      const comm = p.commissionKobo ?? 0;
      await r.ledger.post({ ref: `refund:${p.id}`, kind: 'refund', entries: [{ account: acct.providers, side: 'D', amount: p.amountKobo - comm }, ...(comm ? [{ account: acct.revenue, side: 'D' as const, amount: comm }] : []), { account: acct.avail(p.payerId), side: 'C', amount: p.amountKobo }] }, this.now());
      p.status = 'REFUNDED'; await r.payments.put(p);
      const rf = { id: id('rfd'), paymentId, reason: b.reason, providerReversalRef: b.providerReversalRef, adminId, at: this.now() }; await r.refunds.insert(rf);
      const rq = b.requestId ? await r.refundRequests.get(b.requestId) : await r.refundRequests.one({ paymentId });
      if (rq && rq.status === 'PENDING') { rq.status = 'APPROVED'; rq.decidedBy = adminId; rq.decidedAt = this.now(); await r.refundRequests.put(rq); }
      await this.w.audit(r, adminId, 'payment.refund', paymentId, { reason: b.reason, providerReversalRef: b.providerReversalRef, amountKobo: p.amountKobo });
      await this.w.notify(r, p.payerId, 'refund', 'Refund issued', 'Your payment was refunded to your wallet.'); return rf;
    });
  }
  async rejectRefundRequest(adminId: string, requestId: string, reason: string) {
    if (!reason) throw new AppError('REASON_REQUIRED', 'reason required', 400);
    return this.db.tx(async r => { await this.can(r, adminId, 'refunds:execute'); const q = await r.refundRequests.lock(requestId); if (!q || q.status !== 'PENDING') throw new AppError('INVALID_STATE', 'request is not pending', 409);
      q.status = 'REJECTED'; q.decidedBy = adminId; q.decidedAt = this.now(); q.decisionReason = reason; await r.refundRequests.put(q); await this.w.audit(r, adminId, 'refund_request.reject', requestId, { reason });
      await this.w.notify(r, q.userId, 'refund_request', 'Refund request update', 'We reviewed your refund request and could not approve it.'); });
  }
  async proposeAdjustment(adminId: string, b: { userId: string; direction: 'credit' | 'debit'; amountKobo: number; reason: string }) {
    kobo(b.amountKobo); if (!b.reason || !['credit', 'debit'].includes(b.direction)) throw new AppError('REASON_REQUIRED', 'direction and reason required', 400);
    return this.db.tx(async r => { await this.can(r, adminId, 'adjustments:propose'); if (!(await r.users.get(b.userId))) throw new AppError('NOT_FOUND', 'user not found', 404);
      const a = { id: id('adj'), ...b, proposedBy: adminId, status: 'PENDING_APPROVAL', at: this.now() }; await r.adjustments.insert(a); await this.w.audit(r, adminId, 'adjustment.propose', a.id, b as any); return a; });
  }
  async approveAdjustment(adminId: string, adjId: string, password: string) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'adjustments:approve'); await this.stepUp(r, adminId, password); const a = await r.adjustments.lock(adjId);
      if (!a || a.status !== 'PENDING_APPROVAL') throw new AppError('INVALID_STATE', 'adjustment not awaiting approval', 409);
      if (a.proposedBy === adminId) { await this.w.audit(r, adminId, 'adjustment.self_approve_blocked', adjId, {}, 'DENIED'); const e = new AppError('FORBIDDEN', 'proposer cannot approve their own adjustment', 403); e.commit = true; throw e; }
      const wlt = acct.avail(a.userId); await r.lockUser(a.userId);
      await r.ledger.post({ ref: `adjust:${a.id}`, kind: 'adjustment', entries: a.direction === 'credit' ? [{ account: acct.adjust, side: 'D', amount: a.amountKobo }, { account: wlt, side: 'C', amount: a.amountKobo }] : [{ account: wlt, side: 'D', amount: a.amountKobo }, { account: acct.adjust, side: 'C', amount: a.amountKobo }] }, this.now());
      a.status = 'APPLIED'; a.approvedBy = adminId; await r.adjustments.put(a); await this.w.audit(r, adminId, 'adjustment.approve', adjId, { direction: a.direction, amountKobo: a.amountKobo }); return a;
    });
  }
  async listAdjustments(adminId: string) { return this.db.tx(async r => { await this.can(r, adminId, 'ledger:read'); return r.adjustments.find({}, { order: 'at', desc: true, limit: 100 }); }); }
  /** Mirror an earlier ledger transaction (transfer / deposit / adjustment). Idempotent: one reversal per reference, ever. */
  async reverseLedgerTx(adminId: string, ref: string, b: { reason: string; password: string }) {
    if (!b.reason || b.reason.trim().length < 5) throw new AppError('REASON_REQUIRED', 'reason required', 400);
    return this.db.tx(async r => {
      await this.can(r, adminId, 'ledger:reverse'); await this.stepUp(r, adminId, b.password);
      const t = await r.ledger.txByRef(ref); if (!t) throw new AppError('NOT_FOUND', 'ledger transaction not found', 404);
      if (!['transfer', 'deposit', 'adjustment'].includes(t.kind)) throw new AppError('NOT_REVERSIBLE', `"${t.kind}" entries are reversed through their own workflow (refund / reconciliation)`, 409);
      const m = await r.ledger.txByRef(`reverse:${ref}`); if (m) throw new AppError('ALREADY_REVERSED', 'this transaction was already reversed', 409);
      const touched = new Set(t.entries.map(e => e.account).filter(a => a.startsWith('wallet:')).map(a => a.split(':')[2])); for (const u of [...touched].sort()) await r.lockUser(u);
      const rev = await r.ledger.post({ ref: `reverse:${ref}`, kind: 'reversal', entries: t.entries.map(e => ({ account: e.account, side: e.side === 'D' ? 'C' as const : 'D' as const, amount: e.amount })), meta: { reverses: ref, by: adminId } }, this.now());
      if (t.kind === 'transfer') { const x = await r.transfers.get(ref.replace('transfer:', '')); if (x) { x.status = 'REVERSED'; await r.transfers.put(x); } }
      if (t.kind === 'deposit') { const x = await r.deposits.get(ref.replace('deposit:', '')); if (x) { x.status = 'REVERSED'; await r.deposits.put(x); } }
      if (t.kind === 'adjustment') { const x = await r.adjustments.get(ref.replace('adjust:', '')); if (x) { x.status = 'REVERSED'; await r.adjustments.put(x); } }
      await this.w.audit(r, adminId, 'ledger.reverse', ref, { reason: b.reason }); return { reversalId: rev.id };
    });
  }
  async ledgerFor(adminId: string, userId: string) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'ledger:read'); await this.w.audit(r, adminId, 'ledger.inspect', userId);
      const ids = [acct.avail(userId), acct.pend(userId), acct.rewards(userId)], accts = [];
      for (const a of ids) { const x = await r.ledger.account(a); if (x) accts.push({ id: a, balance: x.balance, replayed: await r.ledger.replayBalance(a) }); }
      return { accounts: accts, entries: await r.ledger.txsForAccounts(ids, 200), trial: await r.ledger.trialBalance() };
    });
  }
  async ledgerIntegrity(adminId: string) { return this.db.tx(async r => { await this.can(r, adminId, 'ledger:read'); return r.ledger.integrity(); }); }

  // ---------- reconciliation ----------
  async runReconcile(adminId: string) {
    await this.db.tx(async r => { await this.can(r, adminId, 'recon:run'); await this.w.audit(r, adminId, 'reconcile.run', '-'); });
    return { ...(await this.w.reconcile()), expiredRewards: await this.w.expireRewards() };
  }
  async reconciliationReport(adminId: string) {
    return this.db.tx(async r => {
      await this.can(r, adminId, 'recon:run');
      return { ledger: await r.ledger.integrity(), stuckPayments: await r.payments.find({ status: { in: ['PENDING', 'PROCESSING'] } }, { order: 'createdAt', limit: 100 }),
        mismatchedDeposits: await r.deposits.find({ status: 'AMOUNT_MISMATCH' }, { limit: 100 }), pendingDeposits: await r.deposits.count({ status: 'PENDING' }), heldFundsKobo: await r.ledger.sumBalances('wallet:pending:'), providerSettlementKobo: (await r.ledger.account(acct.providers))?.balance ?? 0 };
    });
  }

  // ---------- providers & products ----------
  async providersOverview(adminId: string) {
    await this.db.tx(r => this.can(r, adminId, 'providers:read'));
    const rows = await this.ints!.list(), since = this.now() - 30 * DAY;
    return this.db.tx(async r => {
      const stats = await r.payments.agg({ groupBy: ['providerId', 'status'], where: { createdAt: { gte: since } }, sum: 'amountKobo' }), out = [];
      for (const i of rows.filter(x => x.kind === 'utility')) {
        const s = stats.filter(x => x.providerId === i.id), n = (st: string) => s.find(x => x.status === st)?.count ?? 0, ok = n('SUCCESS') + n('REFUNDED'), fail = n('FAILED');
        out.push({ ...i, stats30d: { success: ok, failed: fail, pending: n('PENDING') + n('PROCESSING'), successRate: ok + fail ? Math.round(ok / (ok + fail) * 1000) / 10 : null, volumeKobo: s.filter(x => ['SUCCESS', 'REFUNDED'].includes(x.status)).reduce((a, x) => a + x.sum, 0) } });
      }
      return out;
    });
  }
  async pingIntegration(adminId: string, integrationId: string) {
    await this.db.tx(async r => { await this.can(r, adminId, 'providers:read'); });
    const d = defOf(integrationId); if (!d) throw new AppError('NOT_FOUND', 'unknown integration', 404);
    let out: { ok: boolean; message: string; balanceKobo?: number };
    try {
      if (d.kind === 'utility') { const p = await this.w.providers.get(integrationId); out = p.ping ? await p.ping() : { ok: false, message: 'no health check available' }; }
      else if (d.kind === 'gateway') out = this.w.gateway.ping ? await this.w.gateway.ping() : { ok: false, message: 'no health check available' };
      else { await this.ints!.require(integrationId); out = { ok: true, message: 'Credentials present (messaging providers are verified on first send)' }; }
    } catch (e) { out = { ok: false, message: (e as Error).message }; }
    await this.ints!.recordTest(integrationId, out.ok, out.message); await this.db.tx(r => this.w.audit(r, adminId, 'integration.test', integrationId, { ok: out.ok })); return out;
  }
  async syncCatalog(adminId: string, integrationId: string, category: Category) {
    await this.db.tx(async r => { await this.can(r, adminId, 'products:write'); });
    const p = await this.w.providers.get(integrationId); if (!p.listProducts) throw new AppError('UNSUPPORTED', 'this provider cannot list products', 400);
    const seeds = await p.listProducts(category);
    return this.db.tx(async r => {
      await this.can(r, adminId, 'products:write'); let created = 0, updated = 0;
      for (const s of seeds) { const cur = await r.products.lock(s.code);
        if (cur) { cur.name = s.name; cur.meta = s.meta; cur.minKobo = s.minKobo; cur.maxKobo = s.maxKobo; cur.amountKobo = s.amountKobo; await r.products.put(cur); updated++; }
        else { await r.products.insert({ id: s.code, ...s, integrationId, active: false, approved: false }); created++; } }
      await this.w.audit(r, adminId, 'catalog.sync', integrationId, { category, created, updated }); return { created, updated, note: 'New products are inactive until approved.' };
    });
  }
  async listProducts(adminId: string, q: URLSearchParams) {
    return this.db.tx(async r => { await this.can(r, adminId, 'products:read'); const { limit, offset } = page(q, 500), where: any = {}; if (q.get('category')) where.category = q.get('category'); if (q.get('approved')) where.approved = q.get('approved') === '1';
      return { total: await r.products.count(where), rows: await r.products.find(where, { order: 'id', limit, offset }) }; });
  }
  async updateProduct(adminId: string, code: string, b: { active?: boolean; approved?: boolean; name?: string; minKobo?: number; maxKobo?: number }) {
    return this.db.tx(async r => { await this.can(r, adminId, 'products:write'); const p = await r.products.lock(code); if (!p) throw new AppError('NOT_FOUND', 'product not found', 404);
      for (const k of ['active', 'approved'] as const) if (typeof b[k] === 'boolean') p[k] = b[k];
      if (b.name) p.name = String(b.name).slice(0, 80); if (b.minKobo !== undefined) p.minKobo = kobo(b.minKobo); if (b.maxKobo !== undefined) p.maxKobo = kobo(b.maxKobo);
      if (p.minKobo > p.maxKobo) throw new AppError('INVALID_AMOUNT', 'min cannot exceed max', 400);
      await r.products.put(p); await this.w.audit(r, adminId, 'product.update', code, b as any); return p; });
  }

  // ---------- integrations (keys) ----------
  listIntegrations(adminId: string) { return this.db.tx(r => this.can(r, adminId, 'integrations:manage')).then(() => this.ints!.list()); }
  async updateIntegration(adminId: string, integrationId: string, b: any) {
    await this.db.tx(async r => { await this.can(r, adminId, 'integrations:manage'); await this.stepUp(r, adminId, b?.confirmPassword); });
    return this.ints!.upsert(adminId, integrationId, { enabled: b.enabled, mode: b.mode, priority: b.priority, categories: b.categories, config: b.config, secrets: b.secrets }, (r, a, t, d) => this.w.audit(r, adminId, a, t, d));
  }
  async reencryptSecrets(adminId: string, password: string) { await this.db.tx(async r => { await this.can(r, adminId, 'integrations:manage'); await this.stepUp(r, adminId, password); }); const n = await this.ints!.reencryptAll(); await this.db.tx(r => this.w.audit(r, adminId, 'integration.reencrypt', '-', { secrets: n })); return { reencrypted: n }; }

  // ---------- referrals ----------
  async referralOverview(adminId: string) {
    return this.db.tx(async r => { await this.can(r, adminId, 'referrals:read'); const st = await this.w.settings(r);
      const refs = await r.referrals.find({}, { order: 'createdAt', desc: true, limit: 100 }), names = new Map<string, string>(); const nm = async (u: string) => { if (!names.has(u)) names.set(u, (await r.users.get(u))?.username ?? '?'); return names.get(u); };
      const top = await r.referrals.agg({ groupBy: ['referrerId'] }); const abuse = top.filter(x => x.count >= 10).map(x => ({ referrerId: x.referrerId, count: x.count }));
      return { enabled: st.referralEnabled, config: st.referral, summary: { total: await r.referrals.count(), pending: await r.referrals.count({ status: 'PENDING' }), rewarded: await r.referrals.count({ status: 'REWARDED' }), flagged: await r.referrals.count({ status: 'FLAGGED' }), capped: await r.referrals.count({ status: 'CAPPED' }) },
        rows: await Promise.all(refs.map(async x => ({ ...x, referrer: await nm(x.referrerId), referee: await nm(x.refereeId) }))), abuseSuspects: abuse }; });
  }
  async setReferralConfig(adminId: string, b: { enabled?: boolean; rewardKobo?: number; minRedeemKobo?: number; expiryDays?: number; monthlyCap?: number; minQualifyingSpendKobo?: number }) {
    return this.db.tx(async r => { await this.can(r, adminId, 'referrals:toggle'); const s: any = (await r.settings.lock('main')) ?? { id: 'main' }; s.referral = { ...(s.referral ?? {}) };
      for (const k of ['rewardKobo', 'minRedeemKobo', 'expiryDays', 'monthlyCap', 'minQualifyingSpendKobo'] as const) if (b[k] !== undefined) { if (!Number.isSafeInteger(b[k]) || (b[k] as number) <= 0) throw new AppError('INVALID_VALUE', `${k} must be a positive whole number`, 400); s.referral[k] = b[k]; }
      if (typeof b.enabled === 'boolean') s.referralEnabled = b.enabled; await r.settings.put(s); await this.w.audit(r, adminId, 'referral.config', 'settings', b as any); });
  }
  async decideReferral(adminId: string, referralId: string, action: 'approve' | 'reject', reason: string) {
    return this.db.tx(async r => { await this.can(r, adminId, 'referrals:toggle'); const x = await r.referrals.lock(referralId); if (!x || x.status !== 'FLAGGED') throw new AppError('INVALID_STATE', 'only flagged referrals can be decided', 409);
      x.status = action === 'approve' ? 'PENDING' : 'REJECTED'; await r.referrals.put(x); await this.w.audit(r, adminId, `referral.${action}`, referralId, { reason }); });
  }

  // ---------- risk, settings, audit, admins ----------
  async listRisk(adminId: string, q: URLSearchParams) { return this.db.tx(async r => { await this.can(r, adminId, 'risk:read'); const { limit, offset } = page(q), where: any = {}; if (q.get('status')) where.status = q.get('status'); return { total: await r.risk.count(where), rows: await r.risk.find(where, { order: 'at', desc: true, limit, offset }) }; }); }
  async resolveRisk(adminId: string, riskId: string, b: { note: string; restrictUser?: boolean }) {
    if (!b.note) throw new AppError('REASON_REQUIRED', 'note required', 400);
    return this.db.tx(async r => { await this.can(r, adminId, 'risk:resolve'); const x = await r.risk.lock(riskId); if (!x || x.status !== 'OPEN') throw new AppError('INVALID_STATE', 'event is not open', 409);
      x.status = 'RESOLVED'; x.note = b.note; x.resolvedBy = adminId; x.resolvedAt = this.now(); await r.risk.put(x);
      if (b.restrictUser) { await this.can(r, adminId, 'users:suspend'); const u = await r.users.lock(x.userId); u.status = 'suspended'; await r.users.put(u); for (const s of await r.sessions.find({ userId: u.id, revoked: false })) { s.revoked = true; await r.sessions.put(s); } }
      await this.w.audit(r, adminId, 'risk.resolve', riskId, { note: b.note, restricted: !!b.restrictUser }); });
  }
  async getSettings(adminId: string) { return this.db.tx(async r => { await this.can(r, adminId, 'dashboard:read'); const s = await this.w.settings(r); return { moneyMovementEnabled: s.moneyMovementEnabled, limits: s.limits, monitoring: s.monitoring, envGateLiveFunds: this.w.cfg.liveFunds, environment: this.w.cfg.env }; }); }
  async updateSettings(adminId: string, b: any) {
    return this.db.tx(async r => { await this.can(r, adminId, 'settings:write'); await this.stepUp(r, adminId, b?.confirmPassword); const s: any = (await r.settings.lock('main')) ?? { id: 'main' }; const changed: string[] = [];
      if (typeof b.moneyMovementEnabled === 'boolean') { s.moneyMovementEnabled = b.moneyMovementEnabled; changed.push('moneyMovementEnabled'); }
      for (const grp of ['limits', 'monitoring'] as const) if (b[grp]) { s[grp] = { ...(s[grp] ?? {}), ...b[grp] }; changed.push(grp); }
      for (const v of Object.values<any>(b.limits ?? {})) for (const x of Object.values<any>(v)) if (!Number.isSafeInteger(x) || x <= 0) throw new AppError('INVALID_VALUE', 'limits must be positive whole kobo amounts', 400);
      await r.settings.put(s); await this.w.audit(r, adminId, 'settings.update', 'main', { changed, moneyMovementEnabled: s.moneyMovementEnabled }); return { changed }; });
  }
  async listAudit(adminId: string, q: URLSearchParams) {
    return this.db.tx(async r => { await this.can(r, adminId, 'audit:read'); const { limit, offset } = page(q, 200), where: any = {}; for (const k of ['actor', 'action', 'target', 'outcome']) if (q.get(k)) where[k] = q.get(k); if (q.get('from')) where.at = { gte: Number(q.get('from')) };
      return { total: await r.audit.count(where), rows: await r.audit.find(where, { order: 'at', desc: true, limit, offset }) }; });
  }
  async listAdmins(adminId: string) { return this.db.tx(async r => { await this.can(r, adminId, 'admins:manage'); return (await r.admins.find({}, { order: 'email' })).map(a => ({ id: a.id, email: a.email, role: a.role, active: a.active, totpEnabled: !!a.totpEnabled, createdAt: a.createdAt })); }); }
  async updateAdmin(adminId: string, targetId: string, b: { role?: string; active?: boolean; password: string; resetTotp?: boolean }) {
    return this.db.tx(async r => { await this.can(r, adminId, 'admins:manage'); await this.stepUp(r, adminId, b.password); const a = await r.admins.lock(targetId); if (!a) throw new AppError('NOT_FOUND', 'admin not found', 404);
      if (targetId === adminId && (b.active === false || (b.role && b.role !== a.role))) throw new AppError('FORBIDDEN', 'You cannot change your own role or deactivate yourself', 403);
      if (b.role) { if (!ROLE_PERMS[b.role]) throw new AppError('INVALID_ROLE', 'unknown role', 400); a.role = b.role; } if (typeof b.active === 'boolean') a.active = b.active;
      if (b.resetTotp) { a.totpEnabled = false; delete a.totpSecret; delete a.totpSecretEnc; }
      if ((await r.admins.find({ role: 'SUPER_ADMIN', active: true })).filter(x => x.id !== a.id).length === 0 && (a.role !== 'SUPER_ADMIN' || !a.active)) throw new AppError('LAST_SUPER_ADMIN', 'At least one active SUPER_ADMIN must remain', 409);
      await r.admins.put(a); if (!a.active || b.resetTotp) for (const s of await r.adminSessions.find({ adminId: targetId, revoked: false })) { s.revoked = true; await r.adminSessions.put(s); }
      await this.w.audit(r, adminId, 'admin.update', targetId, { role: a.role, active: a.active, resetTotp: !!b.resetTotp }); });
  }
  async inviteAdmin(adminId: string, b: { email: string; password: string; role: string; confirmPassword: string }) {
    await this.db.tx(async r => { await this.can(r, adminId, 'admins:manage'); await this.stepUp(r, adminId, b.confirmPassword); });
    return this.createAdmin(b.email, b.password, b.role as any, adminId);
  }
}
void normalSide; void INTEGRATION_DEFS;

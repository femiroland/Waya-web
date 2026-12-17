import { AppError, acct, id, kobo, naira } from './core.ts';
import { hashPassword, randomToken, sha256, signJwt, verifyJwt, verifyPassword } from './crypto.ts';
import type { PaymentGateway } from './gateway.ts';
import type { IntegrationService } from './integrations.ts';
import type { KycProvider } from './kyc.ts';
import type { Messenger } from './adapters/messaging.ts';
import { SEED_PRODUCTS, type Category, type ProviderResult, type ProviderSource } from './providers.ts';
import type { Db, Repo } from './store/types.ts';
import { UnavailableKyc } from './kyc.ts';
import { randomInt, timingSafeEqual } from 'node:crypto';

export interface Config {
  env: 'production' | 'staging' | 'development' | 'test';
  jwtSecret: string;
  /** Hard regulatory gate (environment). FALSE = no money movement at all. Do not enable without licensed-partner approval. */
  liveFunds: boolean;
  /** DEV/TEST ONLY: return verification/reset tokens in API responses (production emails/SMS them instead). */
  exposeDevTokens?: boolean;
  providerTimeoutMs: number; reconcileMaxAttempts: number; reconcileMinAgeMs: number;
  accessTtlSec: number; refreshTtlSec: number;
  referral: { rewardKobo: number; minRedeemKobo: number; expiryDays: number; monthlyCap: number; minQualifyingSpendKobo: number };
}
export const DEFAULT_CONFIG: Omit<Config, 'jwtSecret'> = {
  env: 'development', liveFunds: false, providerTimeoutMs: 10_000, reconcileMaxAttempts: 5, reconcileMinAgeMs: 20_000, accessTtlSec: 900, refreshTtlSec: 30 * 86400,
  referral: { rewardKobo: naira(100), minRedeemKobo: naira(1000), expiryDays: 30, monthlyCap: 10, minQualifyingSpendKobo: naira(2000) },
};
/** Admin-editable runtime settings (stored in the DB). Tier limits are PLACEHOLDERS carried from the old UI — confirm with your compliance partner. */
export interface Settings { referralEnabled: boolean; referral: Config['referral']; moneyMovementEnabled: boolean; limits: Record<string, { dailyKobo: number; balanceKobo: number }>; monitoring: { largeTxKobo: number; velocityCount: number; velocityWindowMin: number } }
const DAY = 864e5;
export const ROLE_PERMS: Record<string, string[]> = {
  SUPER_ADMIN: ['*'],
  OPERATIONS: ['users:read', 'users:suspend', 'transactions:read', 'recon:run', 'referrals:read', 'providers:read', 'products:read', 'dashboard:read', 'risk:read'],
  FINANCE: ['users:read', 'transactions:read', 'ledger:read', 'refunds:read', 'refunds:execute', 'adjustments:propose', 'recon:run', 'referrals:read', 'providers:read', 'products:read', 'dashboard:read', 'payments:resolve', 'deposits:resolve'],
  SUPPORT: ['users:read', 'transactions:read', 'refunds:read', 'dashboard:read'],
  COMPLIANCE: ['users:read', 'users:suspend', 'transactions:read', 'risk:read', 'risk:resolve', 'kyc:read', 'dashboard:read', 'referrals:read', 'audit:read'],
};
export const normPhone = (v: unknown) => { let d = String(v ?? '').replace(/\D/g, ''); if (d.startsWith('234') && d.length === 13) d = '0' + d.slice(3); return d; };
const DUMMY_HASH = hashPassword('waya-dummy-password');

export class Waya {
  db: Db; cfg: Config; gateway: PaymentGateway; providers: ProviderSource; ints: IntegrationService | null; messenger: Messenger | null; kycProvider: KycProvider; now: () => number; seedCatalog: boolean;
  constructor(o: { cfg: Config; gateway: PaymentGateway; providers: ProviderSource; db: Db; ints?: IntegrationService; messenger?: Messenger; kyc?: KycProvider; now?: () => number; seedCatalog?: boolean }) {
    this.cfg = o.cfg; this.gateway = o.gateway; this.providers = o.providers; this.db = o.db; this.ints = o.ints ?? null; this.messenger = o.messenger ?? null;
    this.kycProvider = o.kyc ?? new UnavailableKyc(); this.now = o.now ?? Date.now; this.seedCatalog = o.seedCatalog ?? false;
  }
  static async create(o: ConstructorParameters<typeof Waya>[0]) { const w = new Waya(o); await w.init(); return w; }
  async init() {
    await this.db.tx(async r => {
      await r.ledger.ensureAccount(acct.clearing, 'asset'); await r.ledger.ensureAccount(acct.providers, 'liability'); await r.ledger.ensureAccount(acct.promo, 'expense');
      await r.ledger.ensureAccount(acct.adjust, 'expense'); await r.ledger.ensureAccount(acct.revenue, 'revenue');
      if (!(await r.settings.get('main'))) await r.settings.insert({ id: 'main', referralEnabled: false });          // a concurrent first start hits UNIQUE_VIOLATION → the transaction is retried and sees the row
      if (this.seedCatalog) for (const p of SEED_PRODUCTS) if (!(await r.products.get(p.code))) await r.products.insert({ id: p.code, ...p, meta: {}, active: true, approved: true });
    });
  }

  // ---------- helpers ----------
  async settings(r: Repo): Promise<Settings> {
    const s: any = (await r.settings.get('main')) ?? {};
    return { referralEnabled: !!s.referralEnabled, referral: { ...this.cfg.referral, ...(s.referral ?? {}) }, moneyMovementEnabled: s.moneyMovementEnabled !== false,
      limits: { '1': { dailyKobo: naira(50_000), balanceKobo: naira(300_000) }, '2': { dailyKobo: naira(200_000), balanceKobo: naira(2_000_000) }, '3': { dailyKobo: naira(5_000_000), balanceKobo: naira(10_000_000) }, ...(s.limits ?? {}) },
      monitoring: { largeTxKobo: naira(500_000), velocityCount: 10, velocityWindowMin: 10, ...(s.monitoring ?? {}) } };
  }
  async notify(r: Repo, userId: string, type: string, title: string, body: string) { await r.notifications.insert({ id: id('ntf'), userId, type, title, body, read: false, at: this.now() }); }
  async audit(r: Repo, actor: string, action: string, target: string, detail: Record<string, unknown> = {}, outcome = 'OK') { await r.audit.insert({ id: id('aud'), actor, action, target, detail, outcome, at: this.now() }); }
  private async enqueue(r: Repo, m: { channel: 'email' | 'sms'; to: string; subject?: string; text: string }) { await r.outbox.insert({ id: id('msg'), ...m, status: 'PENDING', attempts: 0, at: this.now(), nextAt: this.now() }); }
  private async idem(r: Repo, userId: string, scope: string, key: string | undefined, req: unknown) {
    if (!key || key.length < 8) throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header (min 8 chars) is required', 400);
    const k = `${userId}:${scope}:${key}`, hash = sha256(JSON.stringify(req)), e = await r.idem.get(k);
    if (e && e.hash !== hash) throw new AppError('IDEMPOTENCY_CONFLICT', 'Idempotency-Key reused with a different request', 422);
    return { k, hash, existing: e ?? null };
  }
  private async saveIdem(r: Repo, i: { k: string; hash: string }, kind: string, resourceId: string) { await r.idem.insert({ id: i.k, hash: i.hash, kind, resourceId, createdAt: this.now() }); }
  async activeUser(r: Repo, userId: string) {
    const u = await r.users.get(userId);
    if (!u) throw new AppError('NOT_FOUND', 'user not found', 404);
    if (u.status !== 'active') throw new AppError('ACCOUNT_RESTRICTED', 'account is restricted', 403);
    return u;
  }
  private async requireLive(r: Repo) {
    if (!this.cfg.liveFunds || !(await this.settings(r)).moneyMovementEnabled) throw new AppError('FEATURE_DISABLED', 'Money movement is disabled until licensed-partner and regulatory approval is configured', 503);
  }
  /** Dev/test credentials must never move real money, and live credentials must never be used outside production. */
  private assertEnvSafe(env: 'SANDBOX' | 'LIVE') {
    if (this.cfg.env === 'production' && this.cfg.liveFunds && env === 'SANDBOX') throw new AppError('SANDBOX_IN_PRODUCTION', 'This service is running in test mode and cannot be used while live money movement is enabled', 503);
    if (this.cfg.env !== 'production' && env === 'LIVE') throw new AppError('LIVE_IN_NON_PRODUCTION', 'Live credentials are not allowed outside production', 503);
  }
  publicUser(u: any) { return { id: u.id, fullName: u.fullName, username: u.username, email: u.email, phone: u.phone, emailVerified: !!u.emailVerified, phoneVerified: !!u.phoneVerified, kycTier: u.kycTier ?? 1, status: u.status, referralCode: u.referralCode }; }
  private lagosDayStart() { const t = this.now() + 3600_000; return t - (t % DAY) - 3600_000; }
  private async outflowToday(r: Repo, userId: string) {
    const since = this.lagosDayStart();
    const [t] = await r.transfers.agg({ sum: 'amountKobo', where: { senderId: userId, at: { gte: since } } });
    const [p] = await r.payments.agg({ sum: 'amountKobo', where: { payerId: userId, createdAt: { gte: since }, status: { in: ['PROCESSING', 'PENDING', 'SUCCESS'] } } });
    return (t?.sum ?? 0) + (p?.sum ?? 0);
  }
  private async checkDailyLimit(r: Repo, u: any, amount: number, st: Settings) {
    const lim = st.limits[String(u.kycTier ?? 1)] ?? st.limits['1'];
    if ((await this.outflowToday(r, u.id)) + amount > lim.dailyKobo) throw new AppError('LIMIT_EXCEEDED', 'This would exceed your daily spending limit. Verify your identity to raise it.', 422);
  }
  /** Transaction monitoring: flags for human review, never auto-blocks. */
  private async monitor(r: Repo, st: Settings, userId: string, type: string, amountKobo: number, ref: string) {
    const m = st.monitoring, flag = async (t: string, detail: Record<string, unknown>) => { await r.risk.insert({ id: id('rsk'), userId, type: t, status: 'OPEN', detail, at: this.now() }); };
    if (amountKobo >= m.largeTxKobo) await flag('LARGE_TX', { type, amountKobo, ref });
    const since = this.now() - m.velocityWindowMin * 60_000;
    const n = (await r.transfers.count({ senderId: userId, at: { gte: since } })) + (await r.payments.count({ payerId: userId, createdAt: { gte: since } }));
    if (n >= m.velocityCount && !(await r.risk.one({ userId, type: 'VELOCITY', status: 'OPEN', at: { gte: since } }))) await flag('VELOCITY', { count: n, windowMin: m.velocityWindowMin });
  }
  async flushOutbox(limit = 25) {
    if (!this.messenger) return 0; let sent = 0;
    const due = await this.db.tx(r => r.outbox.find({ status: 'PENDING', nextAt: { lte: this.now() } }, { order: 'at', limit }));
    for (const m of due) {
      let err: string | null = null; try { await this.messenger.send(m); } catch (e) { err = (e as Error).message.slice(0, 120); }
      await this.db.tx(async r => { const x = await r.outbox.lock(m.id); if (!x || x.status !== 'PENDING') return;
        if (!err) { x.status = 'SENT'; x.text = '[sent]'; x.sentAt = this.now(); sent++; } else { x.attempts++; x.lastError = err; x.nextAt = this.now() + Math.min(3600_000, 30_000 * 2 ** x.attempts); if (x.attempts >= 8) x.status = 'FAILED'; }
        await r.outbox.put(x); });
    }
    return sent;
  }
  private kick() { if (this.messenger) setImmediate(() => { this.flushOutbox().catch(() => {}); }); }

  // ---------- auth & accounts ----------
  async register(i: { fullName: string; username: string; email: string; phone: string; password: string; referralCode?: string }, ctx: { ipHash?: string } = {}) {
    const username = String(i.username ?? '').replace(/^@/, '').toLowerCase(), email = String(i.email ?? '').trim().toLowerCase(), phone = normPhone(i.phone);
    if (!/^\w{3,15}$/.test(username)) throw new AppError('INVALID_USERNAME', 'Username: 3–15 letters, numbers or _', 400);
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 120) throw new AppError('INVALID_EMAIL', 'Enter a valid email address', 400);
    if (!/^0[789][01]\d{8}$/.test(phone)) throw new AppError('INVALID_PHONE', 'Enter an 11-digit Nigerian phone number', 400);
    if (String(i.fullName ?? '').trim().split(/\s+/).length < 2 || !/^[\p{L}\p{M}' .-]{3,80}$/u.test(String(i.fullName).trim())) throw new AppError('INVALID_NAME', 'Enter your first and last name (letters only)', 400);
    if (typeof i.password !== 'string' || i.password.length < 8 || i.password.length > 128) throw new AppError('WEAK_PASSWORD', 'Password must be at least 8 characters', 400);
    const passwordHash = hashPassword(i.password), fullName = i.fullName.trim();
    const out = await this.db.tx(async r => {
      if (await r.users.one({ username })) throw new AppError('USERNAME_TAKEN', 'Username already taken', 409);
      if (await r.users.one({ email })) throw new AppError('EMAIL_TAKEN', 'Email already registered', 409);
      if (await r.users.one({ phone })) throw new AppError('PHONE_TAKEN', 'Phone already registered', 409);
      const uid = id('usr'), now = this.now();
      const u = { id: uid, fullName, nameLower: fullName.toLowerCase(), username, email, phone, passwordHash, status: 'active', emailVerified: false, phoneVerified: false, kycTier: 1, ipHash: ctx.ipHash ?? null,
        referralCode: (username.slice(0, 8) + randomToken(3)).toUpperCase().replace(/[^A-Z0-9]/g, ''), createdAt: now };
      await r.users.insert(u);
      await r.ledger.ensureAccount(acct.avail(uid), 'liability', true, uid); await r.ledger.ensureAccount(acct.pend(uid), 'liability', true, uid); await r.ledger.ensureAccount(acct.rewards(uid), 'liability', true, uid);
      const vt = randomToken(); await r.authTokens.insert({ id: sha256(vt), userId: uid, purpose: 'verify_email', exp: now + DAY });
      await this.enqueue(r, { channel: 'email', to: email, subject: 'Verify your Waya email', text: `Welcome to Waya, ${fullName.split(' ')[0]}!\n\nVerify your email: ${this.webUrl()}/#verify/${vt}\n\nThis link expires in 24 hours. If you didn't sign up, ignore this email.` });
      let referralApplied = false;
      if (i.referralCode) {
        const ref = await r.users.one({ referralCode: String(i.referralCode).toUpperCase() });
        if (ref && ref.id !== uid) {
          const sameIp = !!ctx.ipHash && ref.ipHash === ctx.ipHash;
          await r.referrals.insert({ id: id('ref'), referrerId: ref.id, refereeId: uid, status: sameIp ? 'FLAGGED' : 'PENDING', flag: sameIp ? 'SAME_IP' : null, createdAt: now }); referralApplied = true;
        }
      }
      await this.notify(r, uid, 'welcome', 'Welcome to Waya', 'Your account is ready.');
      return { user: this.publicUser(u), referralApplied, emailVerificationToken: this.cfg.exposeDevTokens ? vt : undefined };
    });
    this.kick(); return out;
  }
  private webUrl() { return process.env.PUBLIC_WEB_URL ?? 'https://usewaya.com'; }
  async verifyEmail(token: string) {
    return this.db.tx(async r => {
      const h = sha256(String(token)), t = await r.authTokens.lock(h);
      if (!t || t.purpose !== 'verify_email' || t.exp < this.now()) throw new AppError('INVALID_TOKEN', 'invalid or expired token', 400);
      const u = await r.users.get(t.userId); u.emailVerified = true; await r.users.put(u); await r.authTokens.delete(h);
    });
  }
  async resendVerification(userId: string) {
    const out = await this.db.tx(async r => {
      const u = await this.activeUser(r, userId); if (u.emailVerified) return { ok: true };
      const recent = (await r.authTokens.find({ userId, purpose: 'verify_email' })).some(t => t.exp - DAY > this.now() - 60_000);
      if (recent) throw new AppError('TOO_SOON', 'Please wait a minute before requesting another email', 429);
      const vt = randomToken(); await r.authTokens.insert({ id: sha256(vt), userId, purpose: 'verify_email', exp: this.now() + DAY });
      await this.enqueue(r, { channel: 'email', to: u.email, subject: 'Verify your Waya email', text: `Verify your email: ${this.webUrl()}/#verify/${vt}\n\nThis link expires in 24 hours.` });
      return { ok: true, token: this.cfg.exposeDevTokens ? vt : undefined };
    });
    this.kick(); return out;
  }
  private async issueSession(r: Repo, u: any, family = id('fam')) {
    const now = this.now(), jti = id('ses'), rt = randomToken(48);
    await r.sessions.insert({ id: jti, userId: u.id, revoked: false, family, exp: now + this.cfg.accessTtlSec * 1000 });
    await r.refreshTokens.insert({ id: sha256(rt), userId: u.id, family, used: false, revoked: false, exp: now + this.cfg.refreshTtlSec * 1000 });
    return { token: signJwt({ sub: u.id, jti, aud: 'user' }, this.cfg.jwtSecret, this.cfg.accessTtlSec, now), refreshToken: rt, expiresIn: this.cfg.accessTtlSec };
  }
  private async revokeAll(r: Repo, userId: string) {
    for (const s of await r.sessions.find({ userId, revoked: false })) { s.revoked = true; await r.sessions.put(s); }
    for (const t of await r.refreshTokens.find({ userId, revoked: false })) { t.revoked = true; await r.refreshTokens.put(t); }
  }
  private async revokeFamily(r: Repo, family: string) {
    for (const s of await r.sessions.find({ family, revoked: false })) { s.revoked = true; await r.sessions.put(s); }
    for (const t of await r.refreshTokens.find({ family, revoked: false })) { t.revoked = true; await r.refreshTokens.put(t); }
  }
  async login(identifier: string, password: string) {
    return this.db.tx(async r => {
      const key = String(identifier ?? '').trim().toLowerCase().replace(/^@/, ''), fail = await r.loginFailures.get(key);
      if (fail && fail.until > this.now()) throw new AppError('LOCKED', 'Too many attempts. Try again later.', 429);
      const u = await r.users.one({ $or: [{ username: key }, { email: key }, { phone: normPhone(key) }] });
      const ok = verifyPassword(String(password ?? ''), u ? u.passwordHash : DUMMY_HASH) && !!u;       // equal work whether or not the user exists
      if (!ok) {
        const n = (fail?.n ?? 0) + 1; await r.loginFailures.put({ id: key, n, until: n >= 5 ? this.now() + 15 * 60_000 : 0 });
        await this.audit(r, u?.id ?? `anon:${sha256(key).slice(0, 8)}`, 'auth.login_failed', key.includes('@') ? 'email' : 'id', { attempts: n }, 'DENIED');
        const e = new AppError('BAD_CREDENTIALS', 'Invalid credentials', 401); e.commit = true; throw e;
      }
      if (u.status !== 'active') throw new AppError('ACCOUNT_RESTRICTED', 'account is restricted', 403);
      await r.loginFailures.delete(key);
      return { ...(await this.issueSession(r, u)), user: this.publicUser(u) };
    });
  }
  async refresh(refreshToken: string) {
    return this.db.tx(async r => {
      const h = sha256(String(refreshToken ?? '')), t = await r.refreshTokens.lock(h);
      if (!t || t.revoked || t.exp < this.now()) throw new AppError('UNAUTHENTICATED', 'session ended', 401);
      if (t.used) { await this.revokeFamily(r, t.family); await this.audit(r, t.userId, 'auth.refresh_reuse_detected', t.family, {}, 'DENIED'); const e = new AppError('UNAUTHENTICATED', 'session ended', 401); e.commit = true; throw e; }
      const u = await this.activeUser(r, t.userId); t.used = true; await r.refreshTokens.put(t);
      return { ...(await this.issueSession(r, u, t.family)), user: this.publicUser(u) };
    });
  }
  async authenticate(token: string): Promise<string> {
    const p = verifyJwt(token, this.cfg.jwtSecret, this.now());
    return this.db.tx(async r => {
      const ses = await r.sessions.get(p.jti);
      if (p.aud !== 'user' || !ses || ses.revoked) throw new AppError('UNAUTHENTICATED', 'session ended', 401);
      await this.activeUser(r, p.sub); return p.sub as string;
    });
  }
  async logout(token: string, refreshToken?: string) {
    const p = verifyJwt(token, this.cfg.jwtSecret, this.now());
    return this.db.tx(async r => { const s = await r.sessions.get(p.jti); if (s) await this.revokeFamily(r, s.family); if (refreshToken) { const t = await r.refreshTokens.get(sha256(refreshToken)); if (t) await this.revokeFamily(r, t.family); } });
  }
  async requestPasswordReset(email: string) {
    const out = await this.db.tx(async r => {                                   // always the same response; the token is emailed, never returned (except dev/test)
      const u = await r.users.one({ email: String(email ?? '').trim().toLowerCase() }); if (!u || u.status !== 'active') return { token: null };
      if ((await r.authTokens.find({ userId: u.id, purpose: 'reset_password' })).some(t => t.exp - 3600_000 > this.now() - 60_000)) return { token: null };
      const t = randomToken(); await r.authTokens.insert({ id: sha256(t), userId: u.id, purpose: 'reset_password', exp: this.now() + 3600_000 });
      await this.enqueue(r, { channel: 'email', to: u.email, subject: 'Reset your Waya password', text: `Reset your password: ${this.webUrl()}/#reset/${t}\n\nThis link expires in 1 hour. If you didn't ask for this, ignore this email — your password is unchanged.` });
      return { token: this.cfg.exposeDevTokens ? t : null };
    });
    this.kick(); return out;
  }
  async resetPassword(token: string, newPassword: string) {
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) throw new AppError('WEAK_PASSWORD', 'Password must be at least 8 characters', 400);
    const h = hashPassword(newPassword);
    return this.db.tx(async r => {
      const k = sha256(String(token)), t = await r.authTokens.lock(k);
      if (!t || t.purpose !== 'reset_password' || t.exp < this.now()) throw new AppError('INVALID_TOKEN', 'invalid or expired token', 400);
      const u = await r.users.get(t.userId); u.passwordHash = h; await r.users.put(u); await r.authTokens.delete(k); await this.revokeAll(r, u.id);
      await this.audit(r, u.id, 'auth.password_reset', u.id);
    });
  }
  async changePassword(userId: string, current: string, next: string) {
    if (typeof next !== 'string' || next.length < 8 || next.length > 128) throw new AppError('WEAK_PASSWORD', 'Password must be at least 8 characters', 400);
    const h = hashPassword(next);
    return this.db.tx(async r => {
      const u = await this.activeUser(r, userId);
      if (!verifyPassword(String(current ?? ''), u.passwordHash)) throw new AppError('BAD_CREDENTIALS', 'Current password is incorrect', 401);
      u.passwordHash = h; await r.users.put(u); await this.revokeAll(r, userId); await this.audit(r, userId, 'auth.password_changed', userId);
      return { ...(await this.issueSession(r, u)), user: this.publicUser(u) };
    });
  }
  async requestPhoneOtp(userId: string) {
    const out = await this.db.tx(async r => {
      const u = await this.activeUser(r, userId); if (u.phoneVerified) return { ok: true };
      const prev = await r.authTokens.lock(`otp_${userId}`); if (prev && this.now() - prev.at < 60_000) throw new AppError('TOO_SOON', 'Please wait a minute before requesting another code', 429);
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      await r.authTokens.put({ id: `otp_${userId}`, userId, purpose: 'phone_otp', hash: sha256(`${userId}:${code}`), attempts: 0, at: this.now(), exp: this.now() + 10 * 60_000 });
      await this.enqueue(r, { channel: 'sms', to: u.phone, text: `Your Waya code is ${code}. It expires in 10 minutes. Never share it with anyone.` });
      return { ok: true, code: this.cfg.exposeDevTokens ? code : undefined };
    });
    this.kick(); return out;
  }
  async verifyPhoneOtp(userId: string, code: string) {
    return this.db.tx(async r => {
      const t = await r.authTokens.lock(`otp_${userId}`);
      if (!t || t.exp < this.now()) throw new AppError('INVALID_CODE', 'Code expired. Request a new one.', 400);
      const good = (() => { const a = Buffer.from(sha256(`${userId}:${String(code ?? '').trim()}`)), b = Buffer.from(t.hash); return a.length === b.length && timingSafeEqual(a, b); })();
      if (!good) { t.attempts++; if (t.attempts >= 5) await r.authTokens.delete(t.id); else await r.authTokens.put(t); const e = new AppError('INVALID_CODE', 'Incorrect code', 400); e.commit = true; throw e; }
      const u = await r.users.get(userId); u.phoneVerified = true; await r.users.put(u); await r.authTokens.delete(t.id); return { ok: true };
    });
  }
  me(userId: string) { return this.db.tx(async r => this.publicUser(await this.activeUser(r, userId))); }
  lookupUsername(requesterId: string, username: string) {
    return this.db.tx(async r => {
      await this.activeUser(r, requesterId);
      const u = await r.users.one({ username: String(username).replace(/^@/, '').toLowerCase() });
      if (!u || u.status !== 'active') throw new AppError('NOT_FOUND', 'No Waya user with that username', 404);
      return { username: u.username, displayName: u.fullName };                // nothing else is exposed
    });
  }

  // ---------- KYC (architecture only — never simulated) ----------
  kycStatus(userId: string) { return this.db.tx(async r => { const u = await this.activeUser(r, userId); const recs = await r.kyc.find({ userId }, { order: 'at', desc: true }); return { tier: u.kycTier ?? 1, records: recs.map(k => ({ kind: k.kind, status: k.status, last4: k.last4, at: k.at })) }; }); }
  async submitKyc(userId: string, i: { kind: 'BVN' | 'NIN'; number: string }) {
    if (!['BVN', 'NIN'].includes(i.kind) || !/^\d{11}$/.test(String(i.number ?? ''))) throw new AppError('INVALID_ID', `${i.kind ?? 'ID'} must be 11 digits`, 400);
    const u = await this.db.tx(r => this.activeUser(r, userId));
    const res = await this.kycProvider.verify({ userId, kind: i.kind, number: i.number, fullName: u.fullName });   // throws KYC_UNAVAILABLE until a partner adapter exists
    return this.db.tx(async r => {
      await r.kyc.insert({ id: id('kyc'), userId, kind: i.kind, status: res.status, providerRef: res.providerRef ?? null, nameMatch: res.nameMatch ?? null, last4: i.number.slice(-4), numberHash: sha256(`${i.kind}:${i.number}`), at: this.now() });  // the raw number is never stored
      if (res.status === 'VERIFIED' && res.nameMatch !== false) { const x = await r.users.get(userId); x.kycTier = Math.max(x.kycTier ?? 1, i.kind === 'BVN' ? 2 : 2); await r.users.put(x); }
      await this.audit(r, userId, 'kyc.submit', i.kind, { status: res.status }); return { status: res.status };
    });
  }

  // ---------- wallet ----------
  wallet(userId: string) {
    return this.db.tx(async r => { const a = await r.ledger.account(acct.avail(userId)), p = await r.ledger.account(acct.pend(userId)), w = await r.ledger.account(acct.rewards(userId));
      if (!a || !p || !w) throw new AppError('NOT_FOUND', 'wallet not found', 404); return { availableKobo: a.balance, pendingKobo: p.balance, rewardsKobo: w.balance }; });
  }

  // ---------- funding (Paystack) ----------
  async initiateFunding(userId: string, amountKobo: number, key: string) {
    kobo(amountKobo); if (amountKobo < naira(100)) throw new AppError('INVALID_AMOUNT', 'Minimum funding amount is ₦100', 400);
    const env = await this.gateway.environment(); this.assertEnvSafe(env);
    const pre = await this.db.tx(async r => {
      await this.requireLive(r); const u = await this.activeUser(r, userId); await r.lockUser(userId);
      const i = await this.idem(r, userId, 'fund', key, { amountKobo });
      if (i.existing) return { replay: await r.deposits.get(i.existing.resourceId) };
      const st = await this.settings(r), lim = st.limits[String(u.kycTier ?? 1)] ?? st.limits['1'];
      const bal = (await r.ledger.account(acct.avail(userId)))!.balance + (await r.ledger.account(acct.pend(userId)))!.balance;
      if (bal + amountKobo > lim.balanceKobo) throw new AppError('LIMIT_EXCEEDED', 'This would exceed the maximum wallet balance for your account level.', 422);
      const d = { id: id('dep'), reference: `WYD-${id('r')}`, userId, amountKobo, status: 'PENDING', createdAt: this.now(), environment: env, authorizationUrl: '', gatewayLog: [] as unknown[] };
      await r.deposits.insert(d); await this.saveIdem(r, i, 'deposit', d.id);
      return { fresh: d, email: u.email };
    });
    if (pre.replay) return pre.replay;
    let g; try { g = await this.gateway.initialize({ reference: pre.fresh!.reference, amountKobo, email: pre.email! }); }
    catch (e) { await this.db.tx(async r => { const d = await r.deposits.lock(pre.fresh!.id); d.status = 'FAILED'; d.failReason = 'INIT_FAILED'; await r.deposits.put(d); }); throw e; }
    return this.db.tx(async r => { const d = await r.deposits.lock(pre.fresh!.id); d.authorizationUrl = g.authorizationUrl; d.gatewayLog.push({ op: 'initialize', at: this.now() }); await r.deposits.put(d); return d; });
  }
  /** Credit only after SERVER-SIDE verification with the gateway. A frontend redirect never credits anything. */
  async verifyFunding(reference: string): Promise<any> { return (await this.verifyFundingDetailed(reference)).deposit; }
  async verifyFundingDetailed(reference: string): Promise<{ deposit: any; verified: boolean }> {
    const d0 = await this.db.tx(r => r.deposits.one({ reference }));
    if (!d0) throw new AppError('NOT_FOUND', 'unknown payment reference', 404);
    let v: Awaited<ReturnType<PaymentGateway['verify']>>; try { v = await this.gateway.verify(reference); } catch { return { deposit: d0, verified: false }; }   // gateway down: change nothing
    const deposit = await this.db.tx(async r => {
      const d = await r.deposits.lock(d0.id); d.gatewayLog.push({ op: 'verify', status: v.status, amountKobo: v.amountKobo, at: this.now() }); if (d.gatewayLog.length > 20) d.gatewayLog.shift();
      if (d.status === 'SUCCESS' || d.status === 'REVERSED') { await r.deposits.put(d); return d; }
      if (v.status === 'success') {
        if (v.amountKobo !== d.amountKobo || (v.currency && v.currency !== 'NGN')) { d.status = 'AMOUNT_MISMATCH'; d.gatewayAmountKobo = v.amountKobo; await this.audit(r, 'system', 'deposit.amount_mismatch', d.id, { expected: d.amountKobo, got: v.amountKobo, currency: v.currency }, 'FLAGGED'); }
        else {
          await r.lockUser(d.userId);
          await r.ledger.post({ ref: `deposit:${d.id}`, kind: 'deposit', entries: [{ account: acct.clearing, side: 'D', amount: d.amountKobo }, { account: acct.avail(d.userId), side: 'C', amount: d.amountKobo }], meta: { reference } }, this.now());
          d.status = 'SUCCESS'; d.creditedAt = this.now(); await this.notify(r, d.userId, 'deposit', 'Wallet funded', 'Your wallet was credited.');
        }
      } else if (v.status === 'failed') d.status = 'FAILED';
      else if (v.status === 'abandoned' && this.now() - d.createdAt > DAY) d.status = 'ABANDONED';       // 'pending' / young 'abandoned' stay pending — never guessed
      await r.deposits.put(d); return d;
    });
    return { deposit, verified: true };
  }
  async handleWebhook(rawBody: string, signature: string | undefined) {
    if (!(await this.gateway.verifyWebhookSignature(rawBody, signature))) throw new AppError('BAD_SIGNATURE', 'invalid signature', 401);
    let ev: any; try { ev = JSON.parse(rawBody); } catch { throw new AppError('BAD_JSON', 'invalid JSON', 400); }
    if (ev.event !== 'charge.success' || !ev.data?.reference) return { ignored: true };
    const eventKey = `paystack:${ev.event}:${ev.data.id ?? ev.data.reference}`;
    const go = await this.db.tx(async r => { const e = await r.webhookEvents.lock(eventKey); if (e?.status === 'PROCESSED') return false; if (!e) await r.webhookEvents.insert({ id: eventKey, provider: 'paystack', status: 'RECEIVED', receivedAt: this.now(), reference: ev.data.reference }); return true; });
    if (!go) return { duplicate: true };
    const { deposit, verified } = await this.verifyFundingDetailed(String(ev.data.reference));    // trust the gateway API, not the webhook body
    if (!verified) throw new AppError('GATEWAY_UNAVAILABLE', 'could not verify yet — retry', 502);   // non-2xx makes Paystack redeliver
    await this.db.tx(async r => { const e = await r.webhookEvents.lock(eventKey); if (e) { e.status = 'PROCESSED'; e.processedAt = this.now(); await r.webhookEvents.put(e); } });
    return { status: deposit.status };
  }

  // ---------- internal transfers (Waya balance only — never to a bank) ----------
  async transfer(senderId: string, r0: { toUsername: string; amountKobo: number; narration?: string }, key: string) {
    kobo(r0.amountKobo);
    return this.db.tx(async r => {
      await this.requireLive(r); const sender = await this.activeUser(r, senderId); await r.lockUser(senderId);
      const to = String(r0.toUsername ?? '').replace(/^@/, '').toLowerCase();
      const i = await this.idem(r, senderId, 'transfer', key, { to, a: r0.amountKobo, n: r0.narration ?? '' });
      if (i.existing) return (await r.transfers.get(i.existing.resourceId))!;
      const rec = await r.users.one({ username: to });
      if (!rec || rec.status !== 'active') throw new AppError('NOT_FOUND', 'Recipient not found', 404);
      if (rec.id === senderId) throw new AppError('SELF_TRANSFER', 'You cannot send money to yourself', 400);
      const st = await this.settings(r); await this.checkDailyLimit(r, sender, r0.amountKobo, st);
      const t = { id: id('trf'), reference: `WYT-${id('r')}`, senderId, recipientId: rec.id, amountKobo: r0.amountKobo, narration: String(r0.narration ?? '').slice(0, 100), status: 'SUCCESS', at: this.now() };
      await r.ledger.post({ ref: `transfer:${t.id}`, kind: 'transfer', entries: [{ account: acct.avail(senderId), side: 'D', amount: t.amountKobo }, { account: acct.avail(rec.id), side: 'C', amount: t.amountKobo }], meta: { reference: t.reference } }, this.now());
      await r.transfers.insert(t); await this.saveIdem(r, i, 'transfer', t.id);
      await this.notify(r, senderId, 'transfer_out', 'Money sent', `You sent to @${rec.username}.`); await this.notify(r, rec.id, 'transfer_in', 'Money received', `You received from @${sender.username}.`);
      await this.monitor(r, st, senderId, 'transfer', t.amountKobo, t.reference);
      return t;
    });
  }

  // ---------- bill payments ----------
  async catalog(category?: Category) {
    const rows = await this.db.tx(r => r.products.find({ active: true, approved: true, ...(category ? { category } : {}) }, { order: 'id' }));
    const avail = new Map<string, boolean>(); const out = [];
    for (const p of rows) { if (!avail.has(p.category)) avail.set(p.category, await this.providers.available(p.category)); if (avail.get(p.category)) out.push({ code: p.code, category: p.category, providerCode: p.providerCode, name: p.name, amountKobo: p.amountKobo, minKobo: p.minKobo, maxKobo: p.maxKobo }); }
    return out;
  }
  private validIdentifier(cat: Category, v: string) {
    const d = String(v ?? '').replace(/\s/g, '');
    const ok = { airtime: /^0[789][01]\d{8}$/, data: /^0[789][01]\d{8}$/, exam: /^0[789][01]\d{8}$/, electricity: /^\d{11,13}$/, cable: /^\d{10,11}$/, betting: /^[A-Za-z0-9-]{4,20}$/ }[cat].test(d);
    if (!ok) throw new AppError('INVALID_BENEFICIARY', `Invalid ${cat} identifier`, 400);
    return d;
  }
  async validateBeneficiary(productCode: string, identifier: string, meterType?: 'prepaid' | 'postpaid') {
    const p = await this.db.tx(r => r.products.get(productCode)); if (!p) throw new AppError('NOT_FOUND', 'unknown product', 404);
    const ident = this.validIdentifier(p.category, identifier);
    const prov = await this.providers.pick(p.category);
    return prov.validateCustomer({ category: p.category, providerCode: p.providerCode, identifier: ident, meterType, meta: p.meta ?? {} });
  }
  async purchase(userId: string, r0: { productCode: string; amountKobo?: number; beneficiary: { identifier: string; name?: string; meterType?: 'prepaid' | 'postpaid' }; saveBeneficiary?: boolean }, key: string) {
    const product = await this.db.tx(r => r.products.get(r0.productCode));
    if (!product || !product.active || !product.approved) throw new AppError('NOT_FOUND', 'Product unavailable', 404);
    const cat = product.category as Category, provider = await this.providers.pick(cat), env = await provider.environment(); this.assertEnvSafe(env);
    const phase1 = await this.db.tx(async r => {
      await this.requireLive(r); const user = await this.activeUser(r, userId); await r.lockUser(userId);
      const i = await this.idem(r, userId, 'bill', key, r0);
      if (i.existing) return { replay: i.existing.resourceId };
      const ident = this.validIdentifier(cat, r0.beneficiary?.identifier);
      if (cat === 'electricity' && !['prepaid', 'postpaid'].includes(r0.beneficiary.meterType ?? '')) throw new AppError('INVALID_BENEFICIARY', 'meterType (prepaid|postpaid) is required', 400);
      let amount: number;
      if (product.amountKobo) { amount = product.amountKobo; if (r0.amountKobo !== undefined && r0.amountKobo !== amount) throw new AppError('INVALID_AMOUNT', 'amount does not match product price', 400); }
      else { amount = kobo(r0.amountKobo); if (amount < product.minKobo || amount > product.maxKobo) throw new AppError('INVALID_AMOUNT', 'amount outside allowed range for this product', 400); }
      const st = await this.settings(r); await this.checkDailyLimit(r, user, amount, st);
      const pay = { id: id('bil'), reference: `WYP-${id('r')}`, payerId: userId, category: cat, productCode: product.code, providerCode: product.providerCode, providerId: provider.id, meta: product.meta ?? {}, amountKobo: amount,
        beneficiary: { identifier: ident, name: r0.beneficiary.name ?? null, meterType: r0.beneficiary.meterType ?? null }, contactPhone: user.phone, status: 'PROCESSING', attempts: 0, needsReview: false,
        referralEligible: cat !== 'betting', createdAt: this.now(), token: null as string | null, environment: env, commissionKobo: 0 };
      await r.ledger.post({ ref: `hold:${pay.id}`, kind: 'hold', entries: [{ account: acct.avail(userId), side: 'D', amount }, { account: acct.pend(userId), side: 'C', amount }] }, this.now());
      await r.payments.insert(pay); await this.saveIdem(r, i, 'bill', pay.id);
      if (r0.saveBeneficiary && !(await r.beneficiaries.one({ userId, productCode: product.code, identifier: ident }))) await r.beneficiaries.insert({ id: id('ben'), userId, productCode: product.code, category: cat, providerCode: product.providerCode, identifier: ident, name: r0.beneficiary.name ?? null, meterType: r0.beneficiary.meterType ?? null });
      await this.monitor(r, st, userId, 'bill', amount, pay.reference);
      return { fresh: pay };
    });
    if (phase1.replay) return this.db.tx(r => r.payments.get(phase1.replay!));
    const pay = phase1.fresh!; let result: ProviderResult;
    try {
      result = await this.withTimeout(provider.purchase({ reference: pay.reference, createdAt: pay.createdAt, category: cat, providerCode: pay.providerCode, productCode: pay.productCode, meta: pay.meta, amountKobo: pay.amountKobo, identifier: pay.beneficiary.identifier, meterType: pay.beneficiary.meterType ?? undefined, contactPhone: pay.contactPhone }));
    } catch (e) { result = { status: 'pending', message: `unconfirmed: ${(e as Error).message}` }; }     // timeouts/errors are NEVER treated as failure
    return this.applyProviderResult(pay.id, result, 'purchase');
  }
  private withTimeout<T>(p: Promise<T>): Promise<T> {
    return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('provider timeout')), this.cfg.providerTimeoutMs); p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); }); });
  }
  async applyProviderResult(paymentId: string, res: ProviderResult, op: string) {
    return this.db.tx(async r => {
      const p = await r.payments.lock(paymentId); if (!p) throw new AppError('NOT_FOUND', 'payment not found', 404);
      await r.providerTxs.insert({ id: id('ptx'), paymentId, providerId: p.providerId, reference: p.reference, op, response: { status: res.status, providerRef: res.providerRef ?? null, message: res.message ?? null, commissionKobo: res.commissionKobo ?? null, raw: res.raw ?? null }, at: this.now() });
      if (!['PROCESSING', 'PENDING'].includes(p.status)) return p;                    // already terminal: idempotent
      if (res.status === 'success') {
        const comm = res.commissionKobo && res.commissionKobo > 0 && res.commissionKobo < p.amountKobo ? res.commissionKobo : 0;
        await r.ledger.post({ ref: `settle:${p.id}`, kind: 'settle', entries: [{ account: acct.pend(p.payerId), side: 'D', amount: p.amountKobo }, { account: acct.providers, side: 'C', amount: p.amountKobo - comm }, ...(comm ? [{ account: acct.revenue, side: 'C' as const, amount: comm }] : [])] }, this.now());
        p.status = 'SUCCESS'; p.token = res.token ?? null; p.providerRef = res.providerRef; p.commissionKobo = comm; p.completedAt = this.now();
        await this.notify(r, p.payerId, 'bill_success', 'Payment successful', `${p.productCode} for ${p.beneficiary.identifier}`);
        await this.maybeQualifyReferral(r, p);
      } else if (res.status === 'failed') {
        await r.ledger.post({ ref: `release:${p.id}`, kind: 'release', entries: [{ account: acct.pend(p.payerId), side: 'D', amount: p.amountKobo }, { account: acct.avail(p.payerId), side: 'C', amount: p.amountKobo }] }, this.now());
        p.status = 'FAILED'; p.completedAt = this.now(); await this.notify(r, p.payerId, 'bill_failed', 'Payment failed', 'Your money was returned to your wallet.');
      } else { p.status = 'PENDING'; p.lastMessage = res.message; }                    // hold stays in place
      await r.payments.put(p); return p;
    });
  }
  /** Re-query providers for unresolved payments and the gateway for unresolved deposits. Never fails a payment on uncertainty. */
  async reconcile() {
    const out = { resolved: 0, stillPending: 0, flagged: 0, deposits: 0 };
    const cutoff = this.now() - this.cfg.reconcileMinAgeMs;
    const pend = await this.db.tx(r => r.payments.find({ status: { in: ['PENDING', 'PROCESSING'] }, createdAt: { lte: cutoff } }, { order: 'createdAt', limit: 200 }));
    for (const p of pend) {
      let rs: ProviderResult; try { rs = await this.withTimeout((await this.providers.get(p.providerId)).query({ reference: p.reference, createdAt: p.createdAt })); } catch { rs = { status: 'pending', message: 'query failed' }; }
      const after = await this.applyProviderResult(p.id, rs, 'requery');
      if (after.status === 'PENDING' || after.status === 'PROCESSING') {
        await this.db.tx(async r => { const x = await r.payments.lock(p.id); if (!['PENDING', 'PROCESSING'].includes(x.status)) return; x.attempts++; x.lastCheckedAt = this.now();
          if (x.attempts >= this.cfg.reconcileMaxAttempts && !x.needsReview) { x.needsReview = true; await this.audit(r, 'system', 'payment.needs_review', x.id); out.flagged++; } await r.payments.put(x); });
        out.stillPending++;
      } else out.resolved++;
    }
    for (const d of await this.db.tx(r => r.deposits.find({ status: 'PENDING', createdAt: { lte: cutoff } }, { order: 'createdAt', limit: 200 }))) { await this.verifyFunding(d.reference); out.deposits++; }
    return out;
  }
  /** Provider callbacks are only a HINT to look sooner: the authoritative answer always comes from our own requery. */
  async providerHint(providerId: string, requestId: string) {
    const p = await this.db.tx(r => r.payments.find({ providerId, status: { in: ['PENDING', 'PROCESSING'] } }, { limit: 500 }));
    const hit = p.find(x => requestId.endsWith(x.reference.replace(/[^A-Za-z0-9]/g, '')));
    if (!hit) return { matched: false };
    const rs = await this.withTimeout((await this.providers.get(providerId)).query({ reference: hit.reference, createdAt: hit.createdAt })).catch((): ProviderResult => ({ status: 'pending' }));
    return { matched: true, status: (await this.applyProviderResult(hit.id, rs, 'callback-requery')).status };
  }
  receipt(userId: string, paymentId: string) {
    return this.db.tx(async r => { const p = await r.payments.get(paymentId); if (!p || p.payerId !== userId) throw new AppError('NOT_FOUND', 'receipt not found', 404);
      return { reference: p.reference, status: p.status, product: p.productCode, amountKobo: p.amountKobo, beneficiary: p.beneficiary, token: p.token, environment: p.environment, at: p.createdAt }; });
  }
  listBeneficiaries(userId: string) { return this.db.tx(r => r.beneficiaries.find({ userId }, { limit: 100 })); }
  deleteBeneficiary(userId: string, benId: string) { return this.db.tx(async r => { const b = await r.beneficiaries.get(benId); if (!b || b.userId !== userId) throw new AppError('NOT_FOUND', 'not found', 404); await r.beneficiaries.delete(benId); }); }
  history(userId: string) {
    return this.db.tx(async r => {
      const rows: any[] = [], names = new Map<string, string>(), uname = async (u: string) => { if (!names.has(u)) names.set(u, (await r.users.get(u))?.username); return names.get(u); };
      for (const d of await r.deposits.find({ userId }, { order: 'createdAt', desc: true, limit: 100 })) rows.push({ type: 'deposit', id: d.id, reference: d.reference, amountKobo: d.amountKobo, status: d.status, at: d.createdAt });
      for (const t of [...await r.transfers.find({ senderId: userId }, { order: 'at', desc: true, limit: 100 }), ...await r.transfers.find({ recipientId: userId }, { order: 'at', desc: true, limit: 100 })]) { const out = t.senderId === userId; rows.push({ type: out ? 'transfer_out' : 'transfer_in', id: t.id, reference: t.reference, amountKobo: t.amountKobo, status: t.status, at: t.at, counterparty: await uname(out ? t.recipientId : t.senderId), narration: t.narration }); }
      for (const p of await r.payments.find({ payerId: userId }, { order: 'createdAt', desc: true, limit: 200 })) rows.push({ type: 'bill', id: p.id, reference: p.reference, amountKobo: p.amountKobo, status: p.status, at: p.createdAt, category: p.category, providerCode: p.providerCode, identifier: p.beneficiary.identifier, token: p.token, environment: p.environment });
      return rows.sort((a, b) => b.at - a.at);
    });
  }
  notifications(userId: string) { return this.db.tx(r => r.notifications.find({ userId }, { order: 'at', desc: true, limit: 100 })); }
  async requestRefund(userId: string, paymentId: string, reason: string) {
    if (!reason || String(reason).trim().length < 5) throw new AppError('REASON_REQUIRED', 'Please tell us what went wrong', 400);
    return this.db.tx(async r => {
      const p = await r.payments.get(paymentId); if (!p || p.payerId !== userId) throw new AppError('NOT_FOUND', 'payment not found', 404);
      if (p.status !== 'SUCCESS') throw new AppError('INVALID_STATE', 'Only completed payments can be queried for a refund', 409);
      if (this.now() - p.createdAt > 30 * DAY) throw new AppError('TOO_OLD', 'Refund requests must be made within 30 days', 409);
      if (await r.refundRequests.one({ paymentId })) throw new AppError('REFUND_ALREADY_REQUESTED', 'A refund request already exists for this payment', 409);
      const rq = { id: id('rfq'), paymentId, userId, reason: String(reason).trim().slice(0, 500), status: 'PENDING', at: this.now() };
      await r.refundRequests.insert(rq); await this.notify(r, userId, 'refund_request', 'Refund request received', 'We will review it and update you.'); return rq;
    });
  }

  // ---------- referrals & rewards ----------
  private async maybeQualifyReferral(r: Repo, p: any) {
    const st = await this.settings(r); if (!st.referralEnabled || !p.referralEligible || p.category === 'betting') return;
    const ref = await r.referrals.one({ refereeId: p.payerId }), c = st.referral;
    if (!ref || ref.status !== 'PENDING' || ref.referrerId === p.payerId || p.amountKobo < c.minQualifyingSpendKobo) return;
    const month = new Date(this.now()).toISOString().slice(0, 7);
    if ((await r.rewards.count({ userId: ref.referrerId, month })) >= c.monthlyCap) { ref.status = 'CAPPED'; await r.referrals.put(ref); return; }
    const rw = { id: id('rwd'), referralId: ref.id, userId: ref.referrerId, amountKobo: c.rewardKobo, status: 'AVAILABLE', month, paymentId: p.id, expiresAt: this.now() + c.expiryDays * DAY, createdAt: this.now() };
    await r.ledger.post({ ref: `reward:${ref.id}`, kind: 'reward', entries: [{ account: acct.promo, side: 'D', amount: rw.amountKobo }, { account: acct.rewards(rw.userId), side: 'C', amount: rw.amountKobo }] }, this.now());
    await r.rewards.insert(rw); ref.status = 'REWARDED'; await r.referrals.put(ref);
    await this.notify(r, rw.userId, 'reward', 'Referral reward earned', 'A referral reward is waiting for you.');
  }
  expireRewards() {
    return this.db.tx(async r => {
      let n = 0;
      for (const w of await r.rewards.find({ status: 'AVAILABLE', expiresAt: { lte: this.now() } }, { limit: 500 })) {
        await r.ledger.post({ ref: `expire:${w.id}`, kind: 'reward_expiry', entries: [{ account: acct.rewards(w.userId), side: 'D', amount: w.amountKobo }, { account: acct.promo, side: 'C', amount: w.amountKobo }] }, this.now());
        w.status = 'EXPIRED'; await r.rewards.put(w); n++;
      }
      return n;
    });
  }
  async redeemRewards(userId: string) {
    await this.expireRewards();
    return this.db.tx(async r => {
      await this.requireLive(r); await this.activeUser(r, userId); await r.lockUser(userId); const st = await this.settings(r);
      if (!st.referralEnabled) throw new AppError('FEATURE_DISABLED', 'Referral rewards are not active', 503);
      const av = await r.rewards.find({ userId, status: 'AVAILABLE' }), total = av.reduce((a, x) => a + x.amountKobo, 0);
      if (total < st.referral.minRedeemKobo) throw new AppError('BELOW_MINIMUM', 'Minimum redemption not reached', 422);
      await r.ledger.post({ ref: `redeem:${av.map(x => x.id).sort().join(',')}`, kind: 'reward_redeem', entries: [{ account: acct.rewards(userId), side: 'D', amount: total }, { account: acct.avail(userId), side: 'C', amount: total }] }, this.now());
      for (const x of av) { x.status = 'REDEEMED'; await r.rewards.put(x); }
      return { redeemedKobo: total };
    });
  }
  referralSummary(userId: string) {
    return this.db.tx(async r => { const u = await r.users.get(userId), rw = await r.rewards.find({ userId }, { order: 'createdAt', desc: true, limit: 100 });
      return { code: u.referralCode, referrals: await r.referrals.count({ referrerId: userId }), availableKobo: rw.filter(x => x.status === 'AVAILABLE').reduce((a, x) => a + x.amountKobo, 0), rewards: rw }; });
  }
}

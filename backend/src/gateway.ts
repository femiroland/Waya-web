// Payment gateway port, the real Paystack adapter, and a clearly-labelled SANDBOX mock (tests/dev only).
import { AppError } from './core.ts';
import { hmacSha512, safeEqualHex } from './crypto.ts';
import type { IntegrationService } from './integrations.ts';

export interface GatewayVerification { status: 'success' | 'failed' | 'pending' | 'abandoned'; amountKobo: number; currency?: string; raw: unknown }
export interface PaymentGateway {
  readonly name: string;
  environment(): Promise<'SANDBOX' | 'LIVE'>;
  initialize(r: { reference: string; amountKobo: number; email: string }): Promise<{ authorizationUrl: string; accessCode: string }>;
  verify(reference: string): Promise<GatewayVerification>;
  verifyWebhookSignature(rawBody: string, signature: string | undefined): Promise<boolean>;
  ping?(): Promise<{ ok: boolean; message: string }>;
}
export type Fetch = (url: string, init?: any) => Promise<{ status: number; ok: boolean; json(): Promise<any>; text(): Promise<string> }>;

/** Real Paystack adapter. Credentials are read from the admin-managed integration at call time. Amounts are in kobo, as Paystack expects. */
export class PaystackGateway implements PaymentGateway {
  readonly name = 'paystack'; private ints: IntegrationService; private f: Fetch; private base: string;
  constructor(ints: IntegrationService, f: Fetch = fetch as unknown as Fetch, base = 'https://api.paystack.co') { this.ints = ints; this.f = f; this.base = base; }
  async environment() { const r = await this.ints.resolve('paystack'); return r?.mode === 'live' ? 'LIVE' as const : 'SANDBOX' as const; }
  private async call(method: string, path: string, body?: unknown) {
    const c = await this.ints.require('paystack'), key = c.secrets.secretKey;
    if (!key.startsWith(c.mode === 'live' ? 'sk_live_' : 'sk_test_')) throw new AppError('INTEGRATION_MISCONFIGURED', 'Paystack key does not match the configured mode', 503);
    let res; try { res = await this.f(this.base + path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) }); }
    catch { throw new AppError('GATEWAY_UNAVAILABLE', 'Payment provider is unreachable. Try again shortly.', 502); }
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || j.status === false) { if (res.status >= 500) throw new AppError('GATEWAY_UNAVAILABLE', 'Payment provider error. Try again shortly.', 502); throw new AppError('GATEWAY_REJECTED', String(j.message ?? 'Payment provider rejected the request').slice(0, 200), res.status === 401 ? 503 : 400); }
    return { j, cfg: c };
  }
  async initialize(r: { reference: string; amountKobo: number; email: string }) {
    const { j } = await this.call('POST', '/transaction/initialize', { email: r.email, amount: r.amountKobo, reference: r.reference, currency: 'NGN', callback_url: (await this.ints.resolve('paystack'))?.config.callbackUrl || undefined });
    if (!j.data?.authorization_url) throw new AppError('GATEWAY_UNAVAILABLE', 'Payment provider returned an unexpected response', 502);
    return { authorizationUrl: String(j.data.authorization_url), accessCode: String(j.data.access_code ?? '') };
  }
  async verify(reference: string): Promise<GatewayVerification> {
    const { j } = await this.call('GET', `/transaction/verify/${encodeURIComponent(reference)}`), d = j.data ?? {};
    const s = String(d.status ?? '');
    const status: GatewayVerification['status'] = s === 'success' ? 'success' : s === 'failed' || s === 'reversed' ? 'failed' : s === 'abandoned' ? 'abandoned' : 'pending';
    return { status, amountKobo: Number.isSafeInteger(d.amount) ? d.amount : 0, currency: d.currency, raw: { id: d.id, status: s, reference: d.reference, gateway_response: d.gateway_response, channel: d.channel, paid_at: d.paid_at } };
  }
  async verifyWebhookSignature(rawBody: string, signature: string | undefined) {
    const c = await this.ints.resolve('paystack'); if (!c?.secrets.secretKey || !signature) return false;
    return safeEqualHex(hmacSha512(c.secrets.secretKey, rawBody), signature);
  }
  async ping() { try { await this.call('GET', '/balance'); return { ok: true, message: 'Paystack accepted the key' }; } catch (e) { return { ok: false, message: (e as Error).message }; } }
}

/** SANDBOX MOCK — tests/development only. Never constructed in production. */
export class MockPaystack implements PaymentGateway {
  readonly name = 'paystack-SANDBOX-MOCK'; secret: string;
  constructor(secret = 'sk_test_secret') { this.secret = secret; }
  charges = new Map<string, GatewayVerification>();
  async environment() { return 'SANDBOX' as const; }
  async initialize(r: { reference: string; amountKobo: number; email: string }) {
    this.charges.set(r.reference, { status: 'pending', amountKobo: r.amountKobo, raw: { mock: true } });
    return { authorizationUrl: `https://sandbox.invalid/pay/${r.reference}`, accessCode: `mock_${r.reference}` };
  }
  async verify(reference: string): Promise<GatewayVerification> { return this.charges.get(reference) ?? { status: 'failed', amountKobo: 0, raw: { mock: true, unknown: true } }; }
  async verifyWebhookSignature(raw: string, sig: string | undefined) { return !!sig && safeEqualHex(hmacSha512(this.secret, raw), sig); }
  settle(reference: string, status: GatewayVerification['status'], amountKobo?: number) { const c = this.charges.get(reference)!; this.charges.set(reference, { ...c, status, amountKobo: amountKobo ?? c.amountKobo }); }
}

/** Picks the live adapter when Paystack is configured; falls back to the mock ONLY where mocks are allowed (never in production). */
export class GatewayRouter implements PaymentGateway {
  readonly name = 'router'; private real: PaymentGateway; private mock: PaymentGateway | null; private ints: IntegrationService;
  constructor(ints: IntegrationService, real: PaymentGateway, mock: PaymentGateway | null) { this.ints = ints; this.real = real; this.mock = mock; }
  private async active(): Promise<PaymentGateway> {
    const p = await this.ints.resolve('paystack');
    if (p?.enabled) return this.real;
    if (this.mock) return this.mock;
    throw new AppError('PAYMENTS_NOT_CONFIGURED', 'Wallet funding is not available yet.', 503);
  }
  async environment() { return (await this.active()).environment(); }
  async initialize(r: any) { return (await this.active()).initialize(r); }
  async verify(ref: string) { return (await this.active()).verify(ref); }
  async verifyWebhookSignature(raw: string, sig: string | undefined) { try { return await (await this.active()).verifyWebhookSignature(raw, sig); } catch { return false; } }
  async ping() { const a = await this.active(); return a.ping ? a.ping() : { ok: true, message: 'ok' }; }
}

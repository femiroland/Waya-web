// Utility-provider port + routing. Real adapters live in ./adapters; the mock below is for tests/dev ONLY.
import { AppError } from './core.ts';
import { CATEGORIES, type Category, type IntegrationService } from './integrations.ts';
export type { Category };
export { CATEGORIES };

export interface ProviderResult { status: 'success' | 'failed' | 'pending'; providerRef?: string; token?: string; message?: string; commissionKobo?: number; raw?: unknown }
export interface PurchaseReq { reference: string; createdAt: number; category: Category; providerCode: string; productCode: string; meta: Record<string, any>; amountKobo: number; identifier: string; meterType?: 'prepaid' | 'postpaid'; contactPhone: string }
export interface ProductSeed { code: string; category: Category; providerCode: string; name: string; amountKobo: number | null; minKobo: number; maxKobo: number; meta: Record<string, any> }
export interface UtilityProvider {
  readonly id: string; readonly name: string;
  environment(): Promise<'SANDBOX' | 'LIVE'>;
  supports(): Promise<Category[]>;
  validateCustomer(r: { category: Category; providerCode: string; identifier: string; meterType?: string; meta?: Record<string, any> }): Promise<{ valid: boolean; customerName?: string; minKobo?: number }>;
  /** MUST be idempotent on r.reference (the provider dedupes) — it may be called again after an ambiguous outcome. */
  purchase(r: PurchaseReq): Promise<ProviderResult>;
  /** Authoritative status lookup used by reconciliation. Must never invent a failure. */
  query(r: { reference: string; createdAt: number }): Promise<ProviderResult>;
  listProducts?(category: Category): Promise<ProductSeed[]>;
  ping?(): Promise<{ ok: boolean; message: string; balanceKobo?: number }>;
}

export interface ProviderSource {
  /** Highest-priority enabled provider that supports the category. Throws 503 CATEGORY_UNAVAILABLE if none. */
  pick(category: Category): Promise<UtilityProvider>;
  get(id: string): Promise<UtilityProvider>;
  available(category: Category): Promise<boolean>;
  all(): Promise<UtilityProvider[]>;
}

/** Fixed provider set (tests, local development). */
export class StaticProviders implements ProviderSource {
  private m: Record<string, UtilityProvider>;
  constructor(m: Partial<Record<Category, UtilityProvider>> | UtilityProvider) { this.m = ('purchase' in m ? Object.fromEntries(CATEGORIES.map(c => [c, m as UtilityProvider])) : m) as Record<string, UtilityProvider>; }
  async pick(c: Category) { const p = this.m[c]; if (!p) throw new AppError('CATEGORY_UNAVAILABLE', `${c} is not available right now`, 503); return p; }
  async get(id: string) { const p = Object.values(this.m).find(x => x.id === id); if (!p) throw new AppError('NOT_FOUND', 'unknown provider', 404); return p; }
  async available(c: Category) { return !!this.m[c]; }
  async all() { return [...new Set(Object.values(this.m))]; }
}

/** Production routing: integrations enabled in the admin panel, ordered by admin-set priority. */
export class DynamicProviders implements ProviderSource {
  private ints: IntegrationService; private build: (id: string) => UtilityProvider | null; private cache = new Map<string, UtilityProvider>(); private ids: string[]; private fallback: ProviderSource | null;
  constructor(ints: IntegrationService, build: (id: string) => UtilityProvider | null, ids: string[], fallback: ProviderSource | null) { this.ints = ints; this.build = build; this.ids = ids; this.fallback = fallback; }
  private prov(id: string) { let p = this.cache.get(id); if (!p) { p = this.build(id) ?? undefined; if (p) this.cache.set(id, p); } return p; }
  private async ranked(c: Category) {
    const rows = [];
    for (const id of this.ids) { const r = await this.ints.resolve(id), p = this.prov(id); if (r?.enabled && p && r.categories.includes(c) && (await p.supports()).includes(c)) rows.push({ p, pr: r.priority }); }
    return rows.sort((a, b) => a.pr - b.pr).map(x => x.p);
  }
  async pick(c: Category) { const [p] = await this.ranked(c); if (p) return p; if (this.fallback) return this.fallback.pick(c); throw new AppError('CATEGORY_UNAVAILABLE', `${c} is not available right now`, 503); }
  async get(id: string) { const p = this.prov(id); if (p) return p; if (this.fallback) return this.fallback.get(id); throw new AppError('NOT_FOUND', 'unknown provider', 404); }
  async available(c: Category) { if ((await this.ranked(c)).length) return true; return this.fallback ? this.fallback.available(c) : false; }
  async all() { const out = this.ids.map(i => this.prov(i)).filter((x): x is UtilityProvider => !!x); return this.fallback ? [...out, ...(await this.fallback.all())] : out; }
}

export type Script = 'success' | 'failed' | 'timeout' | 'throw';
/** SANDBOX MOCK — tests/development only. Never constructed in production. */
export class MockProvider implements UtilityProvider {
  readonly id = 'mock'; readonly name = 'mock-SANDBOX';
  script: Script[] = []; orders = new Map<string, ProviderResult>(); calls: string[] = []; commissionKobo = 0;
  /** For 'timeout' scripts: what the provider *actually* did (what query() will later reveal). */
  timeoutFinal: ProviderResult['status'] = 'success';
  async environment() { return 'SANDBOX' as const; }
  async supports() { return [...CATEGORIES]; }
  async validateCustomer(r: { identifier: string }) { return r.identifier.endsWith('000') ? { valid: false } : { valid: true, customerName: 'SANDBOX CUSTOMER' }; }
  async purchase(r: PurchaseReq): Promise<ProviderResult> {
    this.calls.push(r.reference);
    const existing = this.orders.get(r.reference); if (existing) return existing;      // provider-side dedupe
    const s = this.script.shift() ?? 'success';
    const done = (status: 'success' | 'failed'): ProviderResult => ({ status, providerRef: `MOCK-${r.reference}`, message: status === 'success' ? 'SANDBOX success' : 'SANDBOX declined', commissionKobo: status === 'success' ? this.commissionKobo : undefined,
      token: status === 'success' && r.category === 'electricity' ? 'SANDBOX-1234-5678-9012-3456' : undefined, raw: { sandbox: true } });
    if (s === 'throw') throw new Error('network error');
    if (s === 'timeout') { this.orders.set(r.reference, this.timeoutFinal === 'pending' ? { status: 'pending' } : done(this.timeoutFinal)); return new Promise(() => {}); }
    const res = done(s); this.orders.set(r.reference, res); return res;
  }
  async query(r: { reference: string }): Promise<ProviderResult> { return this.orders.get(r.reference) ?? { status: 'pending', message: 'unknown to provider' }; }
  async ping() { return { ok: true, message: 'mock' }; }
}
export const SEED_PRODUCTS = [
  ...['MTN', 'Airtel', 'Glo', '9mobile'].map(p => ({ category: 'airtime', providerCode: p, code: `${p}-AIRTIME`, name: `${p} Airtime`, amountKobo: null, minKobo: 5000, maxKobo: 5_000_000 })),
  ...['MTN', 'Airtel', 'Glo', '9mobile'].flatMap(p => [['1GB', 30000], ['5GB', 150000]].map(([n, a]) => ({ category: 'data', providerCode: p, code: `${p}-DATA-${n}`, name: `${p} ${n} Data`, amountKobo: a as number, minKobo: a as number, maxKobo: a as number }))),
  ...['IKEDC', 'EKEDC', 'AEDC', 'PHED'].map(p => ({ category: 'electricity', providerCode: p, code: `${p}-POWER`, name: `${p} Electricity`, amountKobo: null, minKobo: 50000, maxKobo: 10_000_000 })),
  ...['DStv', 'GOtv', 'StarTimes'].map(p => ({ category: 'cable', providerCode: p, code: `${p}-BASIC`, name: `${p} Basic`, amountKobo: 400000, minKobo: 400000, maxKobo: 400000 })),
  ...['WAEC', 'NECO', 'JAMB'].map(p => ({ category: 'exam', providerCode: p, code: `${p}-PIN`, name: `${p} PIN`, amountKobo: 350000, minKobo: 350000, maxKobo: 350000 })),
  ...['Bet9ja', 'SportyBet', '1xBet'].map(p => ({ category: 'betting', providerCode: p, code: `${p}-FUND`, name: `${p} Wallet Funding`, amountKobo: null, minKobo: 10000, maxKobo: 1_000_000 })),
] as const;

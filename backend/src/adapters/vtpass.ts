// VTpass adapter (airtime, data, electricity, cable TV, WAEC PINs). Built from https://www.vtpass.com/documentation/ .
// VTpass does NOT offer betting-wallet funding. Uncertain outcomes are NEVER reported as failures — they stay PENDING for requery.
import { AppError } from '../core.ts';
import type { Fetch } from '../gateway.ts';
import type { Category, IntegrationService } from '../integrations.ts';
import type { ProductSeed, ProviderResult, PurchaseReq, UtilityProvider } from '../providers.ts';

const LIVE = 'https://api-service.vtpass.com/api', SANDBOX = 'https://sandbox.vtpass.com/api';
const AIRTIME: Record<string, string> = { MTN: 'mtn', Airtel: 'airtel', Glo: 'glo', '9mobile': 'etisalat' };
const DATA: Record<string, string> = { MTN: 'mtn-data', Airtel: 'airtel-data', Glo: 'glo-data', '9mobile': 'etisalat-data' };
const POWER: Record<string, string> = { IKEDC: 'ikeja-electric', EKEDC: 'eko-electric', AEDC: 'abuja-electric', PHED: 'portharcourt-electric', IBEDC: 'ibadan-electric', EEDC: 'enugu-electric', JED: 'jos-electric', KAEDCO: 'kaduna-electric', KEDCO: 'kano-electric' };
const CABLE: Record<string, string> = { DStv: 'dstv', GOtv: 'gotv', StarTimes: 'startimes' };
const EXAM: Record<string, string> = { WAEC: 'waec' };
export const VTPASS_SERVICES: Record<Category, Record<string, string>> = { airtime: AIRTIME, data: DATA, electricity: POWER, cable: CABLE, exam: EXAM, betting: {} };
// Codes documented as "no purchase was created" (see VTpass response-code table) or explicit terminal failure. Anything else stays PENDING.
const DEFINITIVE_FAIL = new Set(['010', '011', '012', '013', '016', '017', '018', '030', '040']);
const toKobo = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) : 0; };
const pad = (n: number) => String(n).padStart(2, '0');
/** VTpass requires request_id to start with YYYYMMDDHHmm in Africa/Lagos time (UTC+1). Deterministic from the payment so retries reuse it. */
export function vtpassRequestId(reference: string, createdAt: number) {
  const d = new Date(createdAt + 3600_000);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${reference.replace(/[^A-Za-z0-9]/g, '')}`;
}
export function mapVtpass(j: any): ProviderResult {
  const tx = j?.content?.transactions, st = String(tx?.status ?? '').toLowerCase(), code = String(j?.code ?? '');
  const base = { providerRef: tx?.transactionId ? String(tx.transactionId) : undefined, message: String(j?.response_description ?? '').slice(0, 120), commissionKobo: tx?.commission ? toKobo(tx.commission) : undefined };
  const raw = { code, status: st, transactionId: tx?.transactionId, product: tx?.product_name, commission: tx?.commission, response_description: j?.response_description };
  if (code === '000' && st === 'delivered') {
    const cards = Array.isArray(j.cards) ? j.cards.map((c: any) => [c.Serial && `Serial: ${c.Serial}`, c.Pin && `PIN: ${c.Pin}`].filter(Boolean).join(' ')).join(' | ') : '';
    const t = String(j.purchased_code ?? j.token ?? cards ?? '').replace(/^(token|pin)\s*:\s*/i, '').trim();
    return { status: 'success', ...base, token: t || undefined, raw };
  }
  if (['failed', 'rejected', 'reversed'].includes(st) || DEFINITIVE_FAIL.has(code)) return { status: 'failed', ...base, raw };
  return { status: 'pending', ...base, raw };
}

export class VtpassProvider implements UtilityProvider {
  readonly id = 'vtpass'; readonly name = 'VTpass'; private ints: IntegrationService; private f: Fetch; private baseOverride?: string;
  constructor(ints: IntegrationService, f: Fetch = fetch as unknown as Fetch, baseOverride?: string) { this.ints = ints; this.f = f; this.baseOverride = baseOverride; }
  async environment() { const r = await this.ints.resolve('vtpass'); return r?.mode === 'live' ? 'LIVE' as const : 'SANDBOX' as const; }
  async supports(): Promise<Category[]> { return ['airtime', 'data', 'electricity', 'cable', 'exam']; }
  private async http(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, query?: Record<string, string>) {
    const c = await this.ints.require('vtpass'), base = this.baseOverride ?? (c.mode === 'live' ? LIVE : SANDBOX);
    const headers: Record<string, string> = { 'api-key': c.secrets.apiKey, 'content-type': 'application/json' };
    if (method === 'GET') headers['public-key'] = c.secrets.publicKey; else headers['secret-key'] = c.secrets.secretKey;
    const url = base + path + (query ? '?' + new URLSearchParams(query).toString() : '');
    const res = await this.f(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(25_000) });
    const text = await res.text(); let j: any; try { j = JSON.parse(text); } catch { throw new Error(`VTpass returned non-JSON (HTTP ${res.status})`); }
    if (res.status >= 500) throw new Error(`VTpass HTTP ${res.status}`);          // ambiguous → caller treats as pending
    return j;
  }
  private serviceId(cat: Category, providerCode: string, meta?: Record<string, any>) { const s = meta?.serviceId ?? VTPASS_SERVICES[cat][providerCode]; if (!s) throw new AppError('UNSUPPORTED', `VTpass has no ${cat} service for ${providerCode}`, 400); return s as string; }
  async validateCustomer(r: { category: Category; providerCode: string; identifier: string; meterType?: string; meta?: Record<string, any> }) {
    if (!['electricity', 'cable'].includes(r.category)) return { valid: true };
    const j = await this.http('POST', '/merchant-verify', { billersCode: r.identifier, serviceID: this.serviceId(r.category, r.providerCode, r.meta), ...(r.category === 'electricity' ? { type: r.meterType ?? 'prepaid' } : {}) });
    const c = j?.content ?? {};
    if (String(j?.code) !== '000' || c.error) return { valid: false };
    return { valid: true, customerName: String(c.Customer_Name ?? c.customer_name ?? '').trim() || undefined, minKobo: c.Min_Purchase_Amount ? toKobo(c.Min_Purchase_Amount) : undefined };
  }
  async purchase(r: PurchaseReq): Promise<ProviderResult> {
    const serviceID = this.serviceId(r.category, r.providerCode, r.meta), amount = r.amountKobo / 100, request_id = vtpassRequestId(r.reference, r.createdAt);
    const body: Record<string, unknown> = { request_id, serviceID, amount, phone: r.contactPhone };
    if (r.category === 'airtime') { /* serviceID + amount + phone */ }
    else if (r.category === 'data') Object.assign(body, { billersCode: r.identifier, variation_code: r.meta.variationCode });
    else if (r.category === 'electricity') Object.assign(body, { billersCode: r.identifier, variation_code: r.meterType ?? 'prepaid' });
    else if (r.category === 'cable') Object.assign(body, { billersCode: r.identifier, variation_code: r.meta.variationCode, ...(serviceID !== 'startimes' ? { subscription_type: 'change' } : {}) });
    else if (r.category === 'exam') Object.assign(body, { variation_code: r.meta.variationCode, quantity: 1 });
    else throw new AppError('UNSUPPORTED', 'VTpass does not support this category', 400);
    const j = await this.http('POST', '/pay', body);
    if (['014', '019'].includes(String(j?.code))) return this.query({ reference: r.reference, createdAt: r.createdAt });   // duplicate request id → ask what happened to it
    return mapVtpass(j);
  }
  async query(r: { reference: string; createdAt: number }): Promise<ProviderResult> { return mapVtpass(await this.http('POST', '/requery', { request_id: vtpassRequestId(r.reference, r.createdAt) })); }
  async listProducts(category: Category): Promise<ProductSeed[]> {
    const out: ProductSeed[] = [];
    if (category === 'airtime') for (const [brand, sid] of Object.entries(AIRTIME)) out.push({ code: `vtpass:airtime:${sid}`, category, providerCode: brand, name: `${brand} Airtime`, amountKobo: null, minKobo: 5000, maxKobo: 5_000_000, meta: { serviceId: sid } });
    else if (category === 'electricity') for (const [brand, sid] of Object.entries(POWER)) out.push({ code: `vtpass:electricity:${sid}`, category, providerCode: brand, name: `${brand} Electricity`, amountKobo: null, minKobo: 50000, maxKobo: 10_000_000, meta: { serviceId: sid } });
    else if (category === 'data' || category === 'cable' || category === 'exam') {
      for (const [brand, sid] of Object.entries(VTPASS_SERVICES[category])) {
        const j = await this.http('GET', '/service-variations', undefined, { serviceID: sid });
        for (const v of j?.content?.variations ?? j?.content?.varations ?? []) {
          const amt = toKobo(v.variation_amount); if (!v.variation_code || amt <= 0) continue;
          out.push({ code: `vtpass:${category}:${v.variation_code}`, category, providerCode: brand, name: String(v.name ?? v.variation_code).slice(0, 80), amountKobo: amt, minKobo: amt, maxKobo: amt, meta: { serviceId: sid, variationCode: v.variation_code } });
        }
      }
    }
    return out;
  }
  async ping() {
    try { const j = await this.http('GET', '/balance'); const b = Number(j?.contents?.balance ?? j?.content?.balance); return Number.isFinite(b) ? { ok: true, message: 'VTpass reachable', balanceKobo: Math.round(b * 100) } : { ok: false, message: `Unexpected response (code ${j?.code ?? '?'})` }; }
    catch (e) { return { ok: false, message: (e as Error).message }; }
  }
}

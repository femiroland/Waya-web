// Admin-managed integrations: payment gateway, utility providers, email, SMS, KYC. Credentials are encrypted at rest, write-only through
// the API (never returned), cached briefly, and every change is audited WITHOUT values. Adapters read credentials at call time,
// so keys can be rotated from the admin panel without redeploying.
import { AppError, id } from './core.ts';
import type { Vault } from './secrets.ts';
import type { Db } from './store/types.ts';

export type Category = 'airtime' | 'data' | 'electricity' | 'cable' | 'exam' | 'betting';
export const CATEGORIES: Category[] = ['airtime', 'data', 'electricity', 'cable', 'exam', 'betting'];
export interface Field { key: string; label: string; secret: boolean; required?: boolean; hint?: string }
export interface IntegrationDef { id: string; kind: 'gateway' | 'utility' | 'email' | 'sms' | 'kyc'; label: string; modes: string[]; fields: Field[]; supports?: Category[]; adapter: boolean; docs?: string; notes?: string }

export const INTEGRATION_DEFS: IntegrationDef[] = [
  { id: 'paystack', kind: 'gateway', label: 'Paystack (wallet funding)', modes: ['test', 'live'], adapter: true, docs: 'https://paystack.com/docs/api/',
    fields: [{ key: 'secretKey', label: 'Secret key', secret: true, required: true, hint: 'sk_test_… for test mode, sk_live_… for live mode' }, { key: 'publicKey', label: 'Public key', secret: false, hint: 'pk_…' }, { key: 'callbackUrl', label: 'Return URL after payment', secret: false, hint: 'https://usewaya.com/' }],
    notes: 'Webhook URL to register in the Paystack dashboard: <API>/api/v1/webhooks/paystack (signed with the same secret key).' },
  { id: 'vtpass', kind: 'utility', label: 'VTpass', modes: ['sandbox', 'live'], adapter: true, supports: ['airtime', 'data', 'electricity', 'cable', 'exam'], docs: 'https://www.vtpass.com/documentation/',
    fields: [{ key: 'apiKey', label: 'API key', secret: true, required: true }, { key: 'publicKey', label: 'Public key (PK_…)', secret: true, required: true }, { key: 'secretKey', label: 'Secret key (SK_…)', secret: true, required: true }],
    notes: 'Does not offer betting-wallet funding. Whitelist the API server IPs in the VTpass dashboard. Callback URL: <API>/api/v1/webhooks/provider/vtpass.' },
  { id: 'paybeta', kind: 'utility', label: 'Paybeta', modes: ['sandbox', 'live'], adapter: false, supports: ['airtime', 'data', 'electricity', 'cable', 'exam'], docs: 'https://docs.paybeta.ng/', fields: [{ key: 'apiKey', label: 'API key (P-API-KEY)', secret: true, required: true }], notes: 'Credentials can be stored now; the adapter is not built yet.' },
  { id: 'vtung', kind: 'utility', label: 'VTU.ng', modes: ['live'], adapter: false, supports: ['airtime', 'data', 'electricity', 'cable'], docs: 'https://vtu.ng/api/', fields: [{ key: 'username', label: 'Username', secret: false, required: true }, { key: 'password', label: 'Password', secret: true, required: true }], notes: 'Adapter not built yet. VTU.ng authenticates with account credentials in the query string, which is weaker than key-based providers.' },
  { id: 'betting', kind: 'utility', label: 'Betting-funding provider (to be selected)', modes: ['sandbox', 'live'], adapter: false, supports: ['betting'], fields: [{ key: 'apiKey', label: 'API key', secret: true }, { key: 'apiSecret', label: 'API secret', secret: true }], notes: 'VTpass and VTU.ng do not list betting. Candidates with documented betting products: Monnify Bills, Hydrogen VAS, Nomba. Adapter not built.' },
  { id: 'resend', kind: 'email', label: 'Resend (email)', modes: ['live'], adapter: true, docs: 'https://resend.com/docs/api-reference/emails/send-email', fields: [{ key: 'apiKey', label: 'API key', secret: true, required: true }, { key: 'from', label: 'From address', secret: false, required: true, hint: 'Waya <noreply@usewaya.com>' }] },
  { id: 'termii', kind: 'sms', label: 'Termii (SMS)', modes: ['live'], adapter: true, docs: 'https://developers.termii.com/', fields: [{ key: 'apiKey', label: 'API key', secret: true, required: true }, { key: 'senderId', label: 'Sender ID', secret: false, required: true }, { key: 'baseUrl', label: 'Base URL', secret: false, hint: 'https://api.ng.termii.com' }] },
  { id: 'kyc', kind: 'kyc', label: 'BVN / NIN verification provider (to be selected)', modes: ['sandbox', 'live'], adapter: false, fields: [{ key: 'apiKey', label: 'API key', secret: true }, { key: 'apiSecret', label: 'API secret', secret: true }, { key: 'baseUrl', label: 'Base URL', secret: false }], notes: 'Requires a licensed identity-verification partner and NDPA-compliant data handling. Adapter not built; verification returns "unavailable" until one is.' },
];
export const defOf = (i: string) => INTEGRATION_DEFS.find(d => d.id === i);

export interface IntegrationRecord {
  id: string; kind: string; provider: string; enabled: boolean; mode: string; priority: number; config: Record<string, string>;
  categories?: Category[]; secrets: Record<string, { enc: string; last4: string; setAt: number; setBy: string }>;
  version: number; updatedAt: number; updatedBy: string; lastTest?: { at: number; ok: boolean; message: string };
}
export interface Resolved { id: string; enabled: boolean; mode: string; config: Record<string, string>; secrets: Record<string, string>; priority: number; categories: Category[] }

export class IntegrationService {
  private cache = new Map<string, { at: number; v: Resolved | null }>();
  private db: Db; private vault: Vault; private now: () => number; private ttlMs: number;
  constructor(db: Db, vault: Vault, now: () => number = Date.now, ttlMs = 15_000) { this.db = db; this.vault = vault; this.now = now; this.ttlMs = ttlMs; }
  invalidate(i?: string) { if (i) this.cache.delete(i); else this.cache.clear(); }

  /** Decrypted view for adapters. Cached for ttlMs; changes made on other instances propagate within that window. */
  async resolve(i: string): Promise<Resolved | null> {
    const hit = this.cache.get(i); if (hit && this.now() - hit.at < this.ttlMs) return hit.v;
    const rec: IntegrationRecord | undefined = await this.db.tx(r => r.integrations.get(i));
    let v: Resolved | null = null;
    if (rec) v = { id: i, enabled: rec.enabled, mode: rec.mode, config: rec.config, priority: rec.priority, categories: rec.categories ?? defOf(i)?.supports ?? [],
      secrets: Object.fromEntries(Object.entries(rec.secrets).map(([k, s]) => [k, this.vault.decrypt(s.enc, `${i}:${k}`)])) };
    this.cache.set(i, { at: this.now(), v }); return v;
  }
  /** Same, but throws a clear 503 when the integration is missing/disabled/incomplete. */
  async require(i: string): Promise<Resolved> {
    const r = await this.resolve(i), d = defOf(i)!;
    if (!r || !r.enabled) throw new AppError('INTEGRATION_NOT_CONFIGURED', `${d?.label ?? i} is not enabled. An administrator must configure it in the admin panel.`, 503);
    for (const f of d.fields) if (f.required && !(f.secret ? r.secrets[f.key] : r.config[f.key])) throw new AppError('INTEGRATION_NOT_CONFIGURED', `${d.label}: ${f.label} is missing`, 503);
    return r;
  }
  /** Masked listing for the admin UI. Secret values are NEVER returned — only whether set, and the last 4 characters. */
  async list() {
    const recs: IntegrationRecord[] = await this.db.tx(r => r.integrations.find());
    return INTEGRATION_DEFS.map(d => {
      const rec = recs.find(x => x.id === d.id);
      return { id: d.id, kind: d.kind, label: d.label, adapter: d.adapter, modes: d.modes, supports: d.supports ?? [], docs: d.docs, notes: d.notes,
        enabled: !!rec?.enabled, mode: rec?.mode ?? d.modes[0], priority: rec?.priority ?? 100, categories: rec?.categories ?? d.supports ?? [], version: rec?.version ?? 0, updatedAt: rec?.updatedAt ?? null, updatedBy: rec?.updatedBy ?? null, lastTest: rec?.lastTest ?? null,
        fields: d.fields.map(f => ({ key: f.key, label: f.label, secret: f.secret, required: !!f.required, hint: f.hint ?? '', ...(f.secret ? { set: !!rec?.secrets[f.key], last4: rec?.secrets[f.key]?.last4 ?? null } : { value: rec?.config[f.key] ?? '' }) })) };
    });
  }
  async upsert(adminId: string, i: string, patch: { enabled?: boolean; mode?: string; priority?: number; categories?: string[]; config?: Record<string, string>; secrets?: Record<string, string | null> }, audit: (r: any, action: string, target: string, detail: Record<string, unknown>) => Promise<void>) {
    const d = defOf(i); if (!d) throw new AppError('NOT_FOUND', 'unknown integration', 404);
    const out = await this.db.tx(async r => {
      const cur: IntegrationRecord = (await r.integrations.lock(i)) ?? { id: i, kind: d.kind, provider: i, enabled: false, mode: d.modes[0], priority: 100, config: {}, secrets: {}, version: 0, updatedAt: 0, updatedBy: '' };
      const changed: string[] = [], secretsChanged: string[] = [];
      if (patch.mode !== undefined) { if (!d.modes.includes(patch.mode)) throw new AppError('INVALID_MODE', `mode must be one of ${d.modes.join(', ')}`, 400); if (patch.mode !== cur.mode) changed.push('mode'); cur.mode = patch.mode; }
      if (patch.priority !== undefined) { if (!Number.isInteger(patch.priority) || patch.priority < 1 || patch.priority > 1000) throw new AppError('INVALID_PRIORITY', 'priority must be 1-1000 (lower is tried first)', 400); if (patch.priority !== cur.priority) changed.push('priority'); cur.priority = patch.priority; }
      if (patch.categories !== undefined) { const cs = patch.categories.filter((c): c is Category => (CATEGORIES as string[]).includes(c) && (d.supports ?? []).includes(c as Category)); cur.categories = cs; changed.push('categories'); }
      for (const [k, v] of Object.entries(patch.config ?? {})) { const f = d.fields.find(x => x.key === k && !x.secret); if (!f) throw new AppError('UNKNOWN_FIELD', `unknown field ${k}`, 400); if (String(v).length > 300) throw new AppError('INVALID_VALUE', `${k} too long`, 400); cur.config[k] = String(v).trim(); changed.push(k); }
      for (const [k, v] of Object.entries(patch.secrets ?? {})) {
        const f = d.fields.find(x => x.key === k && x.secret); if (!f) throw new AppError('UNKNOWN_FIELD', `unknown secret field ${k}`, 400);
        if (v === null || v === '') { delete cur.secrets[k]; } else {
          const s = String(v).trim(); if (s.length < 8 || s.length > 400 || /\s/.test(s)) throw new AppError('INVALID_VALUE', `${f.label} looks malformed`, 400);
          cur.secrets[k] = { enc: this.vault.encrypt(s, `${i}:${k}`), last4: s.slice(-4), setAt: this.now(), setBy: adminId };
        }
        secretsChanged.push(k);
      }
      if (i === 'paystack' && patch.secrets?.secretKey) { const s = String(patch.secrets.secretKey), want = cur.mode === 'live' ? 'sk_live_' : 'sk_test_'; if (!s.startsWith(want)) throw new AppError('KEY_MODE_MISMATCH', `Paystack mode is "${cur.mode}" so the secret key must start with ${want}`, 400); }
      if (i === 'paystack' && patch.mode && !patch.secrets?.secretKey && cur.secrets.secretKey) { /* mode switched without a new key: refuse to use mismatched key */ const k = this.vault.decrypt(cur.secrets.secretKey.enc, `${i}:secretKey`); if (!k.startsWith(cur.mode === 'live' ? 'sk_live_' : 'sk_test_')) throw new AppError('KEY_MODE_MISMATCH', 'Existing Paystack key does not match the new mode — set a matching key in the same request', 400); }
      if (patch.enabled !== undefined) {
        if (patch.enabled) { if (!d.adapter) throw new AppError('ADAPTER_NOT_AVAILABLE', `${d.label}: no adapter is implemented yet, so it cannot be enabled`, 409); for (const f of d.fields) if (f.required && !(f.secret ? cur.secrets[f.key] : cur.config[f.key])) throw new AppError('INTEGRATION_INCOMPLETE', `${f.label} is required before enabling`, 400); }
        if (patch.enabled !== cur.enabled) changed.push('enabled'); cur.enabled = patch.enabled;
      }
      cur.version++; cur.updatedAt = this.now(); cur.updatedBy = adminId; await r.integrations.put(cur);
      await audit(r, 'integration.update', i, { changed, secretsChanged, enabled: cur.enabled, mode: cur.mode, version: cur.version });  // NO values, ever
      return { changed, secretsChanged, version: cur.version };
    });
    this.invalidate(i); return out;
  }
  async recordTest(i: string, ok: boolean, message: string) {
    await this.db.tx(async r => { const cur: IntegrationRecord | undefined = await r.integrations.lock(i); if (cur) { cur.lastTest = { at: this.now(), ok, message: message.slice(0, 200) }; await r.integrations.put(cur); } });
  }
  /** Re-encrypt every stored secret under the current master key (after rotating SECRETS_MASTER_KEY). */
  async reencryptAll(): Promise<number> {
    let n = 0;
    await this.db.tx(async r => { for (const rec of (await r.integrations.find()) as IntegrationRecord[]) { let ch = false; for (const [k, s] of Object.entries(rec.secrets)) if (this.vault.needsRotation(s.enc)) { s.enc = this.vault.encrypt(this.vault.decrypt(s.enc, `${rec.id}:${k}`), `${rec.id}:${k}`); ch = true; n++; } if (ch) await r.integrations.put(rec); } });
    this.invalidate(); return n;
  }
}
void id;

// In-memory storage for unit tests. Mirrors the SQL contract exactly (detached objects, unique constraints, rollback).
import { AppError, DEBIT_NORMAL, normalSide, planPost, type Account, type AcctType, type LedgerTx, type PostInput } from '../core.ts';
import { SPECS, type Spec } from './schema.ts';
import { COLLECTION_NAMES, type AggRow, type Coll, type Db, type FindOpts, type LedgerRepo, type Repo, type Where } from './types.ts';

export function matches(o: any, w: Where): boolean {
  for (const [k, cond] of Object.entries(w)) {
    if (k === '$or') { if (!(cond as Where[]).some(x => matches(o, x))) return false; continue; }
    const v = o[k];
    if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
      for (const [op, x] of Object.entries(cond as Record<string, any>)) {
        if (op === 'in' ? !(x as any[]).includes(v) : op === 'ne' ? v === x : op === 'gt' ? !(v > x) : op === 'gte' ? !(v >= x) : op === 'lt' ? !(v < x) : op === 'lte' ? !(v <= x)
          : op === 'like' ? !likeRe(String(x)).test(String(v ?? '')) : true) return false;
      }
    } else if ((v ?? null) !== (cond ?? null)) return false;
  }
  return true;
}
const likeRe = (p: string) => new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$');

class MemColl implements Coll {
  map = new Map<string, any>(); private spec: Spec;
  constructor(spec: Spec) { this.spec = spec; }
  private checkUnique(o: any) {
    for (const u of this.spec.unique ?? []) {
      if (u.some(k => o[k] === undefined || o[k] === null)) continue;
      for (const x of this.map.values()) if (x.id !== o.id && u.every(k => x[k] === o[k])) throw new AppError('UNIQUE_VIOLATION', `duplicate ${u.join('+')}`, 409);
    }
  }
  async get(id: string) { const v = this.map.get(id); return v === undefined ? undefined : structuredClone(v); }
  lock(id: string) { return this.get(id); }
  async insert(o: any) { if (this.map.has(o.id)) throw new AppError('UNIQUE_VIOLATION', 'duplicate id', 409); this.checkUnique(o); this.map.set(o.id, structuredClone(o)); }
  async put(o: any) { this.checkUnique(o); this.map.set(o.id, structuredClone(o)); }
  async find(where: Where = {}, o: FindOpts = {}) {
    let rows = [...this.map.values()].filter(x => matches(x, where));
    if (o.order) rows.sort((a, b) => (a[o.order!] > b[o.order!] ? 1 : a[o.order!] < b[o.order!] ? -1 : 0) * (o.desc ? -1 : 1));
    if (o.offset) rows = rows.slice(o.offset); if (o.limit !== undefined) rows = rows.slice(0, o.limit);
    return rows.map(x => structuredClone(x));
  }
  async one(where: Where) { return (await this.find(where, { limit: 1 }))[0]; }
  async count(where: Where = {}) { return [...this.map.values()].filter(x => matches(x, where)).length; }
  async agg(a: { groupBy?: string[]; sum?: string; where?: Where }): Promise<AggRow[]> {
    const g = new Map<string, AggRow>();
    for (const x of this.map.values()) {
      if (!matches(x, a.where ?? {})) continue;
      const key = JSON.stringify((a.groupBy ?? []).map(k => x[k] ?? null));
      const r = g.get(key) ?? Object.assign({ count: 0, sum: 0 }, Object.fromEntries((a.groupBy ?? []).map(k => [k, x[k] ?? null])));
      r.count++; r.sum += a.sum ? Number(x[a.sum] ?? 0) : 0; g.set(key, r);
    }
    return [...g.values()];
  }
  async delete(id: string) { return this.map.delete(id); }
}

class MemLedger implements LedgerRepo {
  accounts = new Map<string, Account>(); txs: LedgerTx[] = []; refs = new Set<string>();
  async ensureAccount(id: string, type: AcctType, noOverdraft = false, ownerId?: string) {
    let a = this.accounts.get(id); if (!a) { a = { id, type, balance: 0, noOverdraft, ownerId }; this.accounts.set(id, a); } return { ...a };
  }
  async account(id: string) { const a = this.accounts.get(id); return a ? { ...a } : undefined; }
  async post(p: PostInput, at: number): Promise<LedgerTx> {
    if (this.refs.has(p.ref)) throw new AppError('DUPLICATE_LEDGER_REF', `ledger reference already posted: ${p.ref}`, 409);
    const next = planPost(this.accounts, p);
    for (const [aid, bal] of next) this.accounts.get(aid)!.balance = bal;
    const tx: LedgerTx = { id: 'ltx_' + (this.txs.length + 1), ref: p.ref, kind: p.kind, entries: p.entries.map(e => Object.freeze({ ...e })), meta: p.meta ?? {}, at };
    Object.freeze(tx.entries); Object.freeze(tx); this.txs.push(tx); this.refs.add(p.ref); return tx;
  }
  async txByRef(ref: string) { return this.txs.find(t => t.ref === ref); }
  async txsForAccounts(ids: string[], limit = 200) { return this.txs.filter(t => t.entries.some(e => ids.includes(e.account))).slice(-limit).reverse(); }
  async trialBalance() { let debit = 0, credit = 0; for (const a of this.accounts.values()) (DEBIT_NORMAL.includes(a.type) ? (debit += a.balance) : (credit += a.balance)); return { debit, credit, balanced: debit === credit }; }
  async replayBalance(id: string) {
    const a = this.accounts.get(id); if (!a) throw new AppError('UNKNOWN_ACCOUNT', id, 404);
    let b = 0; for (const t of this.txs) for (const e of t.entries) if (e.account === id) b += e.side === normalSide(a.type) ? e.amount : -e.amount; return b;
  }
  async integrity() {
    const mismatches: { id: string; stored: number; replayed: number }[] = [];
    for (const a of this.accounts.values()) { const r = await this.replayBalance(a.id); if (r !== a.balance) mismatches.push({ id: a.id, stored: a.balance, replayed: r }); }
    return { trial: await this.trialBalance(), mismatches };
  }
  async sumBalances(prefix: string) { let s = 0; for (const a of this.accounts.values()) if (a.id.startsWith(prefix)) s += a.balance; return s; }
}

export class MemoryDb implements Db {
  readonly kind = 'memory' as const;
  private colls: Record<string, MemColl> = Object.fromEntries(COLLECTION_NAMES.map(n => [n, new MemColl(SPECS[n])]));
  private ledger = new MemLedger();
  private chain: Promise<unknown> = Promise.resolve();
  private locks = new Set<string>();
  private repo = Object.assign({ ledger: this.ledger, lockUser: async () => {} }, this.colls) as unknown as Repo;
  private snapshot() { return { c: Object.fromEntries(Object.entries(this.colls).map(([k, v]) => [k, new Map([...v.map].map(([a, b]) => [a, structuredClone(b)]))])), a: new Map([...this.ledger.accounts].map(([k, v]) => [k, { ...v }])), t: [...this.ledger.txs], r: new Set(this.ledger.refs) }; }
  private restore(s: ReturnType<MemoryDb['snapshot']>) { for (const [k, m] of Object.entries(s.c)) this.colls[k].map = m as Map<string, any>; this.ledger.accounts = s.a; this.ledger.txs = s.t; this.ledger.refs = s.r; }
  tx<T>(fn: (r: Repo) => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const snap = this.snapshot();
      try { return await fn(this.repo); } catch (e) { if (e instanceof AppError && e.commit) throw e; this.restore(snap); throw e; }
    });
    this.chain = run.catch(() => {}); return run;
  }
  async health() { return true; }
  async tryJobLock(name: string, fn: () => Promise<void>) { if (this.locks.has(name)) return false; this.locks.add(name); try { await fn(); } finally { this.locks.delete(name); } return true; }
  async close() {}
}

// SQL storage (PostgreSQL in production; SQLite shim for sandbox tests). All SQL is parameterised; identifiers come only from SPECS.
import { AppError, normalSide, planPost, type Account, type AcctType, type LedgerTx, type PostInput } from '../core.ts';
import { SPECS, snake, type Spec } from './schema.ts';
import { COLLECTION_NAMES, type AggRow, type Coll, type Db, type FindOpts, type LedgerRepo, type Repo, type Where } from './types.ts';

export interface Conn { query(sql: string, params?: any[]): Promise<any[]>; release(): void }
export interface Pool { dialect: 'pg' | 'sqlite'; acquire(): Promise<Conn>; end(): Promise<void> }

const q = (i: number) => `$${i}`;
class SqlColl implements Coll {
  private names: string[]; private t: string; private c: Conn; private spec: Spec; private d: 'pg' | 'sqlite';
  constructor(c: Conn, spec: Spec, d: 'pg' | 'sqlite') { this.c = c; this.spec = spec; this.d = d; this.names = Object.keys(spec.cols); this.t = spec.table; }
  private col(k: string) { if (k === 'id') return 'id'; if (!(k in this.spec.cols)) throw new Error(`${this.t}: "${k}" is not an indexed column`); return snake(k); }
  private enc(k: string, v: any) { if (v === undefined || v === null) return null; return this.spec.cols[k] === 'bool' ? (v ? 1 : 0) : v; }
  private hydrate(r: any) { return typeof r.data === 'string' ? JSON.parse(r.data) : r.data; }
  private where(w: Where, p: any[]): string {
    const parts: string[] = [];
    for (const [k, cond] of Object.entries(w)) {
      if (k === '$or') { const subs = (cond as Where[]).map(x => this.where(x, p)).filter(Boolean); if (subs.length) parts.push('(' + subs.map(s => `(${s})`).join(' OR ') + ')'); continue; }
      const c = this.col(k);
      if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
        for (const [op, x] of Object.entries(cond as Record<string, any>)) {
          if (op === 'in') { if (!(x as any[]).length) { parts.push('1=0'); continue; } parts.push(`${c} IN (${(x as any[]).map(v => { p.push(this.enc(k, v)); return q(p.length); }).join(',')})`); }
          else if (op === 'like') { p.push(x); parts.push(`${c} LIKE ${q(p.length)} ESCAPE '\\'`); }
          else if (op === 'ne') { p.push(this.enc(k, x)); parts.push(`${c} IS DISTINCT FROM ${q(p.length)}`.replace('IS DISTINCT FROM', this.d === 'pg' ? 'IS DISTINCT FROM' : 'IS NOT')); }
          else { const o = ({ gt: '>', gte: '>=', lt: '<', lte: '<=' } as any)[op]; if (!o) throw new Error('bad operator ' + op); p.push(this.enc(k, x)); parts.push(`${c} ${o} ${q(p.length)}`); }
        }
      } else if (cond === null || cond === undefined) parts.push(`${c} IS NULL`);
      else { p.push(this.enc(k, cond)); parts.push(`${c} = ${q(p.length)}`); }
    }
    return parts.join(' AND ');
  }
  private w(where: Where, p: any[]) { const s = this.where(where, p); return s ? ' WHERE ' + s : ''; }
  async get(id: string) { const r = await this.c.query(`SELECT data FROM ${this.t} WHERE id = $1`, [id]); return r[0] ? this.hydrate(r[0]) : undefined; }
  async lock(id: string) { const r = await this.c.query(`SELECT data FROM ${this.t} WHERE id = $1${this.d === 'pg' ? ' FOR UPDATE' : ''}`, [id]); return r[0] ? this.hydrate(r[0]) : undefined; }
  private vals(o: any) { return [o.id, ...this.names.map(k => this.enc(k, o[k])), JSON.stringify(o)]; }
  private cols() { return ['id', ...this.names.map(snake), 'data']; }
  async insert(o: any) { const cs = this.cols(); await this.c.query(`INSERT INTO ${this.t} (${cs.join(',')}) VALUES (${cs.map((_, i) => q(i + 1)).join(',')})`, this.vals(o)); }
  async put(o: any) {
    const cs = this.cols();
    await this.c.query(`INSERT INTO ${this.t} (${cs.join(',')}) VALUES (${cs.map((_, i) => q(i + 1)).join(',')}) ON CONFLICT (id) DO UPDATE SET ${cs.slice(1).map(c => `${c} = excluded.${c}`).join(', ')}`, this.vals(o));
  }
  async find(where: Where = {}, o: FindOpts = {}) {
    const p: any[] = []; let s = `SELECT data FROM ${this.t}${this.w(where, p)}`;
    if (o.order) s += ` ORDER BY ${this.col(o.order)} ${o.desc ? 'DESC' : 'ASC'}, id ${o.desc ? 'DESC' : 'ASC'}`;
    if (o.limit !== undefined) { p.push(Math.max(0, Math.floor(o.limit))); s += ` LIMIT ${q(p.length)}`; }
    if (o.offset) { p.push(Math.max(0, Math.floor(o.offset))); s += ` OFFSET ${q(p.length)}`; }
    return (await this.c.query(s, p)).map(r => this.hydrate(r));
  }
  async one(where: Where) { return (await this.find(where, { limit: 1 }))[0]; }
  async count(where: Where = {}) { const p: any[] = []; const r = await this.c.query(`SELECT COUNT(*) AS n FROM ${this.t}${this.w(where, p)}`, p); return Number(r[0].n); }
  async agg(a: { groupBy?: string[]; sum?: string; where?: Where }): Promise<AggRow[]> {
    const p: any[] = [], g = (a.groupBy ?? []).map(k => this.col(k));
    const sel = [...(a.groupBy ?? []).map((k, i) => `${g[i]} AS "${k}"`), 'COUNT(*) AS "count"', `${a.sum ? `COALESCE(SUM(${this.col(a.sum)}),0)` : '0'} AS "sum"`];
    const rows = await this.c.query(`SELECT ${sel.join(', ')} FROM ${this.t}${this.w(a.where ?? {}, p)}${g.length ? ' GROUP BY ' + g.join(', ') : ''}`, p);
    return rows.map(r => ({ ...r, count: Number(r.count), sum: Number(r.sum) }));
  }
  async delete(id: string) { return (await this.c.query(`DELETE FROM ${this.t} WHERE id = $1 RETURNING id`, [id])).length > 0; }
}

class SqlLedger implements LedgerRepo {
  private c: Conn; private d: 'pg' | 'sqlite';
  constructor(c: Conn, d: 'pg' | 'sqlite') { this.c = c; this.d = d; }
  private fu() { return this.d === 'pg' ? ' FOR UPDATE' : ''; }
  private toAcct(r: any): Account { return { id: r.id, type: r.type, balance: Number(r.balance), noOverdraft: !!Number(r.no_overdraft), ownerId: r.owner_id ?? undefined }; }
  async ensureAccount(id: string, type: AcctType, noOverdraft = false, ownerId?: string) {
    await this.c.query(`INSERT INTO ledger_accounts (id, type, owner_id, no_overdraft, balance) VALUES ($1,$2,$3,$4,0) ON CONFLICT (id) DO NOTHING`, [id, type, ownerId ?? null, noOverdraft ? 1 : 0]);
    return (await this.account(id))!;
  }
  async account(id: string) { const r = await this.c.query(`SELECT * FROM ledger_accounts WHERE id = $1`, [id]); return r[0] ? this.toAcct(r[0]) : undefined; }
  async post(p: PostInput, at: number): Promise<LedgerTx> {
    const ids = [...new Set(p.entries.map(e => e.account))].sort();                       // sorted lock order => no deadlocks
    const rows = ids.length ? await this.c.query(`SELECT * FROM ledger_accounts WHERE id IN (${ids.map((_, i) => q(i + 1)).join(',')}) ORDER BY id${this.fu()}`, ids) : [];
    const accts = new Map(rows.map(r => [r.id, this.toAcct(r)]));
    const dup = await this.c.query(`SELECT id FROM ledger_txs WHERE ref = $1`, [p.ref]);
    if (dup.length) throw new AppError('DUPLICATE_LEDGER_REF', `ledger reference already posted: ${p.ref}`, 409);
    const next = planPost(accts, p);
    const txId = 'ltx_' + [...crypto.getRandomValues(new Uint8Array(10))].map(b => b.toString(16).padStart(2, '0')).join('');
    await this.c.query(`INSERT INTO ledger_txs (id, ref, kind, meta, at) VALUES ($1,$2,$3,$4,$5)`, [txId, p.ref, p.kind, JSON.stringify(p.meta ?? {}), at]);
    for (const e of p.entries) await this.c.query(`INSERT INTO ledger_entries (tx_id, account_id, side, amount) VALUES ($1,$2,$3,$4)`, [txId, e.account, e.side, e.amount]);
    for (const [aid, bal] of next) await this.c.query(`UPDATE ledger_accounts SET balance = $1 WHERE id = $2`, [bal, aid]);
    return { id: txId, ref: p.ref, kind: p.kind, entries: p.entries.map(e => ({ ...e })), meta: p.meta ?? {}, at };
  }
  private async hydrateTxs(rows: any[]): Promise<LedgerTx[]> {
    if (!rows.length) return [];
    const ids = rows.map(r => r.id), ents = await this.c.query(`SELECT * FROM ledger_entries WHERE tx_id IN (${ids.map((_, i) => q(i + 1)).join(',')}) ORDER BY seq`, ids);
    return rows.map(r => ({ id: r.id, ref: r.ref, kind: r.kind, at: Number(r.at), meta: typeof r.meta === 'string' ? JSON.parse(r.meta) : r.meta, entries: ents.filter(e => e.tx_id === r.id).map(e => ({ account: e.account_id, side: e.side, amount: Number(e.amount) })) }));
  }
  async txByRef(ref: string) { return (await this.hydrateTxs(await this.c.query(`SELECT * FROM ledger_txs WHERE ref = $1`, [ref])))[0]; }
  async txsForAccounts(ids: string[], limit = 200) {
    if (!ids.length) return [];
    const rows = await this.c.query(`SELECT * FROM ledger_txs WHERE id IN (SELECT DISTINCT tx_id FROM ledger_entries WHERE account_id IN (${ids.map((_, i) => q(i + 1)).join(',')})) ORDER BY at DESC, id DESC LIMIT ${Math.floor(limit)}`, ids);
    return this.hydrateTxs(rows);
  }
  async trialBalance() {
    const rows = await this.c.query(`SELECT type, COALESCE(SUM(balance),0) AS s FROM ledger_accounts GROUP BY type`);
    let debit = 0, credit = 0; for (const r of rows) (normalSide(r.type) === 'D' ? (debit += Number(r.s)) : (credit += Number(r.s)));
    return { debit, credit, balanced: debit === credit };
  }
  async replayBalance(id: string) {
    const a = await this.account(id); if (!a) throw new AppError('UNKNOWN_ACCOUNT', id, 404);
    const rows = await this.c.query(`SELECT side, COALESCE(SUM(amount),0) AS s FROM ledger_entries WHERE account_id = $1 GROUP BY side`, [id]);
    let b = 0; for (const r of rows) b += r.side === normalSide(a.type) ? Number(r.s) : -Number(r.s); return b;
  }
  async integrity() {
    const rows = await this.c.query(`SELECT a.id, a.type, a.balance, e.side, COALESCE(SUM(e.amount),0) AS s FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id GROUP BY a.id, a.type, a.balance, e.side`);
    const m = new Map<string, { stored: number; replayed: number }>();
    for (const r of rows) { const x = m.get(r.id) ?? { stored: Number(r.balance), replayed: 0 }; if (r.side) x.replayed += r.side === normalSide(r.type) ? Number(r.s) : -Number(r.s); m.set(r.id, x); }
    return { trial: await this.trialBalance(), mismatches: [...m].filter(([, v]) => v.stored !== v.replayed).map(([id, v]) => ({ id, ...v })) };
  }
  async sumBalances(prefix: string) { const r = await this.c.query(`SELECT COALESCE(SUM(balance),0) AS s FROM ledger_accounts WHERE id LIKE $1`, [prefix.replace(/[%_\\]/g, '\\$&') + '%']); return Number(r[0].s); }
}

const retryable = (e: any) => e?.code === '40001' || e?.code === '40P01' || (e instanceof AppError && e.code === 'UNIQUE_VIOLATION');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export class SqlDb implements Db {
  readonly kind: 'postgres' | 'sqlite'; private pool: Pool;
  constructor(pool: Pool) { this.pool = pool; this.kind = pool.dialect === 'pg' ? 'postgres' : 'sqlite'; }
  private repo(c: Conn): Repo {
    const d = this.pool.dialect, colls = Object.fromEntries(COLLECTION_NAMES.map(n => [n, new SqlColl(c, SPECS[n], d)]));
    return Object.assign({ ledger: new SqlLedger(c, d), lockUser: async (u: string) => { if (d === 'pg') await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [u]); } }, colls) as unknown as Repo;
  }
  async tx<T>(fn: (r: Repo) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const c = await this.pool.acquire();
      try {
        await c.query(this.pool.dialect === 'sqlite' ? 'BEGIN IMMEDIATE' : 'BEGIN');
        let out: T;
        try { out = await fn(this.repo(c)); }
        catch (e) { if (e instanceof AppError && e.commit) { await c.query('COMMIT'); throw e; } await c.query('ROLLBACK').catch(() => {}); throw e; }
        await c.query('COMMIT'); return out;
      } catch (e) {
        if (retryable(e) && attempt < 4) { await sleep(15 * attempt + Math.random() * 20); continue; }
        throw e;
      } finally { c.release(); }
    }
  }
  async health() { const c = await this.pool.acquire(); try { await c.query('SELECT 1 AS ok'); return true; } catch { return false; } finally { c.release(); } }
  async tryJobLock(name: string, fn: () => Promise<void>) {
    if (this.pool.dialect !== 'pg') { await fn(); return true; }
    const c = await this.pool.acquire();                                       // session-level advisory lock held on this dedicated connection
    try {
      const r = await c.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 1)) AS ok`, [name]);
      if (!r[0].ok) return false;
      try { await fn(); } finally { await c.query(`SELECT pg_advisory_unlock(hashtextextended($1, 1))`, [name]); }
      return true;
    } finally { c.release(); }
  }
  async close() { await this.pool.end(); }
}

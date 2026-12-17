// Test harness. TEST_DB=memory (default) | sqlite (exercises the SQL repository code) | postgres (needs DATABASE_URL; run with --test-concurrency=1).
import { DEFAULT_CONFIG, Waya } from '../src/waya.ts';
import { AdminService } from '../src/admin.ts';
import { MockPaystack, GatewayRouter } from '../src/gateway.ts';
import { MockProvider, StaticProviders } from '../src/providers.ts';
import { hmacSha512 } from '../src/crypto.ts';
import { MemoryDb } from '../src/store/memory.ts';
import { SqlDb } from '../src/store/sql.ts';
import { migrate } from '../src/store/migrate.ts';
import { Vault } from '../src/secrets.ts';
import { IntegrationService } from '../src/integrations.ts';
import { MemorySender, Messenger, ResendEmail, TermiiSms } from '../src/adapters/messaging.ts';
import type { Db, Repo } from '../src/store/types.ts';

export const MODE = process.env.TEST_DB ?? 'memory';
let pgPool: any; let n = 0;
export async function newDb(): Promise<Db> {
  if (MODE === 'memory') return new MemoryDb();
  if (MODE === 'sqlite') { const { createSqlitePool } = await import('../src/store/sqlite.ts'); const p = await createSqlitePool(); await migrate(p); return new SqlDb(p); }
  if (!process.env.DATABASE_URL) throw new Error('TEST_DB=postgres requires DATABASE_URL');
  if (!pgPool) { const { createPgPool } = await import('../src/store/pg.ts'); pgPool = await createPgPool(process.env.DATABASE_URL, { max: 10 }); await migrate(pgPool); }
  const c = await pgPool.acquire();
  try { await c.query(`TRUNCATE users, sessions, refresh_tokens, auth_tokens, deposits, webhook_events, transfers, products, payments, provider_txs, beneficiaries, refunds, refund_requests, idempotency_records, referrals, rewards, notifications, outbox, admin_users, admin_sessions, adjustments, audit_logs, settings, login_failures, integrations, kyc_records, risk_events, ledger_entries, ledger_txs, ledger_accounts CASCADE`); } finally { c.release(); }
  return new SqlDb(pgPool);
}
export async function setup(over: Record<string, unknown> = {}) {
  const clock = { t: Date.UTC(2026, 11, 14) }, mock = new MockPaystack(), provider = new MockProvider(), db = await newDb();
  const vault = new Vault({ id: 'test', key: Buffer.alloc(32, 7) }), ints = new IntegrationService(db, vault, () => clock.t, 0), sender = new MemorySender();
  const gateway = new GatewayRouter(ints, mock, mock);          // router with the mock as the only adapter
  const w = await Waya.create({ cfg: { ...DEFAULT_CONFIG, env: 'test', jwtSecret: 'j'.repeat(32), liveFunds: true, exposeDevTokens: true, providerTimeoutMs: 30, reconcileMinAgeMs: 0, ...over } as any, db, gateway, providers: new StaticProviders(provider), ints, messenger: new Messenger(ints, new ResendEmail(ints), new TermiiSms(ints), sender), seedCatalog: true, now: () => clock.t++ });
  const a = new AdminService(w, { ints, vault, require2fa: false });
  return { w, a, db, clock, gateway: mock, provider, ints, vault, sender, read: <T>(fn: (r: Repo) => Promise<T>) => db.tx(fn) };
}
export type Ctx = Awaited<ReturnType<typeof setup>>;
export async function mkUser(c: Ctx, username: string, referralCode?: string) {
  n++; const r = await c.w.register({ fullName: `Test ${username.replace(/[^a-zA-Z]/g, "")}`, username, email: `${username}@example.com`, phone: `080${String(10000000 + n)}`, password: 'correct-horse-9', referralCode });
  return { id: r.user.id, code: r.user.referralCode, vt: r.emailVerificationToken };
}
let k = 0; export const key = () => `idem-key-${++k}-${Math.random().toString(36).slice(2)}`;
export async function fund(c: Ctx, userId: string, amountKobo: number) { const d = await c.w.initiateFunding(userId, amountKobo, key()); c.gateway.settle(d.reference, 'success'); await c.w.verifyFunding(d.reference); return d; }
export const sign = (body: string) => hmacSha512('sk_test_secret', body);
export const rejects = async (p: Promise<unknown>, code: string) => { try { await p; } catch (e: any) { if (e.code !== code) throw new Error(`expected ${code}, got ${e.code}: ${e.message}`); return; } throw new Error(`expected rejection ${code}`); };
export const ADMIN_PW = 'admin-pass-12345';
export const mkAdmin = (c: Ctx, email = 'root@waya.test', role: any = 'SUPER_ADMIN') => c.a.createAdmin(email, ADMIN_PW, role);

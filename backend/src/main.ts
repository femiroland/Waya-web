// Entrypoint. Fails closed: refuses to start in production with mocks, test stores, weak secrets or plain-http origins.
import { createApi } from './server.ts';
import { DEFAULT_CONFIG, Waya } from './waya.ts';
import { AdminService } from './admin.ts';
import { openDb } from './store/index.ts';
import { Vault } from './secrets.ts';
import { IntegrationService } from './integrations.ts';
import { GatewayRouter, MockPaystack, PaystackGateway } from './gateway.ts';
import { DynamicProviders, MockProvider, StaticProviders } from './providers.ts';
import { VtpassProvider } from './adapters/vtpass.ts';
import { MemorySender, Messenger, ResendEmail, TermiiSms } from './adapters/messaging.ts';

const e = process.env, die = (m: string): never => { console.error(JSON.stringify({ level: 'fatal', msg: m })); process.exit(1); };
const env = (e.WAYA_ENV ?? 'development') as 'production' | 'staging' | 'development', prod = env === 'production', mocks = !prod && e.ALLOW_MOCKS !== 'false';
const jwtSecret = e.JWT_SECRET ?? ''; if (jwtSecret.length < 32) die('JWT_SECRET must be >= 32 characters');
const userOrigins = (e.CORS_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean), adminOrigins = (e.ADMIN_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
if (prod) {
  if (!e.DATABASE_URL?.startsWith('postgres')) die('production requires DATABASE_URL=postgres://…');
  if (!e.SECRETS_MASTER_KEY) die('production requires SECRETS_MASTER_KEY (openssl rand -base64 32)');
  if ([...userOrigins, ...adminOrigins].some(o => !o.startsWith('https://'))) die('production CORS origins must be https://');
  if (!adminOrigins.length) die('ADMIN_ORIGINS is required in production');
}
const db = await openDb(e.DATABASE_URL, { allowTestStores: !prod, ssl: e.DATABASE_SSL === 'true' });
const vault = Vault.fromEnv(e, !prod), ints = new IntegrationService(db, vault);
const dev = mocks ? new MemorySender() : null;
const providers = new DynamicProviders(ints, id => (id === 'vtpass' ? new VtpassProvider(ints) : null), ['vtpass'], mocks ? new StaticProviders(new MockProvider()) : null);
const gateway = new GatewayRouter(ints, new PaystackGateway(ints), mocks ? new MockPaystack(e.PAYSTACK_MOCK_SECRET ?? 'sk_test_local') : null);
const w = await Waya.create({ cfg: { ...DEFAULT_CONFIG, env, jwtSecret, liveFunds: e.LIVE_FUNDS_ENABLED === 'true', exposeDevTokens: !prod && e.EXPOSE_DEV_TOKENS === 'true' }, db, gateway, providers, ints, messenger: new Messenger(ints, new ResendEmail(ints), new TermiiSms(ints), dev), seedCatalog: mocks });
const admin = new AdminService(w, { ints, vault, require2fa: prod || e.ADMIN_REQUIRE_2FA === 'true' });
if (e.BOOTSTRAP_ADMIN_EMAIL && e.BOOTSTRAP_ADMIN_PASSWORD) { try { await admin.createAdmin(e.BOOTSTRAP_ADMIN_EMAIL, e.BOOTSTRAP_ADMIN_PASSWORD, 'SUPER_ADMIN'); console.log(JSON.stringify({ msg: 'bootstrap admin created — remove BOOTSTRAP_ADMIN_* from the environment now' })); } catch (x: any) { if (x.code !== 'EMAIL_TAKEN') throw x; } }
const server = createApi(w, admin, { userOrigins, adminOrigins, trustProxy: e.TRUST_PROXY === 'true', adminIpAllowlist: (e.ADMIN_IP_ALLOWLIST ?? '').split(',').map(s => s.trim()).filter(Boolean), ipSalt: jwtSecret.slice(0, 8), log: l => console.log(JSON.stringify(l)) });

// Background jobs (one instance at a time via a database advisory lock).
const every = (name: string, ms: number, fn: () => Promise<unknown>) => setInterval(() => { db.tryJobLock(name, async () => { await fn(); }).catch(err => console.error(JSON.stringify({ level: 'error', job: name, err: String(err?.message ?? err).slice(0, 200) }))); }, ms).unref();
every('reconcile', 60_000, () => w.reconcile()); every('outbox', 15_000, () => w.flushOutbox()); every('rewards', 3600_000, () => w.expireRewards());
process.on('unhandledRejection', err => console.error(JSON.stringify({ level: 'error', unhandledRejection: String((err as Error)?.message ?? err).slice(0, 300) })));
server.listen(Number(e.PORT ?? 8080), () => console.log(JSON.stringify({ msg: 'Waya API listening', port: Number(e.PORT ?? 8080), env, db: db.kind, mocks, liveFunds: w.cfg.liveFunds })));
const stop = () => { server.close(() => db.close().finally(() => process.exit(0))); setTimeout(() => process.exit(1), 10_000).unref(); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);

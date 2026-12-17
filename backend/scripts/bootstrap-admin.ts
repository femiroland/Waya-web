// Create the first SUPER_ADMIN: DATABASE_URL=… JWT_SECRET=… ADMIN_EMAIL=you@x.com ADMIN_PASSWORD='12+ chars' npm run bootstrap-admin
import { openDb } from '../src/store/index.ts'; import { DEFAULT_CONFIG, Waya } from '../src/waya.ts'; import { AdminService } from '../src/admin.ts'; import { MockPaystack } from '../src/gateway.ts'; import { StaticProviders, MockProvider } from '../src/providers.ts';
const e = process.env; if (!e.ADMIN_EMAIL || !e.ADMIN_PASSWORD || !e.DATABASE_URL) { console.error('ADMIN_EMAIL, ADMIN_PASSWORD and DATABASE_URL are required'); process.exit(1); }
const db = await openDb(e.DATABASE_URL, { allowTestStores: false, ssl: e.DATABASE_SSL === 'true' });
const w = new Waya({ cfg: { ...DEFAULT_CONFIG, env: 'production', jwtSecret: e.JWT_SECRET ?? 'x'.repeat(32) }, db, gateway: new MockPaystack(), providers: new StaticProviders(new MockProvider()) });   // adapters unused here
await new AdminService(w).createAdmin(e.ADMIN_EMAIL, e.ADMIN_PASSWORD, 'SUPER_ADMIN'); console.log('SUPER_ADMIN created. Sign in at the admin site; you will be asked to enrol an authenticator app.'); await db.close();

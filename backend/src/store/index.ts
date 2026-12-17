import { MemoryDb } from './memory.ts';
import { SqlDb } from './sql.ts';
import { migrate } from './migrate.ts';
import type { Db } from './types.ts';
export * from './types.ts';
export { MemoryDb, SqlDb, migrate };
/** Opens the configured store. postgres:// → PostgreSQL (migrated on start); sqlite: and memory: are for tests only. */
export async function openDb(url: string | undefined, o: { allowTestStores: boolean; ssl?: boolean }): Promise<Db> {
  if (!url || url === 'memory:') { if (!o.allowTestStores) throw new Error('DATABASE_URL (postgres://…) is required'); return new MemoryDb(); }
  if (url.startsWith('sqlite:')) { if (!o.allowTestStores) throw new Error('SQLite is test-only'); const { createSqlitePool } = await import('./sqlite.ts'); const p = await createSqlitePool(url.slice(7) || ':memory:'); await migrate(p); return new SqlDb(p); }
  const { createPgPool } = await import('./pg.ts'); const p = await createPgPool(url, { ssl: o.ssl }); await migrate(p); return new SqlDb(p);
}

// Forward-only SQL migrations with checksums. NNN_name.sql = portable ({{BIGINT}}/{{JSON}}/{{SERIAL}} tokens); NNN_name.pg.sql = PostgreSQL only.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from './sql.ts';

const TOK = { pg: { BIGINT: 'bigint', JSON: 'jsonb', SERIAL: 'bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY' }, sqlite: { BIGINT: 'integer', JSON: 'text', SERIAL: 'integer PRIMARY KEY AUTOINCREMENT' } };
export async function migrate(pool: Pool, dir = new URL('../../db/migrations', import.meta.url).pathname): Promise<string[]> {
  const files = readdirSync(dir).filter(f => f.endsWith('.sql')).filter(f => pool.dialect === 'pg' || !f.endsWith('.pg.sql')).sort();
  const c = await pool.acquire(), applied: string[] = [];
  try {
    if (pool.dialect === 'pg') await c.query(`SELECT pg_advisory_lock(727274)`);          // one migrator at a time across instances
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at bigint NOT NULL)`);
    const done = new Map((await c.query(`SELECT version, checksum FROM schema_migrations`)).map((r: any) => [r.version, r.checksum]));
    for (const f of files) {
      const raw = readFileSync(join(dir, f), 'utf8'), sum = createHash('sha256').update(raw).digest('hex');
      if (done.has(f)) { if (done.get(f) !== sum) throw new Error(`migration ${f} was modified after being applied`); continue; }
      const t = TOK[pool.dialect], sql = raw.replace(/\{\{(\w+)\}\}/g, (_, k) => (t as any)[k]);
      await c.query('BEGIN');
      try { await c.query(sql); await c.query(`INSERT INTO schema_migrations (version, checksum, applied_at) VALUES ($1,$2,$3)`, [f, sum, Date.now()]); await c.query('COMMIT'); applied.push(f); }
      catch (e) { await c.query('ROLLBACK').catch(() => {}); throw new Error(`migration ${f} failed: ${(e as Error).message}`); }
    }
  } finally { if (pool.dialect === 'pg') await c.query(`SELECT pg_advisory_unlock(727274)`).catch(() => {}); c.release(); }
  return applied;
}

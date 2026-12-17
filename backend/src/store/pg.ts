// PostgreSQL pool (node-postgres). `pg` is loaded lazily so unit tests and the memory/SQLite paths need no install.
import { AppError } from '../core.ts';
import type { Conn, Pool } from './sql.ts';

export async function createPgPool(url: string, o: { max?: number; ssl?: boolean } = {}): Promise<Pool> {
  const mod: any = await import('pg'); const pg = mod.default ?? mod;
  pg.types.setTypeParser(20, (v: string) => Number(v));            // int8 -> number (kobo and epoch-ms are < 2^53)
  const pool = new pg.Pool({ connectionString: url, max: o.max ?? 10, ssl: o.ssl ? { rejectUnauthorized: true } : undefined,
    connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 20000, idle_in_transaction_session_timeout: 30000 });
  pool.on('error', (e: Error) => console.error('[pg pool]', e.message));
  return {
    dialect: 'pg',
    async acquire(): Promise<Conn> {
      const c = await pool.connect();
      return {
        async query(sql: string, params?: any[]) {
          try { return (await c.query(sql, params)).rows; }
          catch (e: any) { if (e.code === '23505') throw new AppError('UNIQUE_VIOLATION', e.detail ?? e.message, 409); throw e; }
        },
        release() { c.release(); },
      };
    },
    async end() { await pool.end(); },
  };
}

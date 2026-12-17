// SQLite shim — TEST/SANDBOX ONLY (never used in production). It lets the whole SQL repository code path run without a PostgreSQL server.
// It proves our repository logic, NOT PostgreSQL-specific behaviour (row locks, advisory locks, triggers) — CI runs the suite on real PostgreSQL too.
import { AppError } from '../core.ts';
import type { Conn, Pool } from './sql.ts';

export async function createSqlitePool(file = ':memory:'): Promise<Pool> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file); db.exec('PRAGMA foreign_keys = ON');
  let gate: Promise<void> = Promise.resolve();
  const conn = (): Conn => ({
    async query(sql: string, params: any[] = []) {
      const s = sql.replace(/\$(\d+)/g, '?$1');
      const p = params.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
      try {
        const head = s.replace(/^(\s*--[^\n]*\n)*\s*/, '');
        if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(head) || (!p.length && !/^(SELECT|WITH)/i.test(head))) { db.exec(s); return []; }
        return db.prepare(s).all(...p) as any[];
      } catch (e: any) {
        if (/UNIQUE constraint failed|PRIMARY KEY/i.test(String(e.message)) || e.errcode === 1555 || e.errcode === 2067) throw new AppError('UNIQUE_VIOLATION', String(e.message), 409);
        throw e;
      }
    },
    release() {},
  });
  return {
    dialect: 'sqlite',
    async acquire() { let release!: () => void; const prev = gate; gate = new Promise<void>(r => (release = r)); await prev; const c = conn(); return { query: c.query, release: () => release() }; },
    async end() { db.close(); },
  };
}

import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { generateBaseDdl } from '../src/store/schema.ts';
import { base32Decode, base32Encode, totpAt, totpVerify } from '../src/crypto.ts';
import { createSqlitePool } from '../src/store/sqlite.ts';
import { migrate } from '../src/store/migrate.ts';

test('committed migration 001 matches the schema definition (no drift)', () => {
  assert.equal(readFileSync(new URL('../db/migrations/001_init.sql', import.meta.url), 'utf8'), generateBaseDdl());
});
test('TOTP matches RFC 6238 test vectors and tolerates ±1 step only', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890')); assert.equal(base32Decode(secret).toString(), '12345678901234567890');
  assert.equal(totpAt(secret, 59_000), '287082'); assert.equal(totpAt(secret, 1111111109_000), '081804'); assert.equal(totpAt(secret, 2000000000_000), '279037');
  assert.ok(totpVerify(secret, '287082', 59_000)); assert.ok(totpVerify(secret, '287082', 59_000 + 30_000)); assert.ok(!totpVerify(secret, '287082', 59_000 + 120_000)); assert.ok(!totpVerify(secret, 'abcdef', 59_000));
});
test('migrations: applied once, in order, checksummed; editing an applied migration is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-')), src = new URL('../db/migrations/', import.meta.url).pathname;
  for (const f of readdirSync(src)) copyFileSync(join(src, f), join(dir, f));
  const pool = await createSqlitePool(); const first = await migrate(pool, dir); assert.deepEqual(first.slice(0, 2), ['001_init.sql', '002_ledger.sql']); assert.deepEqual(await migrate(pool, dir), []);
  writeFileSync(join(dir, '002_ledger.sql'), readFileSync(join(dir, '002_ledger.sql'), 'utf8') + '\n-- tampered\n'); await assert.rejects(migrate(pool, dir), /modified after being applied/);
  writeFileSync(join(dir, '004_bad.sql'), 'CREATE TABLE x (id text); SELECT nope FROM missing;'); copyFileSync(join(src, '002_ledger.sql'), join(dir, '002_ledger.sql')); await assert.rejects(migrate(pool, dir), /004_bad.sql failed/);
  await pool.end();
});
test('the PostgreSQL hardening migration defines the integrity triggers it promises', () => {
  const sql = readFileSync(new URL('../db/migrations/003_pg_hardening.pg.sql', import.meta.url), 'utf8');
  for (const t of ['ledger_txs_immutable', 'ledger_entries_immutable', 'audit_logs_immutable', 'ledger_entries_balanced']) assert.ok(sql.includes(t), t); assert.match(sql, /DEFERRABLE INITIALLY DEFERRED/);
});

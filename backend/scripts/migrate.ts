// Apply pending migrations: DATABASE_URL=postgres://… npm run migrate
import { createPgPool } from '../src/store/pg.ts'; import { migrate } from '../src/store/migrate.ts';
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
const pool = await createPgPool(process.env.DATABASE_URL, { ssl: process.env.DATABASE_SSL === 'true' }); const done = await migrate(pool); console.log(done.length ? `applied: ${done.join(', ')}` : 'database is up to date'); await pool.end();

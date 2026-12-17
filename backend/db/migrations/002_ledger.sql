-- Double-entry ledger. Entries are immutable (see 003_pg_hardening.pg.sql for the database-level enforcement on PostgreSQL).
CREATE TABLE ledger_accounts (
  id text PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('asset','liability','expense','equity','revenue')),
  owner_id text,
  no_overdraft smallint NOT NULL DEFAULT 0,
  balance {{BIGINT}} NOT NULL DEFAULT 0,
  CONSTRAINT ledger_no_negative CHECK (no_overdraft = 0 OR balance >= 0)
);
CREATE INDEX ledger_accounts_owner ON ledger_accounts (owner_id);
CREATE TABLE ledger_txs (
  id text PRIMARY KEY,
  ref text NOT NULL UNIQUE,
  kind text NOT NULL,
  meta {{JSON}} NOT NULL,
  at {{BIGINT}} NOT NULL
);
CREATE INDEX ledger_txs_at ON ledger_txs (at);
CREATE TABLE ledger_entries (
  seq {{SERIAL}},
  tx_id text NOT NULL REFERENCES ledger_txs (id),
  account_id text NOT NULL REFERENCES ledger_accounts (id),
  side text NOT NULL CHECK (side IN ('D','C')),
  amount {{BIGINT}} NOT NULL CHECK (amount > 0)
);
CREATE INDEX ledger_entries_account ON ledger_entries (account_id);
CREATE INDEX ledger_entries_tx ON ledger_entries (tx_id);

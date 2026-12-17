-- PostgreSQL-only integrity enforcement. The application also validates all of this; these are the second line of defence.
CREATE FUNCTION waya_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER ledger_txs_immutable BEFORE UPDATE OR DELETE ON ledger_txs FOR EACH ROW EXECUTE FUNCTION waya_forbid_mutation();
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION waya_forbid_mutation();
CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION waya_forbid_mutation();
CREATE TRIGGER provider_txs_immutable BEFORE UPDATE OR DELETE ON provider_txs FOR EACH ROW EXECUTE FUNCTION waya_forbid_mutation();

-- Every ledger transaction must balance at COMMIT (deferred so all its entries can be inserted first).
CREATE FUNCTION waya_check_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT COALESCE(SUM(CASE side WHEN 'D' THEN amount ELSE -amount END), 0) FROM ledger_entries WHERE tx_id = NEW.tx_id) <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced', NEW.tx_id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waya_check_balanced();

-- Maker != checker for wallet adjustments is enforced by the application (adjustments live in the JSON document).
-- Suggested hardening (run by your DBA, role names are deployment specific):
--   REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM waya_app;
--   GRANT DELETE ON auth_tokens, sessions, refresh_tokens, admin_sessions, login_failures, outbox, idempotency_records TO waya_app;

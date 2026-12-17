# Comparison: GitHub `main` vs the uploaded `waya-full.zip` vs your brief

| | GitHub `main` (before) | `waya-full.zip` | This delivery |
|---|---|---|---|
| Frontend | Prototype, all state in `localStorage`; fake ₦48,250 on signup; random order outcomes; KYC auto-upgrade; admin console visible to every user | Wired to an API; flights/hotels removed; **Send-by-username** page added; admin removed from customer bundle | Zip UI kept **exactly** (no HTML/CSS change). JS only: refresh-token renewal, live product catalogue, email verify/reset links |
| Backend | none | In-memory TypeScript core: ledger, transfers, bills, referrals, RBAC, 30 tests. **Lost everything on restart**; mocks only; no real Paystack/VTU; no admin UI; `schema.sql` never executed | PostgreSQL persistence + migrations; real Paystack and VTpass adapters; admin-managed keys; admin console; 88 tests |
| Where it matched your brief | Landing page copy, branding | Double-entry ledger, kobo integers, idempotency, hold/settle/release, never-fail-on-timeout rule, maker–checker adjustments | All of the zip's financial logic **preserved** (same ledger rules, same state machine); re-implemented over a storage layer |
| Where it did not | Everything financial | Persistence, real gateway/providers, admin dashboard, 2FA, KYC/OTP/email/SMS, deployment | See `CHECKLIST.md` |

## Defects found in the zip and fixed
- **Webhook could lose a payment:** the event was marked "seen" before verification; if Paystack's API was briefly down the customer was never credited. Now marked processed only after a verified outcome; failures return non-2xx so Paystack redelivers.
- **Concurrency was "one Node process" only.** Now row locks (ordered, deadlock-free), per-user advisory locks, unique-key idempotency with automatic retry — safe across several API instances.
- Provider responses were not persisted → now an append-only `provider_txs` log (credentials never stored in it).
- Access tokens lived 1 h with no rotation → 15 min + rotating refresh tokens with theft detection.
- Admin had no 2FA / step-up → TOTP, password re-entry for sensitive actions, separate origin + CORS.
- Rate limiter trusted the left-most `X-Forwarded-For` (spoofable) → uses the trusted proxy hop.
- Names accepted HTML → letters-only validation (frontend also escapes output).
- Added: tier limits, transaction monitoring flags, account restrictions, ABANDONED payment state, amount-mismatch resolution, commission/revenue accounting, user refund requests, reversals.

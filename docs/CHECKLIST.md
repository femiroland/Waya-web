# Master completion checklist

Legend: ✅ **COMPLETED AND VERIFIED** (executed, evidence named) · 🟡 **IMPLEMENTED BUT NOT VERIFIED** · 🟠 **PARTIAL** · ⛔ **BLOCKED BY EXTERNAL DEPENDENCY** · ❌ **NOT IMPLEMENTED**

**Evidence executed in the build environment:** `tsc` clean · **88/88 tests pass on the in-memory store and 88/88 on the SQL repository (SQLite shim)** · 18-step real-browser run (Chromium) of the customer app and the admin console against the real API. **Not executed here (no PostgreSQL server, no network):** anything that needs real PostgreSQL or a real third-party API — CI runs the suite on PostgreSQL 16 (`.github/workflows/ci.yml`).

| # | Requirement | Status | Notes / evidence |
|---|---|---|---|
| 1 | Audit of repo, mocks, inconsistencies | ✅ | `COMPARISON.md` |
| 2 | Product scope: no bank transfer / withdrawal / hotels / flights; internal username transfers | ✅ | No such routes exist (`openapi.json`); transfers `money.test.ts`; browser run |
| 2 | Frontend design unchanged | ✅ | Only `api.js` + `app.js` differ from your zip; `index.html`/CSS byte-identical |
| 3 | PostgreSQL: pool, migrations, schema, indexes, FKs, CHECKs | 🟡 | Same repository code runs on SQLite in tests (✅); PG driver/jsonb/locks/triggers need CI |
| 3 | Persistence of users, wallets, tx, transfers, beneficiaries, referrals, admin, audit, payments, provider responses | ✅ (SQL repo) / 🟡 (on PG) | every record type has a table; restart-survival test = SQLite file store |
| 3 | Atomic tx, locking, idempotency, duplicate prevention, concurrency | ✅ in-process / 🟡 multi-instance | 10-way concurrent transfers, duplicate buys/refunds/webhooks, opposite-direction transfers; PG row/advisory locks unverified |
| 3 | Backup & recovery procedures | 🟠 | `DEPLOYMENT.md`; restore drill not performed |
| 4 | Double-entry ledger, kobo ints, holds/settle/release/refund/reversal, failed/pending, immutability, reconciliation | ✅ | `ledger/bills/money.test.ts`; immutability triggers on PG 🟡 |
| 4 | No path for admins/processes to change balances outside ledger ops | ✅ | no balance-writing endpoint; adjustments need maker≠checker + step-up |
| 5 | Paystack init / verify / webhook+signature / idempotency / failed / abandoned / reconciliation / secure refs | ✅ vs fake · 🟡 vs live | `adapters.test.ts` |
| 5 | Credentials via env | ➜ **admin panel** (your request) | encrypted, write-only, rotatable |
| 6 | Provider evaluation (VTpass / VTU.ng / Paybeta) | ✅ | `INTEGRATIONS.md` (pricing unavailable publicly) |
| 6 | Modular provider port, priority routing, validation, status query, timeout/pending rules, refunds | ✅ | no blind retries; unknown ≠ failed |
| 6 | VTpass adapter (airtime, data, electricity, cable, exam) | ✅ vs fake · 🟡 vs live | sandbox run required |
| 6 | Paybeta, VTU.ng adapters | ❌ | keys can be stored; cannot be enabled until built |
| 6 | Betting-wallet funding provider | ⛔ | no evaluated provider supports it among the three; products hidden until one is chosen |
| 6 | Mocks only in dev/test | ✅ | production refuses to boot with mocks |
| 7 | Admin dashboard (separate app): dashboard, users, wallets/ledger, transactions, refunds, providers, referrals, admins, audit, settings, keys, compliance, products | ✅ | browser run; no QR image for 2FA (manual key), basic pagination |
| 7 | Money actions need permission + immutable audit | ✅ | `admin.test.ts` |
| 8 | Registration, login, hashing, email verify, phone OTP, reset, sessions, rotation, recovery, rate limit, lockout, logout | ✅ | `auth.test.ts` |
| 8 | Real email/SMS providers | ✅ vs fake · ⛔ credentials | Resend, Termii |
| 8 | Customer-UI buttons for refund request / phone OTP / change password | 🟠 | APIs done; UI untouched per your instruction |
| 9 | KYC architecture (tiers, limits, records, restrictions, monitoring, audit) | ✅ | |
| 9 | BVN/NIN verification live | ⛔ | needs licensed partner + adapter; never simulated |
| 10 | Security review + hardening | ✅ | `SECURITY.md`; no external pen-test |
| 11 | Automated tests incl. duplicates, insufficient balance, timeouts, partial failures, concurrency, refund repeats, admin authz | ✅ | 88 tests; "database interruptions" covered as gateway outage + rollback, not a killed PG connection 🟠 |
| 12 | Deploy config, env docs, health checks, logging, backup/rollback docs | ✅ docs · 🟡 untried | `render.yaml`, `Dockerfile`, `DEPLOYMENT.md` (image not built here) |
| 12 | Error reporting service | 🟠 | structured logs only |
| – | `package-lock.json` | ❌ | could not be generated offline — run `npm install` once and commit it |

## Phase reports
1 **Audit** — done (`COMPARISON.md`). 2 **PostgreSQL** — storage layer, 3 migrations, retry/locking, drift test. 3 **Ledger** — preserved; added commission revenue, reversals, integrity check. 4 **Paystack** — adapter, router, safety rules, mismatch workflow. 5 **Providers** — port, router, VTpass, catalogue sync/approval, evaluation. 6 **Admin** — API + separate console. 7 **Auth/email/SMS/KYC** — refresh rotation, OTP, outbox, adapters, KYC port. 8 **Security** — see `SECURITY.md`. 9 **Tests** — 88 + browser run. 10 **Deployment** — docs + config.

## Decisions & inputs only you can provide
1. Licensed-partner / regulatory approval, then `LIVE_FUNDS_ENABLED=true` (placeholder tier limits ₦50k/₦200k/₦5m daily — confirm with your compliance partner). 2. Paystack + VTpass accounts/keys (entered in the admin panel). 3. Betting provider choice. 4. KYC partner. 5. Resend/Termii accounts + Termii sender-ID registration. 6. Domains: `api.` and `admin.` subdomains. 7. Commission/pricing terms per provider.

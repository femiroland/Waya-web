# Security review (what was inspected, what is enforced)

| Area | Control | Evidence |
|---|---|---|
| Auth | scrypt password hashes (per-user salt), equal-cost login for unknown users, lockout after 5 failures (15 min), failed logins audited, 15-min access tokens, rotating refresh tokens with reuse → whole-family revocation, password change/reset revoke sessions, email + SMS OTP (5 tries, 10 min, 60 s resend) | `auth.test.ts`, `security.test.ts` |
| Admin | separate identity, audience and CORS origin; TOTP 2FA mandatory in production; enrol-only sessions are fenced; password step-up for keys/admins/settings/reversals/approvals; RBAC (5 roles); maker–checker adjustments; last-super-admin protection; optional IP allow-list | `admin.test.ts`, `http.test.ts` |
| Money integrity | integer kobo; balanced double entry; no negative balances; unique ledger references; idempotency keys per user/operation; ordered row locks + advisory locks; credit only from server-side gateway verification; amount/currency check; provider uncertainty never marks failure; no endpoint can write a balance | `money/bills/ledger.test.ts` |
| Immutability | append-only ledger, audit log, provider log — **PostgreSQL triggers** + app layer; deferred "entries must balance" trigger | `003_pg_hardening.pg.sql` *(verified only by CI on PostgreSQL)* |
| Secrets | AES-256-GCM, AAD-bound, master key only in env, write-only API, audit without values, rotation + re-encrypt | `integrations.test.ts` |
| Injection / XSS | parameterised SQL only; identifiers from a fixed whitelist; hostile-input tests; admin UI escapes everything and ships a strict CSP with no inline script/style; API responses are JSON with `nosniff`, `frame-ancestors 'none'`, `no-store` | `security.test.ts`, browser smoke |
| CSRF | tokens are `Authorization: Bearer` headers in `sessionStorage` (no cookies) so classic CSRF does not apply; CORS is an allow-list, admin and customer origins are separate | `http.test.ts` |
| Webhooks | HMAC-SHA512 over the raw body, constant-time compare; provider callbacks are only a hint to re-query | `adapters.test.ts`, `http.test.ts` |
| Environment safety | production refuses to start with mocks, SQLite/memory store, weak/missing secrets, http origins; live keys refused outside production; test keys refused with live money on | `security.test.ts`, `adapters.test.ts` |
| Rate limiting | per-IP, stricter on auth endpoints, trusted-proxy aware | `http.test.ts` |
| Data minimisation | BVN/NIN never stored raw; user lookup exposes only username + display name; responses are shaped (no provider ids, phone, meta) | tests |

**Residual risks / your actions:** run `npm audit` after first install and commit `package-lock.json` (none generated offline); restrict the DB role (`REVOKE DELETE, TRUNCATE`, see migration 003 comments); in-memory rate limits are per instance; no Paystack source-IP allow-list (signature only); no penetration test has been performed; NDPA/data-retention policy is not implemented in code.

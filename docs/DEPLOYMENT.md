# Deployment, operations, backup, rollback

## 1. Order of operations (important)
1. **API + database first** (customer site on `main` will call it). 2. Admin site. 3. Merge the PR → Vercel redeploys the customer site.
The new customer frontend calls `https://api.usewaya.com` (`public/assets/js/config.js`); until that API is live, the merged site would show errors.

## 2. API (Render blueprint, or any Docker host)
1. Render → New → Blueprint → select this repo (`render.yaml`: web service + managed PostgreSQL 16). Choose a Postgres plan with point-in-time recovery.
2. Set secrets: `SECRETS_MASTER_KEY` (`openssl rand -base64 32` — **store a copy in your password manager; without it saved keys are unreadable**). `JWT_SECRET` is generated. See `backend/.env.example` for everything else.
3. Custom domain `api.usewaya.com`. `TRUST_PROXY=true`.
4. First boot applies migrations automatically (`npm run migrate` does it manually). Create the first admin: in the Render shell `ADMIN_EMAIL=… ADMIN_PASSWORD=… npm run bootstrap-admin`.
5. `LIVE_FUNDS_ENABLED` stays **false** until your regulatory/licensed-partner approvals are done. Admins can pause money movement from Settings (kill-switch) but cannot enable it beyond this server flag.

## 3. Admin console
Vercel → New Project → same repo → **Root Directory `admin`** → domain `admin.usewaya.com`. Edit `admin/config.js` API URL if different; `admin/vercel.json` carries a strict CSP (change `connect-src` if your API host differs). Optionally set `ADMIN_IP_ALLOWLIST`. First sign-in forces authenticator enrolment (production).

## 4. Go-live checklist
Paystack live keys saved (mode `live`) · webhook registered · one real ₦100 test funding · VTpass live keys, IP whitelisted, catalogue approved · one real airtime purchase · email + SMS enabled and a verification message received · reconciliation report clean · `LIVE_FUNDS_ENABLED=true` · monitor first day.

## 5. Monitoring
`GET /health/live` (process), `GET /health/ready` (database). Logs are single-line JSON on stdout (request id, route, status, ms, hashed IP; **no bodies, headers or tokens**). Ship them to your log drain; alert on `"level":"error"`, 5xx rate, `/health/ready` ≠ 200, admin *Needs attention* counts, and the ledger integrity check (Wallets & ledger → *Run integrity check*) which must report 0 mismatches. Background jobs (reconcile 60 s, outbox 15 s, reward expiry 1 h) are single-instance via a database advisory lock. Error-tracking SDKs (e.g. Sentry) are not bundled — add one in `main.ts` if wanted.

## 6. Backups & recovery
- Rely on managed PostgreSQL automated backups + PITR; add a nightly logical dump to separate storage: `pg_dump --format=custom --no-owner "$DATABASE_URL" > waya-$(date +%F).dump` (encrypt, 30-day retention).
- Restore drill (do it quarterly, **before launch**): create an empty database → `pg_restore --no-owner -d <new_url> waya.dump` → start the API against it → run *integrity check* (must show 0 mismatches and a balanced trial balance).
- The ledger is append-only (database triggers on PostgreSQL) so recovery never needs "repair" of history. Also back up `SECRETS_MASTER_KEY` separately.

## 7. Rollback
- **Code:** redeploy the previous image (Render → Deploys → Rollback). Migrations are forward-only and additive; the previous release keeps working with the newer schema. Never edit an applied migration (checksums refuse it) — add a new one.
- **Frontend:** Vercel → Deployments → Promote previous.
- **Emergency stop:** admin Settings → untick *Money movement enabled* (instant, all instances within seconds), or set `LIVE_FUNDS_ENABLED=false` and restart.

## 8. Known operating limits (V1)
Per-instance in-memory rate limiting (put a WAF/edge limiter in front when running >1 instance) · dashboard aggregates computed on request · the single `provider_settlement` ledger row serialises settlements (fine for hundreds/min; shard before thousands/min) · no automatic provider fail-over (priority + manual switch only).

# Waya

**Pay Bills for Anyone, Anywhere.** Airtime, data, electricity, cable TV, exam PINs and betting-wallet funding for Nigeria, plus instant **internal** username-to-username wallet transfers (Waya balance only — no bank transfers, no withdrawals).

| Folder | What it is | Deploy to |
|---|---|---|
| `public/` | Customer web app (static, unchanged design) | Vercel (existing project, repo root) |
| `admin/` | Separate admin console (own origin, own sessions, 2FA) | Vercel — new project, **Root Directory = `admin`** |
| `backend/` | API: PostgreSQL ledger, Paystack, provider adapters, admin API | Render / Fly / Railway (`render.yaml` included) |
| `docs/` | Checklist, comparison, integrations, deployment, security | — |

## Run it locally (no database, no keys needed)
```bash
cd backend
JWT_SECRET=$(openssl rand -base64 48) CORS_ORIGINS=http://localhost:3000 ADMIN_ORIGINS=http://localhost:3001 \
BOOTSTRAP_ADMIN_EMAIL=you@example.com BOOTSTRAP_ADMIN_PASSWORD='a-long-password-12+' \
ALLOW_MOCKS=true EXPOSE_DEV_TOKENS=true LIVE_FUNDS_ENABLED=true node src/main.ts      # sandbox mocks, in-memory store
npx serve ../public -l 3000     # customer app   → http://localhost:3000
npx serve ../admin  -l 3001     # admin console  → http://localhost:3001
```
Sandbox mode is labelled in every receipt and can never run in production (the server refuses to boot).

## Tests
```bash
cd backend && npm install
npm test               # 88 tests, in-memory store
npm run test:sqlite    # same 88 tests through the SQL repository code
DATABASE_URL=postgres://… npm run test:pg   # same suite on real PostgreSQL (CI does this automatically)
npm run typecheck
```
Read **`docs/CHECKLIST.md`** first: it states exactly what is verified, what is not, and what is blocked on you.

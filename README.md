# Waya

Utilities and lifestyle payments for Nigeria — airtime, data, electricity, cable TV, exam PINs, betting, flights and hotels, paid from one naira balance.

**Live:** https://usewaya.com

> **Status: front-end prototype.** Sign-up, balances, payments, KYC, referrals and the admin console are simulated in the browser (`localStorage`). No real money moves and no data leaves the device. The backend and admin configuration come next.

## Structure

```
waya/
├── public/                 # Everything Vercel serves
│   ├── index.html          # Landing, sign-up/sign-in and the app (hash routes)
│   ├── 404.html
│   ├── robots.txt
│   ├── sitemap.xml
│   └── assets/
│       ├── css/styles.css
│       ├── js/app.js
│       └── img/favicon.svg
├── vercel.json             # Output dir, redirects, security + cache headers
├── package.json            # Local dev + deploy scripts (no build step)
└── README.md
```

## Routes

| Route | Screen |
|---|---|
| `/` | Landing page |
| `/#login` | Create account / sign in |
| `/#app` | Overview (balance, KPIs, spending, quick pay) |
| `/#buy` | New payment |
| `/#history` | Orders |
| `/#refer` | Rewards / referrals |
| `/#account` | Account center (profile, security, KYC) |
| `/#admin` | Admin console (prototype) |
| `/r/CODE` | Referral link → opens sign-up with the code prefilled |

## Run locally

```bash
npm run dev        # http://localhost:3000
```

## Deploy

1. Push this folder to a new GitHub repository:
   ```bash
   git init && git add . && git commit -m "Waya web v0.1"
   git branch -M main
   git remote add origin https://github.com/<you>/waya-web.git
   git push -u origin main
   ```
2. In Vercel: **Add New → Project → Import** the repo. Framework preset: **Other**. No build command. Output directory is set in `vercel.json`.
3. **Settings → Domains:** add `usewaya.com` and `www.usewaya.com`, then set the DNS records Vercel shows at your registrar. `www` is redirected to the apex domain.

## Before going live

- Add `public/assets/img/og.png` (1200×630) for link previews.
- Replace sample content (reviews, referral reward amounts, tier limits) with approved figures.
- Terms, Privacy and Refund policy links are placeholders.
- Holding customer balances requires a licensed partner (bank / PSP); confirm the copy in the FAQ matches your arrangement.

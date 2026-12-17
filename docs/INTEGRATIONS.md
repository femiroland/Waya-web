# Integrations & API keys (managed in the admin panel)

**You never put Paystack / provider / email / SMS keys in environment variables or code.** Sign in to the admin console → **API keys & integrations**. Keys are:
- encrypted with AES-256-GCM (key = `SECRETS_MASTER_KEY`, kept only in the host's secret manager), bound to their field name;
- **write-only** (the panel shows `•••• last4`; the API never returns a value);
- changeable at any time — adapters read them per request (≈15 s cache), no redeploy;
- changed only by SUPER_ADMIN, after password re-entry, and logged in the audit trail (field names only, never values);
- mode-checked: a Paystack `sk_test_` key cannot be saved in *live* mode and vice-versa; live keys are refused outside production; test keys are refused while live money is on in production.

## Paystack (wallet funding) — implemented
Set mode, secret key, optional public key and **Return URL** (`https://usewaya.com/` — no `#`). Then in the Paystack dashboard set the webhook URL to `https://<api-host>/api/v1/webhooks/paystack`. Flow: initialize (kobo) → customer pays → webhook **and/or** return-page verify → server calls Paystack *verify* → credit only if status=success, currency NGN and amount matches. Mismatches go to the admin "AMOUNT_MISMATCH" queue. Abandoned payments are re-checked for 24 h.
Verified here against a faithful fake only (request shape, headers, kobo amounts, status mapping, signature HMAC-SHA512) — **run one Paystack test-mode payment before going live.**

## Utility providers — evaluation
| Provider | Airtime | Data | Electricity | Cable | Exam PINs | Betting | Customer validation | Auth | Status |
|---|---|---|---|---|---|---|---|---|---|
| **VTpass** | ✔ | ✔ | ✔ (prepaid/postpaid) | ✔ DStv/GOtv/StarTimes | ✔ WAEC (JAMB needs profile ID) | ✘ | meter, smartcard, JAMB | `api-key` + `public-key`(GET) / `secret-key`(POST), IP whitelist | **Adapter built** |
| **Paybeta** | ✔ | ✔ | ✔ | ✔ | ✔ (per its site) | not confirmed from its docs | per docs | `P-API-KEY` header, sandbox env | Slot ready, adapter not built |
| **VTU.ng** | ✔ | ✔ | ✔ | ✔ | ✘ in its API docs | ✘ | ✔ | username/password in query string (weaker) | Slot ready, adapter not built |
| Betting candidates | — | — | — | — | — | Monnify Bills, Hydrogen VAS, Nomba (documented betting products) | ✔ | — | **Gap: pick one** |

Pricing/commission schedules are not public — get them in writing (they are a business decision). Sources: VTpass documentation (vtpass.com/documentation), docs.paybeta.ng, vtu.ng API page, Monnify/Hydrogen/Squad developer docs.
**Betting funding has no provider yet:** betting products are hidden from the catalogue until an enabled provider supports the category. Tell me which one you sign with and the adapter is a ~1-day addition (same port as VTpass).

### VTpass setup
Admin panel → VTpass → mode `sandbox`, enter API/Public/Secret keys, Enable → **Test connection** (shows wallet balance) → **Sync catalogue** per category → products arrive *inactive* → review and **Approve & enable** in *Products*. Whitelist the API server's outbound IP in VTpass. Set the VTpass callback to `https://<api-host>/api/v1/webhooks/provider/vtpass` (a hint only: we always re-query VTpass ourselves).
Behaviour you can rely on: timeouts and unknown codes stay **PENDING** with funds held; only a delivered/`000` result is success; only documented terminal codes are failure; duplicate `request_id` re-queries instead of re-buying; a payment unresolved after 5 re-queries is flagged for manual resolution (needs evidence + permission).
Verify the response-code table in the VTpass dashboard docs against `DEFINITIVE_FAIL` in `src/adapters/vtpass.ts` during sandbox testing.

## Email (Resend) and SMS (Termii)
Enter keys + From address / Sender ID in the panel and enable. Verification, reset and OTP messages go through a database outbox (retried with back-off; message bodies containing tokens are scrubbed once sent). Termii requires a registered sender ID. In production, with neither enabled, messages queue and nothing is sent.

## KYC (BVN / NIN)
Architecture only: tiers, limits, records (last-4 + hash, never the raw number), admin tier override, audit. `POST /api/v1/kyc` returns **503 KYC_UNAVAILABLE** until a licensed verification partner's adapter is added — verification is never simulated.

# ICHA AI Studio

A standalone Node.js web application hosted from the `studio/` folder. It is separate from the existing ICHA BOT application.

## Render service

- Service: `icha-ai-studio`
- Runtime: Node.js
- Build command: `npm install --prefix studio`
- Start command: `npm start --prefix studio`
- Deploy branch: `icha-ai-studio`
- Health endpoint: `/api/health`
- Public status endpoint: `/api/status`
- Non-billable provider diagnostics: `/api/provider-check`

## Implemented

- Public studio preview and informational pages.
- Appwrite-backed customer registration, email/password sign-in, sign-out, session checks and password recovery.
- HttpOnly, Secure, SameSite=Lax first-party session cookie.
- Customer profile provisioning in the separate `icha_customer_profiles` table.
- Customer profile rows are readable by the owning user but wallet credits are server-managed and not customer-editable.
- Wallet balance display and Paystack **test-mode only** checkout.
- Server-side payment verification and transactional/idempotent wallet crediting.
- Random first-party browser token and one-way hashed device-reuse signal for assessing repeat free-trial account use.
- Non-billable Replicate and ElevenLabs connection checks.
- Replicate MiniMax Video-01 image-to-video generation: 6-second clips from a customer-uploaded opening image and text prompt.
- One lifetime free video claim per account and recognized first-party browser token, enforced by unique Appwrite records.
- Durable Appwrite generation ledger, job status polling and customer-owned project history.
- Strict monthly budget slot: one conservative ₦2,500 reservation per UTC calendar month for image-to-video, keeping total reservations below ₦3,000.
- Atomic Appwrite transactions that create the free claim, job ledger row and monthly budget slot together.

## Remaining launch checks

The following remain disabled or incomplete:
- AI image generation, voice generation and voice cloning.
- Real provider generation test with an owner-approved account. This consumes provider credits and must be approved before testing.


- Live Paystack payments and collection of real customer funds.

The public status endpoint reports generation readiness only after the provider token and all durable Appwrite usage tables are available. Each image-to-video generation reserves ₦2,500 in one unique monthly budget slot, enforcing the ₦3,000 reservation ceiling. The month rolls over at 00:00 UTC. A confirmed provider rejection releases the lifetime free claim and monthly slot; uncertain provider responses retain the reservation to avoid overspending. A confirmed provider failure releases the lifetime free claim for retry but retains the monthly reservation conservatively.

The lifetime allowance is enforced per Appwrite account and recognized first-party browser token. The browser token is an abuse signal, not proof of a unique person; clearing cookies or changing browsers/devices can weaken device-based detection. Account-level one-time claims remain durable.

The image-to-video model is Replicate's official MiniMax Video-01. Its published price is $0.50 per output video. The server reserves ₦2,500 per job using a stress exchange rate of ₦2,500/USD and a 2x buffer. This permits one reservation per UTC month under the ₦3,000 cap. Review provider invoices and FX rates before changing this reserve or model settings.

## Database choice: Appwrite

This project uses **Appwrite**, not Supabase. The application expects the Appwrite database and existing customer table to be configured in Render environment variables. The app provisions its separate customer-profile, wallet-transaction and trial-device tables using the server API key when the required permissions are available.

The existing `customers` table is left untouched. Do not create duplicate customer tables or modify existing customer records to work around configuration errors.

### Required server configuration

Configure these values in Render Environment Variables only:

- `APPWRITE_ENDPOINT` — Appwrite API endpoint for the project's region, ending in `/v1`
- `APPWRITE_PROJECT_ID` — Appwrite project ID
- `APPWRITE_DATABASE_ID` — database ID for the ICHA AI Studio database
- `APPWRITE_CUSTOMERS_TABLE_ID` — exact table ID for the existing customers table used by diagnostics
- `APPWRITE_API_KEY` — server-only Appwrite API key with only the scopes required by the implemented server routes
- `ADMIN_EMAIL` — reserved for a future protected admin workflow; no public admin workflow should be assumed active
- `PAYSTACK_SECRET_KEY` — test secret only; the application accepts only a key beginning with `sk_test_`

Keep provider credentials in Render Environment Variables:

- `REPLICATE_API_TOKEN` — Replicate API token
- `ELEVENLABS_API_KEY` — ElevenLabs API key

Never put any secret in browser code, commit secrets to GitHub, or send them in chat. Do not grant broad database/schema-management scopes to a runtime key.

## Payment and wallet safeguards

- Paystack remains restricted to test mode; never collect real funds with this deployment.
- The server verifies the payment reference, amount, currency and owning account before crediting.
- A transactional receipt row prevents duplicate wallet credits on repeated callbacks or webhooks.
- Customer profile rows are read-only to the customer; wallet balances are changed only by trusted server-side operations.
- Test checkout must be exercised with Paystack test credentials before any live-payment launch is considered.

## Free-trial and device safeguards

The app stores a random first-party device token as an HttpOnly cookie and stores only a one-way hash in the Appwrite trial-device table. This is a limited abuse-risk signal: it is not a reliable proof of a unique person, and cookie deletion, another browser or another device can change the signal. Do not automatically reject legitimate customers solely on this basis. The free-trial offer remains inactive until durable eligibility, usage metering, review and abuse-handling rules are implemented and tested.

## Release requirements

Before enabling any paid or public generation:
- Verify customer identity from an Appwrite session on the server; never trust a user ID supplied by the browser.
- Keep customer profile and wallet balance writes server-only.
- Enforce customer-specific permissions and a verified admin allowlist for any future admin routes.
- Make payment approval, credit changes and usage reservations atomic and idempotent.
- Add request quotas, provider spend limits, job status tracking, failure handling and audit logs.
- Require explicit, documented speaker consent for voice cloning and block unauthorized impersonation.
- Test registration, login, logout, password recovery, wallet test checkout, payment callbacks, duplicate webhooks and failure paths.
- Do not enable live payments until Paystack live credentials, webhook verification and a real low-value end-to-end payment test are approved.
- Run a real video generation test with an owner-approved test account before announcing general availability; that test consumes provider credits.
- Keep voice and voice-cloning generation disabled until each has its own cost, safety and usage controls. Image-to-video uses the existing video usage ledger and monthly budget reservation.


## Billing clarification (2026-11-28)
- NGN 3,000 is the monthly site-maintenance subscription, not an AI-generation cap.
- The one lifetime free image-to-video claim remains durable and atomic.
- Paid video wallet debits and recurring maintenance subscription collection are not yet enabled. They require a business-approved per-video price, subscription ledger and renewal scheduler, and live Paystack configuration/testing.


## Paid image-to-video billing
- One lifetime free video per customer account.
- Each additional accepted image-to-video generation costs NGN 765, deducted from the customer wallet.
- There is no monthly generation-count limit; available wallet balance determines how many paid videos can be started.
- Explicit provider rejections refund paid generations. Uncertain provider responses retain the debit pending confirmation.
- The NGN 3,000 monthly site-maintenance subscription is separate from video generation.

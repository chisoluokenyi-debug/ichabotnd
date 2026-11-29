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
- Wallet balance display and Paystack checkout (the live service currently detects live mode; end-to-end live payment testing remains outstanding).
- Server-side payment verification and transactional/idempotent wallet crediting.
- Random first-party browser token and one-way hashed device-reuse signal for assessing repeat free-trial account use.
- Non-billable Replicate and ElevenLabs connection checks.
- Replicate MiniMax Video-01 image-to-video generation: 6-second clips from a customer-uploaded opening image and text prompt.
- One lifetime free video claim per account and recognized first-party browser token, enforced by unique Appwrite records.
- Durable Appwrite generation ledger, job status polling and customer-owned project history.
- Atomic Appwrite transactions that create the lifetime free claim and video job ledger entry, or deduct the paid video wallet amount together.
- Replicate FLUX Schnell AI image generation, priced at ₦200 per image.
- ElevenLabs text-to-speech and paid voice cloning routes; voice options depend on configured voice IDs and provider permissions.

## Remaining launch checks

The following remain disabled or incomplete:
- Talking-avatar and lip-synchronized video generation; the current video model animates an image from a text prompt but does not create verified speech-synchronized mouth movement.
- Confirm male and female ElevenLabs voice IDs are configured before advertising all voice choices as available.
- Real provider generation test with an owner-approved account. This consumes provider credits and must be approved before testing.


- Live Paystack payments and collection of real customer funds.

The public status endpoint reports generation readiness only after the provider token and durable Appwrite usage tables are available. The month key in the video ledger is for reporting; the current service does not enforce a monthly AI-spending cap or monthly video-count limit. Paid videos cost ₦765 from the customer wallet. Explicit provider rejections release the lifetime free claim or refund a paid video; uncertain provider responses are retained for safe status review.

The lifetime allowance is enforced per Appwrite account and recognized first-party browser token. The browser token is an abuse signal, not proof of a unique person; clearing cookies or changing browsers/devices can weaken device-based detection. Account-level one-time claims remain durable.

The image-to-video model is Replicate MiniMax Video-01. Paid video generations cost ₦765 from the customer's wallet after the one lifetime free video. There is no monthly generation-count limit; wallet balance determines how many paid videos can be started. Review provider invoices and FX rates before changing this price or model settings.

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

- The live deployment currently reports Paystack live mode and wallet storage ready. A successful end-to-end live transaction has not yet been confirmed.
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
- Paid image-to-video wallet debits are implemented at ₦765 per video. The recurring ₦3,000 maintenance subscription is not automatically collected; explicit subscription and renewal billing still require implementation and testing.


## Paid image-to-video billing
- One lifetime free video per customer account.
- Each additional accepted image-to-video generation costs NGN 765, deducted from the customer wallet.
- There is no monthly generation-count limit; available wallet balance determines how many paid videos can be started.
- Explicit provider rejections refund paid generations. Uncertain provider responses retain the debit pending confirmation.
- The NGN 3,000 monthly site-maintenance subscription is separate from video generation.

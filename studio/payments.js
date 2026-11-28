const crypto = require("crypto");

const PAYMENTS_TABLE_ID = "icha_wallet_transactions";
const MIN_DEPOSIT_NGN = 5000;
const MAX_DEPOSIT_NGN = 1000000;
const CALLBACK_URL = "https://studio.tanphat.shop/payment/callback";
let walletTableReady = false;
let appwriteBaseFn = null;

function appwriteHeaders() {
  return {
    "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID,
    "X-Appwrite-Key": process.env.APPWRITE_API_KEY,
    "Content-Type": "application/json"
  };
}
async function aw(pathname, options = {}) {
  const response = await fetch(appwriteBaseFn() + pathname, {
    ...options,
    headers: { ...appwriteHeaders(), ...(options.headers || {}) },
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.message || "Appwrite request failed");
    error.status = response.status;
    throw error;
  }
  return body;
}
async function ensurePaymentsTable() {
  const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID || "");
  if (!db || !process.env.APPWRITE_API_KEY) return false;
  try {
    await aw("/tablesdb/" + db + "/tables/" + PAYMENTS_TABLE_ID);
    walletTableReady = true;
    return true;
  } catch (error) {
    if (error.status !== 404) {
      console.error("Wallet table check failed: HTTP " + (error.status || "network"));
      return false;
    }
  }
  try {
    await aw("/tablesdb/" + db + "/tables", {
      method: "POST",
      body: JSON.stringify({
        tableId: PAYMENTS_TABLE_ID,
        name: "ICHA Wallet Transactions",
        permissions: [],
        rowSecurity: true,
        enabled: true,
        columns: [
          { key: "user_id", type: "string", size: 36, required: true },
          { key: "amount_kobo", type: "integer", required: true },
          { key: "currency", type: "string", size: 3, required: true },
          { key: "status", type: "string", size: 16, required: true },
          { key: "channel", type: "string", size: 32, required: false },
          { key: "created_at", type: "datetime", required: true },
          { key: "paid_at", type: "datetime", required: false }
        ],
        indexes: [
          { key: "user_id_idx", type: "key", attributes: ["user_id"] }
        ]
      })
    });
    console.log("ICHA wallet transactions table created.");
    walletTableReady = true;
    return true;
  } catch (error) {
    console.error("Wallet table creation failed: HTTP " + (error.status || "network"));
    return false;
  }
}
function paystackMode() {
  const key = String(process.env.PAYSTACK_SECRET_KEY || "").trim();
  const detected = key.startsWith("sk_live_") ? "live" : key.startsWith("sk_test_") ? "test" : "";
  const requested = String(process.env.PAYSTACK_MODE || "").trim().toLowerCase();
  if (!detected || (requested && requested !== detected)) return "";
  return detected;
}
function paystackConfigured() {
  return Boolean(paystackMode());
}
function validPaystackSignature(req) {
  const raw = req.rawBody;
  if (!raw || !Buffer.isBuffer(raw)) return false;
  const modern = req.headers["paystack-signature"];
  const webhookSecret = String(process.env.PAYSTACK_WEBHOOK_SECRET || "").trim();
  if (modern && webhookSecret.startsWith("whsec_")) {
    let timestamp = null;
    const signatures = [];
    for (const part of String(modern).split(",")) {
      const split = part.trim().split("=");
      if (split.length < 2) continue;
      const name = split.shift().trim();
      const value = split.join("=").trim();
      if (name === "t") {
        if (timestamp !== null || !/^\\d+$/.test(value)) return false;
        timestamp = Number(value);
      } else if (name === "v1") {
        const colon = value.indexOf(":");
        if (colon > 0) signatures.push(value.slice(colon + 1));
      }
    }
    if (timestamp === null || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) return false;
    const expected = crypto.createHmac("sha512", webhookSecret).update(String(timestamp) + ".").update(raw).digest();
    return signatures.some((hex) => {
      if (!/^[0-9a-f]{128}$/.test(hex)) return false;
      const received = Buffer.from(hex, "hex");
      return received.length === expected.length && crypto.timingSafeEqual(expected, received);
    });
  }
  const legacy = req.headers["x-paystack-signature"];
  const secret = String(process.env.PAYSTACK_SECRET_KEY || "").trim();
  if (!legacy || !secret) return false;
  if (!/^[0-9a-f]{128}$/i.test(String(legacy))) return false;
  const expected = crypto.createHmac("sha512", secret).update(raw).digest();
  const received = Buffer.from(String(legacy), "hex");
  return received.length === expected.length && crypto.timingSafeEqual(expected, received);
}
async function paystackRequest(pathname, body) {
  const response = await fetch("https://api.paystack.co" + pathname, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + process.env.PAYSTACK_SECRET_KEY,
      "Content-Type": "application/json"
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.status === false) {
    throw new Error("Paystack request failed with HTTP " + response.status);
  }
  return result.data || {};
}
async function getWalletProfile(userId) {
  const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
  return aw("/tablesdb/" + db + "/tables/icha_customer_profiles/rows/" + encodeURIComponent(userId));
}
async function getPayment(reference) {
  const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
  return aw("/tablesdb/" + db + "/tables/" + PAYMENTS_TABLE_ID + "/rows/" + encodeURIComponent(reference));
}
async function setPaymentFailed(reference) {
  try {
    const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
    await aw("/tablesdb/" + db + "/tables/" + PAYMENTS_TABLE_ID + "/rows/" + encodeURIComponent(reference), {
      method: "PATCH", body: JSON.stringify({ data: { status: "failed" } })
    });
  } catch (_) {}
}
async function verifyPaystack(reference) {
  return paystackRequest("/transaction/verify/" + encodeURIComponent(reference));
}
async function creditVerifiedPayment(reference, expectedUserId) {
  const payment = await getPayment(reference);
  // Check ownership before revealing whether another customer's reference was paid.
  if (expectedUserId && payment.user_id !== expectedUserId) throw new Error("Payment does not belong to this account.");
  if (payment.status === "paid") return { credited: true, alreadyCredited: true };
  if (payment.status !== "pending") throw new Error("This payment is not pending.");

  const verified = await verifyPaystack(reference);
  const expectedKobo = Number(payment.amount_kobo);
  if (verified.status !== "success" ||
      Number(verified.amount) !== expectedKobo ||
      String(verified.currency).toUpperCase() !== "NGN" ||
      String(verified.reference) !== reference ||
      (!verified.metadata || String(verified.metadata.user_id || "") !== payment.user_id)) {
    throw new Error("Paystack verification did not match the pending payment.");
  }

  const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
  const tx = await aw("/tablesdb/transactions", {
    method: "POST",
    body: JSON.stringify({ ttl: 60 })
  });
  try {
    await aw("/tablesdb/transactions/" + encodeURIComponent(tx.$id) + "/operations", {
      method: "POST",
      body: JSON.stringify({
        operations: [
          {
            // A unique receipt row in the same transaction prevents duplicate
            // wallet credits when Paystack retries a webhook or callback.
            action: "create",
            databaseId: process.env.APPWRITE_DATABASE_ID,
            tableId: PAYMENTS_TABLE_ID,
            rowId: "cr_" + crypto.createHash("sha256").update(reference).digest("hex").slice(0, 32),
            data: {
              user_id: payment.user_id,
              amount_kobo: expectedKobo,
              currency: "NGN",
              status: "credited",
              channel: String(verified.channel || "unknown").slice(0, 32),
              created_at: new Date().toISOString(),
              paid_at: new Date().toISOString()
            }
          },
          {
            action: "increment",
            databaseId: process.env.APPWRITE_DATABASE_ID,
            tableId: "icha_customer_profiles",
            rowId: payment.user_id,
            data: { column: "credits", value: expectedKobo / 100, min: 0 }
          },
          {
            action: "update",
            databaseId: process.env.APPWRITE_DATABASE_ID,
            tableId: PAYMENTS_TABLE_ID,
            rowId: reference,
            data: {
              status: "paid",
              channel: String(verified.channel || "unknown").slice(0, 32),
              paid_at: new Date().toISOString()
            }
          }
        ]
      })
    });
    await aw("/tablesdb/transactions/" + encodeURIComponent(tx.$id), {
      method: "PATCH", body: JSON.stringify({ commit: true })
    });
    return { credited: true, alreadyCredited: false };
  } catch (error) {
    try {
      await aw("/tablesdb/transactions/" + encodeURIComponent(tx.$id), {
        method: "PATCH", body: JSON.stringify({ rollback: true })
      });
    } catch (_) {}
    const latest = await getPayment(reference).catch(() => null);
    if (latest && latest.status === "paid") return { credited: true, alreadyCredited: true };
    throw error;
  }
}

function registerPaymentRoutes(app, requireAccount, appwriteBase, ensureCustomerProfile) {
  appwriteBaseFn = appwriteBase;
  app.get("/api/payments/status", (_req, res) => {
    res.json({
      configured: paystackConfigured(),
      minimumDepositNgn: MIN_DEPOSIT_NGN,
      maximumDepositNgn: MAX_DEPOSIT_NGN,
      currency: "NGN",
      paymentsEnabled: walletTableReady && paystackConfigured(),
      walletTableReady,
      mode: paystackMode() || "unconfigured",
      note: paystackMode() === "live" ? "Paystack live credentials detected. Real deposits are enabled only when the wallet table is ready." : paystackMode() === "test" ? "Paystack test mode. No real deposits will be collected." : "Add a valid Paystack secret key in Render environment variables."
    });
  });

  app.get("/api/wallet", async (req, res) => {
    const current = await requireAccount(req).catch(() => null);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    try {
      // Registration/login profile creation is intentionally non-blocking.
      // Repair it on demand so the wallet works on the very first visit.
      await ensureCustomerProfile(current.account);
      const profile = await getWalletProfile(current.account.$id);
      return res.json({ balanceNgn: Number(profile.credits || 0) });
    } catch (_) {
      return res.status(503).json({ error: "Wallet is not ready yet." });
    }
  });

  app.post("/api/payments/initialize", async (req, res) => {
    const current = await requireAccount(req).catch(() => null);
    if (!current) return res.status(401).json({ error: "Please sign in before funding your wallet." });
    if (!walletTableReady) return res.status(503).json({ error: "Wallet database is not ready yet." });
    if (!paystackConfigured()) return res.status(503).json({ error: "Paystack secret key is not configured or PAYSTACK_MODE does not match the key." });
    const amount = Number(req.body && req.body.amountNgn);
    if (!Number.isSafeInteger(amount) || amount < MIN_DEPOSIT_NGN || amount > MAX_DEPOSIT_NGN) {
      return res.status(400).json({ error: "Deposit must be between ₦5,000 and ₦1,000,000." });
    }
    const reference = "ICHA_" + Date.now().toString(36) + "_" + crypto.randomBytes(8).toString("hex");
    const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
    try {
      // Ensure the server-managed balance row exists before allowing deposits.
      await ensureCustomerProfile(current.account);
      await aw("/tablesdb/" + db + "/tables/" + PAYMENTS_TABLE_ID + "/rows", {
        method: "POST",
        body: JSON.stringify({
          rowId: reference,
          data: {
            user_id: current.account.$id,
            amount_kobo: amount * 100,
            currency: "NGN",
            status: "pending",
            created_at: new Date().toISOString()
          },
          permissions: []
        })
      });
      const initialized = await paystackRequest("/transaction/initialize", {
        email: current.account.email,
        amount: amount * 100,
        currency: "NGN",
        reference,
        callback_url: CALLBACK_URL,
        metadata: { user_id: current.account.$id, product: "ICHA AI Studio wallet funding" }
      });
      if (!initialized.authorization_url) throw new Error("Paystack did not return a checkout URL.");
      return res.json({ authorizationUrl: initialized.authorization_url, reference });
    } catch (error) {
      await setPaymentFailed(reference);
      console.error("Paystack initialization failed: " + String(error.message || "unknown").slice(0, 160));
      return res.status(502).json({ error: "Could not start checkout. Please try again." });
    }
  });

  app.get("/api/payments/verify", async (req, res) => {
    const current = await requireAccount(req).catch(() => null);
    if (!current) return res.status(401).json({ error: "Sign in again to confirm your wallet deposit." });
    const reference = String(req.query.reference || "").slice(0, 100);
    if (!/^ICHA_[a-z0-9]+_[a-f0-9]{16}$/i.test(reference)) return res.status(400).json({ error: "Invalid payment reference." });
    try {
      const result = await creditVerifiedPayment(reference, current.account.$id);
      return res.json({ ok: true, ...result, message: result.alreadyCredited ? "This deposit was already added." : "Wallet funded successfully." });
    } catch (error) {
      return res.status(400).json({ error: "Payment is not yet confirmed. If you were charged, contact support with your payment reference." });
    }
  });

  app.post("/api/paystack/webhook", async (req, res) => {
    if (!validPaystackSignature(req)) return res.sendStatus(401);
    const event = req.body || {};
    if (event.event !== "charge.success" || !event.data || !event.data.reference) return res.sendStatus(200);
    const reference = String(event.data.reference);
    if (!/^ICHA_[a-z0-9]+_[a-f0-9]{16}$/i.test(reference)) return res.sendStatus(200);
    try {
      await creditVerifiedPayment(reference);
      return res.sendStatus(200);
    } catch (error) {
      console.error("Paystack webhook processing deferred: " + String(error.message || "unknown").slice(0, 160));
      return res.sendStatus(500);
    }
  });

  return ensurePaymentsTable;
}

module.exports = { registerPaymentRoutes };

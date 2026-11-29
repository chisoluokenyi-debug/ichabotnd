const express = require("express");
const helmet = require("helmet");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.set("trust proxy", 1);
const PORT = process.env.PORT || 3000;
// Launch offer and conservative application-side spend ceiling.
const FREE_VIDEO_LIMIT_PER_CUSTOMER = 1;
const FREE_VIDEO_POLICY = "lifetime";
const MONTHLY_MAINTENANCE_FEE_NGN = 3000;
const PAID_VIDEO_PRICE_NGN = 765;
const AI_IMAGE_PRICE_NGN = 200;
const VOICE_PER_1000_CHARS_PRICE_NGN = 150;
const VOICE_CLONE_SETUP_PRICE_NGN = 1500;
app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
// First-party random device token: no canvas, browser fingerprint, or phone number.
app.use((req, res, next) => {
  const cookies = req.headers.cookie || "";
  const match = cookies.match(/(?:^|;\s*)icha_device=([^;]+)/);
  let token = "";
  if (match) { try { token = decodeURIComponent(match[1]); } catch (_) { token = ""; } }
  if (!/^[a-f0-9]{64}$/.test(token)) {
    token = crypto.randomBytes(32).toString("hex");
    res.cookie("icha_device", token, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 365 * 24 * 60 * 60 * 1000 });
  }
  req.ichaDeviceToken = token;
  next();
});
app.use(express.json({ limit: "2mb", verify(req, _res, buffer) { if (req.originalUrl.startsWith("/api/paystack/webhook") || req.originalUrl.startsWith("/webhooks/facebook")) req.rawBody = Buffer.from(buffer); } }));
app.use(express.static(path.join(__dirname, "public")));


// Idempotently provision a separate customer-profile table. The existing
// "customers" table is left untouched because it contains auth/token fields.
async function ensureCustomerProfileTable() {
  const required = ["APPWRITE_ENDPOINT", "APPWRITE_PROJECT_ID", "APPWRITE_DATABASE_ID", "APPWRITE_API_KEY"];
  if (required.some((name) => !process.env[name])) {
    console.warn("Appwrite profile table setup skipped: required configuration is missing.");
    return;
  }

  let endpoint = process.env.APPWRITE_ENDPOINT.trim();
  while (endpoint.endsWith("/")) endpoint = endpoint.slice(0, -1);
  if (!endpoint.toLowerCase().endsWith("/v1")) endpoint += "/v1";

  const databaseId = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
  const tableId = "icha_customer_profiles";
  const headers = {
    "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID,
    "X-Appwrite-Key": process.env.APPWRITE_API_KEY,
    "Content-Type": "application/json"
  };
  const tableUrl = `${endpoint}/tablesdb/${databaseId}/tables/${tableId}`;

  try {
    const existing = await fetch(tableUrl, {
      headers,
      signal: AbortSignal.timeout(10000)
    });
    if (existing.ok) {
      console.log("Appwrite customer profile table already exists.");
      return;
    }
    if (existing.status !== 404) {
      console.error("Appwrite profile table check failed with HTTP " + existing.status + ".");
      return;
    }

    const created = await fetch(`${endpoint}/tablesdb/${databaseId}/tables`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tableId,
        name: "ICHA Customer Profiles",
        permissions: [],
        rowSecurity: true,
        enabled: true,
        columns: [
          { key: "user_id", type: "string", size: 36, required: true },
          { key: "full_name", type: "string", size: 128, required: true },
          { key: "email", type: "string", size: 128, required: true },
          { key: "status", type: "string", size: 24, required: false, default: "pending" },
          { key: "credits", type: "integer", required: false, default: 0 },
          { key: "created_at", type: "datetime", required: true }
        ],
        indexes: [
          { key: "unique_user_id", type: "unique", attributes: ["user_id"] },
          { key: "unique_email", type: "unique", attributes: ["email"] }
        ]
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!created.ok) {
      let appwriteError = {};
      try { appwriteError = await created.json(); } catch (_) {}
      const safeType = typeof appwriteError.type === "string" ? appwriteError.type : "unknown";
      const safeMessage = typeof appwriteError.message === "string"
        ? appwriteError.message.slice(0, 240).replace(/[\\r\\n]+/g, " ")
        : "No error message returned";
      console.error("Appwrite profile table creation failed: HTTP " + created.status +
        ", type=" + safeType + ", message=" + safeMessage);
      return;
    }
    console.log("Appwrite customer profile table created.");
  } catch (error) {
    console.error("Appwrite profile table setup failed: " +
      (error && error.name === "TimeoutError" ? "timeout" : "network error"));
  }
}


const PROFILE_TABLE_ID = "icha_customer_profiles";
const SESSION_COOKIE = "icha_session";
const DEVICE_TABLE_ID = "icha_trial_devices";
function appwriteBase() {
  let value = (process.env.APPWRITE_ENDPOINT || "").trim();
  while (value.endsWith("/")) value = value.slice(0, -1);
  if (value && !value.toLowerCase().endsWith("/v1")) value += "/v1";
  return value;
}
function sessionFrom(req) { return req.cookies?.[SESSION_COOKIE] || req.headers["x-icha-session"] || ""; }
app.use((req, _res, next) => {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)icha_session=([^;]+)/);
  let sessionValue = "";
  if (match) { try { sessionValue = decodeURIComponent(match[1]); } catch (_) { sessionValue = ""; } }
  req.cookies = { [SESSION_COOKIE]: sessionValue };
  next();
});
async function accountRequest(pathname, options = {}, session = "") {
  const headers = { "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID, "Content-Type": "application/json" };
  if (session) headers["X-Appwrite-Session"] = session;
  const response = await fetch(appwriteBase() + pathname, { ...options, headers: { ...headers, ...(options.headers || {}) }, signal: AbortSignal.timeout(12000) });
  let body = {};
  try { body = await response.json(); } catch (_) {}
  return { response, body };
}

function appwriteSessionSecret(response, body) {
  if (typeof body?.secret === "string" && body.secret) return body.secret;
  const projectId = String(process.env.APPWRITE_PROJECT_ID || "");
  if (!projectId || !response?.headers) return "";
  const expectedNames = new Set(["a_session_" + projectId, "a_session_" + projectId + "_legacy"]);
  let cookies = [];
  if (typeof response.headers.getSetCookie === "function") {
    cookies = response.headers.getSetCookie();
  } else {
    const combined = response.headers.get("set-cookie") || "";
    cookies = combined.match(/(?:^|,\\s*)a_session_[^=;,]+=[^;,]*/g) || [];
  }
  for (const cookie of cookies) {
    const pair = String(cookie).split(";", 1)[0];
    const separator = pair.indexOf("=");
    if (separator < 1) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (expectedNames.has(name) && value) return value;
  }
  return "";
}
async function requireAccount(req) {
  const session = sessionFrom(req);
  if (!session) return null;
  const result = await accountRequest("/account", { method: "GET" }, session);
  return result.response.ok ? { account: result.body, session } : null;
}

async function ensureTrialDeviceTable() {
  const required = ["APPWRITE_ENDPOINT", "APPWRITE_DATABASE_ID", "APPWRITE_API_KEY", "APPWRITE_PROJECT_ID"];
  if (required.some((name) => !process.env[name])) {
    console.error("Trial device table setup skipped: required Appwrite configuration is missing.");
    return false;
  }
  const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
  const headers = { "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID, "X-Appwrite-Key": process.env.APPWRITE_API_KEY, "Content-Type": "application/json" };
  const tableUrl = appwriteBase() + "/tablesdb/" + db + "/tables/" + DEVICE_TABLE_ID;
  try {
    const existing = await fetch(tableUrl, { headers, signal: AbortSignal.timeout(10000) });
    if (existing.ok) return true;
    if (existing.status !== 404) {
      const detail = await existing.json().catch(() => ({}));
      console.error("Trial device table lookup failed: HTTP " + existing.status + ", type=" + String(detail.type || "unknown").slice(0, 80) + ", message=" + String(detail.message || "").slice(0, 180));
      return false;
    }
    const created = await fetch(appwriteBase() + "/tablesdb/" + db + "/tables", {
      method: "POST", headers, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        tableId: DEVICE_TABLE_ID, name: "ICHA Free Trial Device Checks", permissions: [], rowSecurity: false, enabled: true,
        columns: [
          { key: "device_hash", type: "string", size: 64, required: true },
          { key: "first_user_id", type: "string", size: 36, required: true },
          // Required columns must not also declare defaults in Appwrite TablesDB.
          { key: "account_count", type: "integer", required: true },
          { key: "first_seen", type: "datetime", required: true },
          { key: "last_seen", type: "datetime", required: true },
          { key: "reused", type: "boolean", required: true }
        ],
        indexes: [{ key: "unique_device_hash", type: "unique", attributes: ["device_hash"] }]
      })
    });
    if (created.ok || created.status === 409) return true;
    const detail = await created.json().catch(() => ({}));
    console.error("Trial device table creation failed: HTTP " + created.status + ", type=" + String(detail.type || "unknown").slice(0, 80) + ", message=" + String(detail.message || "").slice(0, 180));
    return false;
  } catch (error) {
    console.error("Trial device table setup failed: " + (error && error.name === "TimeoutError" ? "timeout" : String(error.message || "network error").slice(0, 180)));
    return false;
  }
}
let trialDeviceTableReady = false;
async function recordTrialDevice(userId, deviceToken, conflictRetry = 0) {
  // Retry table provisioning on demand if startup provisioning was temporarily unavailable.
  if (!trialDeviceTableReady) trialDeviceTableReady = await ensureTrialDeviceTable();
  if (!trialDeviceTableReady) throw new Error("Trial device checks are not ready.");
  const hash = crypto.createHash("sha256").update(deviceToken).digest("hex");
  const db = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
  const base = appwriteBase() + "/tablesdb/" + db + "/tables/" + DEVICE_TABLE_ID + "/rows";
  const headers = { "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID, "X-Appwrite-Key": process.env.APPWRITE_API_KEY, "Content-Type": "application/json" };
  const rowId = "d_" + hash.slice(0, 34);
  const now = new Date().toISOString();
  const lookup = await fetch(base + "/" + encodeURIComponent(rowId), { headers, signal: AbortSignal.timeout(10000) });
  if (lookup.ok) {
    const row = await lookup.json();
    const reused = row.first_user_id !== userId;
    if (reused) {
      const updated = await fetch(base + "/" + encodeURIComponent(rowId), {
        method: "PATCH", headers, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ data: { account_count: Number(row.account_count || 1) + 1, last_seen: now, reused: true } })
      });
      if (!updated.ok) throw new Error("Trial device reuse could not be recorded.");
    } else {
      const updated = await fetch(base + "/" + encodeURIComponent(rowId), {
        method: "PATCH", headers, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ data: { last_seen: now } })
      });
      if (!updated.ok) throw new Error("Trial device last-seen update failed.");
    }
    // Once another account has appeared on this browser, keep that risk signal
    // visible even when the original account signs in again later.
    return { previouslySeen: true, reusedByAnotherAccount: Boolean(row.reused || reused), accountCount: Number(row.account_count || 1) + (reused ? 1 : 0) };
  }
  if (lookup.status !== 404) throw new Error("Trial device lookup failed.");
  const created = await fetch(base, {
    method: "POST", headers, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ rowId, data: { device_hash: hash, first_user_id: userId, account_count: 1, first_seen: now, last_seen: now, reused: false }, permissions: [] })
  });
  if (created.ok) return { previouslySeen: false, reusedByAnotherAccount: false, accountCount: 1 };
  if (created.status === 409 && conflictRetry < 2) return recordTrialDevice(userId, deviceToken, conflictRetry + 1);
  throw new Error("Trial device record could not be saved.");
}

async function ensureCustomerProfile(account) {
  if (!account || !account.$id || !process.env.APPWRITE_DATABASE_ID || !process.env.APPWRITE_API_KEY) {
    throw new Error("Customer profile configuration is incomplete.");
  }
  const base = appwriteBase();
  const databaseId = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
  const rowUrl = base + "/tablesdb/" + databaseId + "/tables/" + PROFILE_TABLE_ID + "/rows/" + encodeURIComponent(account.$id);
  const headers = {
    "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID,
    "X-Appwrite-Key": process.env.APPWRITE_API_KEY,
    "Content-Type": "application/json"
  };
  const existing = await fetch(rowUrl, { headers, signal: AbortSignal.timeout(10000) });
  if (existing.ok) {
    // Existing rows created by this service already have owner-read-only access.
    // Only repair permissions when they are missing or broader than intended.
    const profile = await existing.json().catch(() => ({}));
    const expectedRead = `read("user:${account.$id}")`;
    const permissions = Array.isArray(profile.$permissions) ? profile.$permissions : [];
    const hasExpectedRead = permissions.includes(expectedRead);
    const hasUnsafeWrite = permissions.some((permission) => ["create(", "update(", "delete("].some((prefix) => String(permission).startsWith(prefix)));
    if (!hasExpectedRead || hasUnsafeWrite) {
      const secured = await fetch(rowUrl, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ permissions: [expectedRead] }),
        signal: AbortSignal.timeout(10000)
      });
      if (!secured.ok) throw new Error("Customer profile permissions could not be secured.");
    }
    return true;
  }
  if (existing.status !== 404) {
    throw new Error("Customer profile lookup failed with HTTP " + existing.status);
  }
  const created = await fetch(base + "/tablesdb/" + databaseId + "/tables/" + PROFILE_TABLE_ID + "/rows", {
    method: "POST",
    headers,
    body: JSON.stringify({
      rowId: account.$id,
      data: {
        user_id: account.$id,
        full_name: String(account.name || "Customer").slice(0, 128),
        email: String(account.email || "").toLowerCase(),
        status: "pending",
        credits: 0,
        created_at: new Date().toISOString()
      },
      permissions: [`read("user:${account.$id}")`]
    }),
    signal: AbortSignal.timeout(12000)
  });
  if (created.ok || created.status === 409) return true;
  throw new Error("Customer profile creation failed with HTTP " + created.status);
}

const ensureWalletTable = require("./payments").registerPaymentRoutes(app, requireAccount, appwriteBase, ensureCustomerProfile);
app.post("/api/auth/register", async (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 128);
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || !password) {
    return res.status(400).json({ error: "Enter your name, a valid email address, and a password." });
  }
  try {
    const created = await accountRequest("/account", { method: "POST", headers: { "X-Appwrite-Key": process.env.APPWRITE_API_KEY }, body: JSON.stringify({ userId: "unique()", name, email, password }) });
    if (!created.response.ok) {
      const status = created.response.status === 409 ? 409 : created.response.status === 429 ? 429 : 400;
      const error = created.response.status === 429
        ? "Too many attempts right now. Please wait a little and try again."
        : created.body.message || "Could not create account.";
      const retryAfter = created.response.headers.get("retry-after");
      if (retryAfter) res.set("Retry-After", retryAfter);
      return res.status(status).json({ error });
    }
    const login = await accountRequest("/account/sessions/email", { method: "POST", headers: { "X-Appwrite-Key": process.env.APPWRITE_API_KEY }, body: JSON.stringify({ email, password }) });
    const session = appwriteSessionSecret(login.response, login.body);
    if (!login.response.ok || !session) {
      console.error("Appwrite registration auto-session failed: HTTP " + login.response.status + ", type=" + String(login.body.type || "unknown").slice(0, 80) + ", sessionCookiePresent=" + Boolean(session) + ", message=" + String(login.body.message || "No provider message").slice(0, 200));
      if (login.response.status === 429) {
        const retryAfter = login.response.headers.get("retry-after");
        if (retryAfter) res.set("Retry-After", retryAfter);
        return res.status(429).json({ error: "Your account was created, but sign-in is temporarily busy. Please try signing in again shortly." });
      }
      return res.status(502).json({ error: "Your account was created. Please sign in to continue." });
    }
    res.cookie(SESSION_COOKIE, session, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 14 * 24 * 60 * 60 * 1000 });
    // Record this browser against the account without slowing registration.
    setImmediate(() => recordTrialDevice(created.body.$id, req.ichaDeviceToken)
      .catch(() => console.warn("Trial device check could not be recorded during registration.")));
    // Profile provisioning is non-blocking so it cannot delay first sign-in.
    setImmediate(() => ensureCustomerProfile({ $id: created.body.$id, name, email })
      .catch(profileError => console.error("Customer profile provisioning deferred: " + String(profileError.message || "unknown").slice(0, 120))));
    return res.status(201).json({ ok: true, name });
  } catch (_) { return res.status(502).json({ error: "Account service temporarily unavailable." }); }
});
app.post("/api/auth/login", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!email || !password) return res.status(400).json({ error: "Enter your email and password." });
  try {
    const result = await accountRequest("/account/sessions/email", { method: "POST", headers: { "X-Appwrite-Key": process.env.APPWRITE_API_KEY }, body: JSON.stringify({ email, password }) });
    const session = appwriteSessionSecret(result.response, result.body);
    if (!result.response.ok || !session) {
      console.error("Appwrite sign-in failed: HTTP " + result.response.status + ", type=" + String(result.body.type || "unknown").slice(0, 80) + ", sessionCookiePresent=" + Boolean(session) + ", message=" + String(result.body.message || "No provider message").slice(0, 200));
      if (result.response.status === 429) {
        const retryAfter = result.response.headers.get("retry-after");
        if (retryAfter) res.set("Retry-After", retryAfter);
        return res.status(429).json({ error: "Sign-in is temporarily busy. Please wait a little and try again." });
      }
      return res.status(401).json({ error: "Email or password is incorrect." });
    }
    res.cookie(SESSION_COOKIE, session, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 14 * 24 * 60 * 60 * 1000 });
    // Record this browser against the account without slowing sign-in.
    setImmediate(() => recordTrialDevice(result.body.userId, req.ichaDeviceToken)
      .catch(() => console.warn("Trial device check could not be recorded during sign-in.")));
    // Repair the customer profile after the sign-in response, not in the critical path.
    setImmediate(() => ensureCustomerProfile({ $id: result.body.userId, name: result.body.userName || "Customer", email: result.body.userEmail || email })
      .catch(profileError => console.error("Customer profile repair deferred: " + String(profileError.message || "unknown").slice(0, 120))));
    return res.json({ ok: true });
  } catch (_) { return res.status(502).json({ error: "Account service temporarily unavailable." }); }
});
app.post("/api/auth/forgot-password", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: "Enter the email address linked to your account." });
  try {
    const result = await accountRequest("/account/recovery", { method: "POST", body: JSON.stringify({ email, url: "https://studio.tanphat.shop/reset-password.html" }) });
    if (result.response.status === 429) {
      const retryAfter = result.response.headers.get("retry-after");
      if (retryAfter) res.set("Retry-After", retryAfter);
      return res.status(429).json({ error: "Too many requests. Please wait a little and try again." });
    }
    if (!result.response.ok) {
      console.error("Appwrite password recovery failed: HTTP " + result.response.status + ", type=" + String(result.body.type || "unknown").slice(0, 80) + ", message=" + String(result.body.message || "No provider message").slice(0, 200));
      return res.status(502).json({ error: "We could not send the reset email right now. Please check the Appwrite recovery URL settings and email configuration, then try again." });
    }
    return res.json({ ok: true, message: "If an account exists for that email, a password reset link has been sent. Check your inbox and spam folder." });
  } catch (_) { return res.status(502).json({ error: "Password reset is temporarily unavailable. Please try again later." }); }
});
app.post("/api/auth/reset-password", async (req, res) => {
  const userId = String(req.body?.userId || "").trim();
  const secret = String(req.body?.secret || "").trim();
  const password = String(req.body?.password || "");
  const passwordAgain = String(req.body?.passwordAgain || "");
  if (!userId || !secret || !password || !passwordAgain) return res.status(400).json({ error: "Open the reset link from your email and enter your new password twice." });
  if (password !== passwordAgain) return res.status(400).json({ error: "The passwords do not match." });
  try {
    const result = await accountRequest("/account/recovery", { method: "PUT", body: JSON.stringify({ userId, secret, password, passwordAgain }) });
    if (!result.response.ok) return res.status(result.response.status === 429 ? 429 : 400).json({ error: result.response.status === 429 ? "Too many attempts. Please wait a little and try again." : "This reset link is invalid or has expired. Request a new password reset link." });
    return res.json({ ok: true, message: "Your password has been changed. You can now sign in with your new password." });
  } catch (_) { return res.status(502).json({ error: "Password reset is temporarily unavailable. Please try again later." }); }
});
app.get("/api/trial/device-check", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    const device = await recordTrialDevice(current.account.$id, req.ichaDeviceToken);
    return res.json({
      checked: true,
      sameDevicePreviouslyUsed: device.previouslySeen,
      usedByAnotherAccount: device.reusedByAnotherAccount,
      accountCountOnDevice: device.accountCount,
      freeTrialDecision: "pending_generation_integration",
      message: "This is a device-risk signal only. It does not by itself prove a person's identity."
    });
  } catch (_) {
    return res.status(503).json({ error: "Free-trial protection is temporarily unavailable." });
  }
});

app.get("/api/auth/me", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ authenticated: false });
    return res.json({ authenticated: true, user: { id: current.account.$id, name: current.account.name, email: current.account.email } });
  } catch (_) { return res.status(502).json({ error: "Could not verify your session." }); }
});
app.post("/api/auth/logout", async (req, res) => {
  try {
    const session = sessionFrom(req);
    if (session) await accountRequest("/account/sessions/current", { method: "DELETE" }, session);
  } catch (_) {}
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
  return res.json({ ok: true });
});


const USAGE_LEDGER_TABLE_ID = "icha_ai_usage_ledger";
const MONTHLY_BUDGET_TABLE_ID = "icha_ai_monthly_budget_slots";
const FREE_VIDEO_CLAIMS_TABLE_ID = "icha_free_video_claims";
const VIDEO_MODEL = "minimax/video-01";
const VIDEO_SECONDS = 6;
const VIDEO_RESOLUTION = "AUTO";
// Reserve at the undiscounted model list price, using a deliberately high
// FX assumption and 60% headroom. This is a conservative per-job ceiling.
const VIDEO_RESERVE_NGN = PAID_VIDEO_PRICE_NGN; // Per-video wallet charge.
let usageLedgerReady = false;
let monthlyBudgetReady = false;
let freeVideoClaimsReady = false;
let usageTablesProvisioning = null;

function usageTableUrl(tableId) {
  return appwriteBase() + "/tablesdb/" + encodeURIComponent(process.env.APPWRITE_DATABASE_ID) +
    "/tables/" + encodeURIComponent(tableId);
}
function usageHeaders() {
  return {
    "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID,
    "X-Appwrite-Key": process.env.APPWRITE_API_KEY,
    "Content-Type": "application/json"
  };
}
async function ensureUsageTable(tableId, name, columns, indexes) {
  const headers = usageHeaders();
  const url = usageTableUrl(tableId);
  const existing = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (existing.ok) return true;
  if (existing.status !== 404) throw new Error("Appwrite table check failed: " + tableId + " HTTP " + existing.status);
  const created = await fetch(appwriteBase() + "/tablesdb/" + encodeURIComponent(process.env.APPWRITE_DATABASE_ID) + "/tables", {
    method: "POST", headers, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ tableId, name, permissions: [], rowSecurity: false, enabled: true, columns, indexes })
  });
  if (created.ok || created.status === 409) return true;
  const detail = await created.json().catch(() => ({}));
  throw new Error("Appwrite table setup failed: " + tableId + " HTTP " + created.status + " " + String(detail.message || "").slice(0, 120));
}
async function ensureUsageLedgerTables() {
  if (usageLedgerReady && freeVideoClaimsReady) return true;
  if (usageTablesProvisioning) return usageTablesProvisioning;
  usageTablesProvisioning = (async () => {
    const required = ["APPWRITE_ENDPOINT", "APPWRITE_PROJECT_ID", "APPWRITE_DATABASE_ID", "APPWRITE_API_KEY"];
    if (required.some((key) => !process.env[key])) return false;
    await ensureUsageTable(USAGE_LEDGER_TABLE_ID, "ICHA AI Usage Ledger", [
      { key: "job_id", type: "string", size: 64, required: true },
      { key: "user_id", type: "string", size: 36, required: true },
      { key: "provider", type: "string", size: 32, required: true },
      { key: "model", type: "string", size: 96, required: true },
      { key: "prompt", type: "string", size: 1000, required: true },
      { key: "duration_seconds", type: "integer", required: true },
      { key: "resolution", type: "string", size: 12, required: true },
      { key: "month_key", type: "string", size: 7, required: true },
      { key: "reserved_ngn", type: "integer", required: true },
      { key: "status", type: "string", size: 24, required: true },
      { key: "prediction_id", type: "string", size: 64, required: false },
      { key: "prediction_url", type: "string", size: 512, required: false },
      { key: "output_url", type: "string", size: 2048, required: false },
      { key: "error_message", type: "string", size: 256, required: false },
      { key: "created_at", type: "datetime", required: true },
      { key: "updated_at", type: "datetime", required: true }
    ], [
      { key: "unique_job_id", type: "unique", attributes: ["job_id"] },
      { key: "ledger_user", type: "key", attributes: ["user_id"] },
      { key: "ledger_month", type: "key", attributes: ["month_key"] }
    ]);
    usageLedgerReady = true;
    // Legacy monthly AI budget storage is retained but is no longer a generation gate.
    monthlyBudgetReady = true;
    await ensureUsageTable(FREE_VIDEO_CLAIMS_TABLE_ID, "ICHA Lifetime Free Video Claims", [
      { key: "user_id", type: "string", size: 36, required: true },
      { key: "device_hash", type: "string", size: 64, required: true },
      { key: "job_id", type: "string", size: 64, required: true },
      { key: "claimed_at", type: "datetime", required: true }
    ], [
      { key: "unique_free_user", type: "unique", attributes: ["user_id"] },
      { key: "unique_free_device", type: "unique", attributes: ["device_hash"] }
    ]);
    freeVideoClaimsReady = true;
    await ensureUsageTable("icha_ai_tool_ledger", "ICHA AI Tool Usage Ledger", [
      { key: "job_id", type: "string", size: 64, required: true },
      { key: "user_id", type: "string", size: 36, required: true },
      { key: "tool", type: "string", size: 16, required: true },
      { key: "amount_ngn", type: "integer", required: true },
      { key: "characters", type: "integer", required: false },
      { key: "status", type: "string", size: 24, required: true },
      { key: "provider_id", type: "string", size: 96, required: false },
      { key: "output_url", type: "string", size: 2048, required: false },
      { key: "error_message", type: "string", size: 256, required: false },
      { key: "created_at", type: "datetime", required: true },
      { key: "updated_at", type: "datetime", required: true }
    ], [
      { key: "unique_tool_job", type: "unique", attributes: ["job_id"] },
      { key: "tool_user", type: "key", attributes: ["user_id"] }
    ]);
    await ensureUsageTable("icha_ai_tool_refunds", "ICHA AI Tool Refund Idempotency", [
      { key: "job_id", type: "string", size: 64, required: true },
      { key: "user_id", type: "string", size: 36, required: true },
      { key: "amount_ngn", type: "integer", required: true },
      { key: "created_at", type: "datetime", required: true }
    ], [{ key: "unique_tool_refund_job", type: "unique", attributes: ["job_id"] }]);
    return true;
  })().catch((error) => {
    console.error("ICHA usage-ledger setup failed: " + String(error.message || "unknown").slice(0, 220));
    return false;
  }).finally(() => { usageTablesProvisioning = null; });
  return usageTablesProvisioning;
}
async function usageGetRow(tableId, rowId) {
  const response = await fetch(usageTableUrl(tableId) + "/rows/" + encodeURIComponent(rowId), {
    headers: usageHeaders(), signal: AbortSignal.timeout(10000)
  });
  if (response.status === 404) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Usage ledger read failed with HTTP " + response.status);
  return body;
}
async function usagePatchRow(tableId, rowId, data) {
  const response = await fetch(usageTableUrl(tableId) + "/rows/" + encodeURIComponent(rowId), {
    method: "PATCH", headers: usageHeaders(), signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ data })
  });
  if (!response.ok) throw new Error("Usage ledger update failed with HTTP " + response.status);
  return response.json().catch(() => ({}));
}
async function usageFindClaimByDevice(deviceHash) {
  const query = JSON.stringify({ method: "equal", attribute: "device_hash", values: [deviceHash] });
  const url = usageTableUrl(FREE_VIDEO_CLAIMS_TABLE_ID) + "/rows?" +
    new URLSearchParams({ "queries[]": query, limit: "1" }).toString();
  const response = await fetch(url, { headers: usageHeaders(), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("Could not check the free-video device claim.");
  const body = await response.json().catch(() => ({}));
  return (body.rows || [])[0] || null;
}
async function stageAndCommitUsageReservation({ userId, deviceHash, jobId, prompt, monthKey, allowFree = true }) {
  const claimRowId = "u_" + crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
  let free = allowFree && !(await usageGetRow(FREE_VIDEO_CLAIMS_TABLE_ID, claimRowId));
  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 3; attempt++) {
    const txResponse = await fetch(appwriteBase() + "/tablesdb/transactions", { method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ ttl: 120 }) });
    const tx = await txResponse.json().catch(() => ({}));
    if (!txResponse.ok || !tx.$id) throw new Error("Could not begin secure video billing.");
    const operations = [];
    if (free) operations.push({ action: "create", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: FREE_VIDEO_CLAIMS_TABLE_ID, rowId: claimRowId, data: { user_id: userId, device_hash: deviceHash, job_id: jobId, claimed_at: now } });
    else {
      const profile = await usageGetRow(PROFILE_TABLE_ID, userId);
      if (Number(profile.credits || 0) < PAID_VIDEO_PRICE_NGN) { await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), body: JSON.stringify({ rollback: true }) }).catch(() => {}); const error = new Error("Your wallet balance is too low. Each paid video costs NGN 765. Please fund your wallet."); error.statusCode = 402; throw error; }
      operations.push({ action: "decrement", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: PROFILE_TABLE_ID, rowId: userId, data: { column: "credits", value: PAID_VIDEO_PRICE_NGN, min: 0 } });
    }
    operations.push({ action: "create", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: USAGE_LEDGER_TABLE_ID, rowId: jobId, data: { job_id: jobId, user_id: userId, provider: "replicate", model: VIDEO_MODEL, prompt, duration_seconds: VIDEO_SECONDS, resolution: VIDEO_RESOLUTION, month_key: monthKey, reserved_ngn: free ? 0 : PAID_VIDEO_PRICE_NGN, status: "reserved", created_at: now, updated_at: now } });
    const staged = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id) + "/operations", { method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(15000), body: JSON.stringify({ operations }) });
    const detail = await staged.json().catch(() => ({}));
    if (!staged.ok) {
      await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), body: JSON.stringify({ rollback: true }) }).catch(() => {});
      const msg = String(detail.message || "").toLowerCase();
      if (free && (staged.status === 409 || msg.includes("unique") || msg.includes("duplicate"))) { const [claim, device] = await Promise.all([usageGetRow(FREE_VIDEO_CLAIMS_TABLE_ID, claimRowId), usageFindClaimByDevice(deviceHash)]); if (claim || device) { free = false; continue; } }
      if (!free && (msg.includes("minimum") || msg.includes("decrement") || msg.includes("credits"))) { const error = new Error("Your wallet balance is too low. Each paid video costs NGN 765. Please fund your wallet."); error.statusCode = 402; throw error; }
      throw new Error("Could not reserve this video safely (HTTP " + staged.status + ").");
    }
    const committed = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), signal: AbortSignal.timeout(15000), body: JSON.stringify({ commit: true }) });
    const committedBody = await committed.json().catch(() => ({}));
    if (committed.ok && committedBody.status !== "failed") return { claimRowId, free, chargedNgn: free ? 0 : PAID_VIDEO_PRICE_NGN };
    throw new Error("Video billing transaction could not be committed. No video was started.");
  }
  throw new Error("Could not safely reserve this video. Please try again.");
}
async function releaseRejectedVideoReservation({ claimRowId, jobId }) {
  const ledger = await usageGetRow(USAGE_LEDGER_TABLE_ID, jobId).catch(() => null); if (!ledger) return false;
  const charged = Number(ledger.reserved_ngn || 0), now = new Date().toISOString();
  const operations = charged > 0 ? [
    { action: "increment", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: PROFILE_TABLE_ID, rowId: ledger.user_id, data: { column: "credits", value: charged, min: 0 } },
    { action: "update", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: USAGE_LEDGER_TABLE_ID, rowId: jobId, data: { reserved_ngn: 0, status: "rejected_refunded", error_message: "Provider rejected request; wallet refunded.", updated_at: now } }
  ] : [
    { action: "delete", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: FREE_VIDEO_CLAIMS_TABLE_ID, rowId: claimRowId },
    { action: "delete", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: USAGE_LEDGER_TABLE_ID, rowId: jobId }
  ];
  const txResponse = await fetch(appwriteBase() + "/tablesdb/transactions", { method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ ttl: 60 }) });
  const tx = await txResponse.json().catch(() => ({})); if (!txResponse.ok || !tx.$id) return false;
  const staged = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id) + "/operations", { method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ operations }) });
  if (!staged.ok) { await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), body: JSON.stringify({ rollback: true }) }).catch(() => {}); return false; }
  const committed = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ commit: true }) }); return committed.ok;
}
async function refundFailedPaidVideo(job) {
  const charged = Number(job.reserved_ngn || 0); if (charged <= 0) return false;
  const txResponse = await fetch(appwriteBase() + "/tablesdb/transactions", { method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ ttl: 60 }) });
  const tx = await txResponse.json().catch(() => ({})); if (!txResponse.ok || !tx.$id) return false;
  const operations = [
    { action: "increment", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: PROFILE_TABLE_ID, rowId: job.user_id, data: { column: "credits", value: charged, min: 0 } },
    { action: "update", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: USAGE_LEDGER_TABLE_ID, rowId: job.job_id, data: { reserved_ngn: 0, error_message: "Video failed; wallet charge refunded.", updated_at: new Date().toISOString() } }
  ];
  const staged = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id) + "/operations", { method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ operations }) });
  if (!staged.ok) { await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), body: JSON.stringify({ rollback: true }) }).catch(() => {}); return false; }
  const committed = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ commit: true }) }); return committed.ok;
}
async function reserveAiToolCharge({ userId, jobId, tool, amountNgn, characters = 0 }) {
  const profile = await usageGetRow(PROFILE_TABLE_ID, userId);
  if (!profile || Number(profile.credits || 0) < amountNgn) {
    const error = new Error("Your wallet balance is too low. Please fund your wallet and try again.");
    error.statusCode = 402;
    throw error;
  }
  const now = new Date().toISOString();
  const txResponse = await fetch(appwriteBase() + "/tablesdb/transactions", {
    method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ ttl: 90 })
  });
  const tx = await txResponse.json().catch(() => ({}));
  if (!txResponse.ok || !tx.$id) throw new Error("Could not start secure wallet billing.");
  const operations = [
    { action: "decrement", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: PROFILE_TABLE_ID, rowId: userId, data: { column: "credits", value: amountNgn, min: 0 } },
    { action: "create", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: "icha_ai_tool_ledger", rowId: jobId, data: { job_id: jobId, user_id: userId, tool, amount_ngn: amountNgn, characters, status: "reserved", created_at: now, updated_at: now } }
  ];
  const staged = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id) + "/operations", {
    method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(12000), body: JSON.stringify({ operations })
  });
  if (!staged.ok) {
    await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), body: JSON.stringify({ rollback: true }) }).catch(() => {});
    if (staged.status === 409) throw new Error("This generation request was already submitted. Refresh your projects.");
    throw new Error("Wallet reservation failed. No generation was started.");
  }
  const committed = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), {
    method: "PATCH", headers: usageHeaders(), signal: AbortSignal.timeout(12000), body: JSON.stringify({ commit: true })
  });
  if (!committed.ok) throw new Error("Wallet reservation could not be confirmed. Please check your wallet before retrying.");
}
async function refundAiToolCharge(jobId, reason) {
  const job = await usageGetRow("icha_ai_tool_ledger", jobId);
  if (!job || Number(job.amount_ngn || 0) <= 0 || job.status === "refunded") return false;
  const now = new Date().toISOString();
  const txResponse = await fetch(appwriteBase() + "/tablesdb/transactions", {
    method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(10000), body: JSON.stringify({ ttl: 90 })
  });
  const tx = await txResponse.json().catch(() => ({}));
  if (!txResponse.ok || !tx.$id) return false;
  const operations = [
    { action: "create", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: "icha_ai_tool_refunds", rowId: "r_" + jobId, data: { job_id: jobId, user_id: job.user_id, amount_ngn: Number(job.amount_ngn), created_at: now } },
    { action: "increment", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: PROFILE_TABLE_ID, rowId: job.user_id, data: { column: "credits", value: Number(job.amount_ngn), min: 0 } },
    { action: "update", databaseId: process.env.APPWRITE_DATABASE_ID, tableId: "icha_ai_tool_ledger", rowId: jobId, data: { status: "refunded", error_message: String(reason || "Generation failed; wallet refunded.").slice(0, 256), updated_at: now } }
  ];
  const staged = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id) + "/operations", {
    method: "POST", headers: usageHeaders(), signal: AbortSignal.timeout(12000), body: JSON.stringify({ operations })
  });
  if (!staged.ok) {
    await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), { method: "PATCH", headers: usageHeaders(), body: JSON.stringify({ rollback: true }) }).catch(() => {});
    return false;
  }
  const committed = await fetch(appwriteBase() + "/tablesdb/transactions/" + encodeURIComponent(tx.$id), {
    method: "PATCH", headers: usageHeaders(), signal: AbortSignal.timeout(12000), body: JSON.stringify({ commit: true })
  });
  return committed.ok;
}
app.post("/api/image/generate", async (req, res) => {
  let jobId = "";
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in before generating an image." });
    const prompt = String(req.body?.prompt || "").trim();
    if (prompt.length < 5 || prompt.length > 1000) return res.status(400).json({ error: "Describe your image in 5 to 1,000 characters." });
    if (!process.env.REPLICATE_API_TOKEN) return res.status(503).json({ error: "Image generation provider is not configured." });
    if (!await ensureUsageLedgerTables()) return res.status(503).json({ error: "Secure usage billing is not ready." });
    jobId = "img_" + crypto.randomBytes(16).toString("hex");
    await reserveAiToolCharge({ userId: current.account.$id, jobId, tool: "image", amountNgn: AI_IMAGE_PRICE_NGN });
    let providerResponse;
    try {
      providerResponse = await fetch("https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions", {
        method: "POST",
        headers: { Authorization: "Bearer " + process.env.REPLICATE_API_TOKEN, "Content-Type": "application/json", "Cancel-After": "120s" },
        body: JSON.stringify({ input: { prompt, num_outputs: 1, output_format: "webp" } }),
        signal: AbortSignal.timeout(20000)
      });
    } catch (_) {
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Provider response timed out; charge reservation retained pending status check.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", message: "The image provider is taking longer than expected. Check My Projects shortly; your reservation is being held safely." });
    }
    const prediction = await providerResponse.json().catch(() => ({}));
    if (!providerResponse.ok) {
      if (providerResponse.status >= 400 && providerResponse.status < 500) await refundAiToolCharge(jobId, "Image provider rejected the request; wallet refunded.").catch(() => false);
      else await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Image provider server error; reservation retained.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(providerResponse.status >= 500 ? 202 : 502).json({ error: providerResponse.status >= 500 ? "Image provider is temporarily unavailable. Check My Projects before retrying." : "Image provider rejected the request. Any wallet charge has been refunded.", jobId });
    }
    await usagePatchRow("icha_ai_tool_ledger", jobId, { status: String(prediction.status || "starting").slice(0, 24), provider_id: String(prediction.id || "").slice(0, 96), updated_at: new Date().toISOString() });
    return res.status(202).json({ jobId, status: prediction.status || "starting", chargedNgn: AI_IMAGE_PRICE_NGN, message: "Your image is generating. ₦200 has been deducted from your wallet." });
  } catch (error) {
    return res.status(Number(error.statusCode) || 503).json({ error: error.message || "Could not start image generation safely." });
  }
});
app.get("/api/image/jobs/:jobId", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    const jobId = String(req.params.jobId || "");
    const job = await usageGetRow("icha_ai_tool_ledger", jobId);
    if (!job || job.user_id !== current.account.$id || job.tool !== "image") return res.status(404).json({ error: "Image project not found." });
    if (job.status === "succeeded" || job.status === "failed" || job.status === "refunded") return res.json({ jobId, status: job.status, outputUrl: job.output_url || "", error: job.error_message || "" });
    if (!job.provider_id) return res.json({ jobId, status: job.status, error: job.error_message || "Image generation status is pending." });
    const predictionResponse = await fetch("https://api.replicate.com/v1/predictions/" + encodeURIComponent(job.provider_id), {
      headers: { Authorization: "Bearer " + process.env.REPLICATE_API_TOKEN }, signal: AbortSignal.timeout(12000)
    });
    const prediction = await predictionResponse.json().catch(() => ({}));
    if (!predictionResponse.ok) return res.status(503).json({ error: "Could not refresh image generation status." });
    const status = String(prediction.status || job.status).slice(0, 24);
    const output = Array.isArray(prediction.output) ? prediction.output[0] : prediction.output;
    const outputUrl = typeof output === "string" ? output : (output && typeof output.url === "function" ? output.url() : "");
    const update = { status, updated_at: new Date().toISOString() };
    if (status === "succeeded" && typeof outputUrl === "string" && /^https:\/\//i.test(outputUrl)) update.output_url = outputUrl.slice(0, 2048);
    if (status === "failed" || status === "canceled") {
      await refundAiToolCharge(jobId, "Image generation failed; wallet refunded.").catch(() => false);
      update.status = "failed";
      update.error_message = String(prediction.error || "Image generation failed; any wallet charge has been refunded.").slice(0, 256);
    }
    await usagePatchRow("icha_ai_tool_ledger", jobId, update);
    return res.json({ jobId, status: update.status, outputUrl: update.output_url || job.output_url || "", error: update.error_message || "" });
  } catch (_) { return res.status(503).json({ error: "Could not check this image project." }); }
});
app.post("/api/voice/generate", async (req, res) => {
  let jobId = "";
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in before generating speech." });
    const text = String(req.body?.text || "").trim();
    const language = String(req.body?.language || "auto").toLowerCase();
    const gender = String(req.body?.gender || "female").toLowerCase();
    if (!text || text.length > 5000) return res.status(400).json({ error: "Enter text containing 1 to 5,000 characters." });
    if (!["male", "female"].includes(gender)) return res.status(400).json({ error: "Choose a male or female voice." });
    const allowedLanguages = new Set(["auto", "en", "ha", "yo", "ig", "fr", "ar", "es"]);
    if (!allowedLanguages.has(language)) return res.status(400).json({ error: "Please select a supported language." });
    if (language === "ig") return res.status(422).json({ error: "Igbo speech is not currently confirmed by this voice provider. Please use Auto or another supported language." });
    const selectedVoiceId = gender === "male" ? (process.env.ELEVENLABS_MALE_VOICE_ID || "JBFqnCBsd6RMkjVDRZzb") : (process.env.ELEVENLABS_FEMALE_VOICE_ID || "EXAVITQu4vr4xnSDxMaL");
    if (!process.env.ELEVENLABS_API_KEY || !selectedVoiceId) return res.status(503).json({ error: "ElevenLabs is not configured. Add ELEVENLABS_API_KEY in Render. No charge has been made." });
    if (!await ensureUsageLedgerTables()) return res.status(503).json({ error: "Secure usage billing is not ready." });
    const amountNgn = Math.ceil(text.length * VOICE_PER_1000_CHARS_PRICE_NGN / 1000);
    jobId = "vox_" + crypto.randomBytes(16).toString("hex");
    await reserveAiToolCharge({ userId: current.account.$id, jobId, tool: "voice", amountNgn, characters: text.length });
    const body = { text, model_id: "eleven_v4" };
    if (language !== "auto") body.language_code = language;
    let providerResponse;
    try {
      providerResponse = await fetch("https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(selectedVoiceId) + "?output_format=mp3_44100_128", {
        method: "POST", headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "Content-Type": "application/json", Accept: "audio/mpeg" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(90000)
      });
    } catch (_) {
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Voice provider response timed out; wallet reservation retained.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", error: "The voice provider timed out. Your charge is held pending review; please do not submit the same request again yet." });
    }
    if (!providerResponse.ok) {
      if (providerResponse.status >= 400 && providerResponse.status < 500) {
        await refundAiToolCharge(jobId, "Voice provider rejected the request; wallet refunded.").catch(() => false);
        return res.status(502).json({ error: "Voice provider rejected this language or voice. Any wallet charge has been refunded." });
      }
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Voice provider server error; reservation retained.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", error: "Voice provider is temporarily unavailable. Your reservation is held safely." });
    }
    const audio = Buffer.from(await providerResponse.arrayBuffer());
    if (!audio.length || audio.length > 25 * 1024 * 1024) {
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Unexpected audio response size; reservation retained for support review.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", error: "Audio result could not be safely delivered. Your reservation is held for review." });
    }
    await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "succeeded", updated_at: new Date().toISOString() });
    res.set("Content-Type", "audio/mpeg");
    res.set("Content-Disposition", 'attachment; filename="icha-voice.mp3"');
    res.set("X-ICHA-Job-Id", jobId);
    res.set("X-ICHA-Charged-NGN", String(amountNgn));
    return res.send(audio);
  } catch (error) {
    return res.status(Number(error.statusCode) || 503).json({ error: error.message || "Could not generate speech safely." });
  }
});

app.post("/api/voice/clone", express.raw({ type: ["audio/mpeg", "audio/wav", "audio/x-wav", "audio/mp4", "audio/webm", "audio/ogg", "application/octet-stream"], limit: "15mb" }), async (req, res) => {
  let jobId = "";
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in before cloning a voice." });
    if (req.headers["x-icha-voice-owner-consent"] !== "true") return res.status(400).json({ error: "Confirm that the speaker has explicitly authorized this voice clone and that you have the right to submit the recording." });
    if (!Buffer.isBuffer(req.body) || req.body.length < 16000 || req.body.length > 15 * 1024 * 1024) return res.status(400).json({ error: "Upload a clear audio recording between 16 KB and 15 MB." });
    const mime = String(req.headers["content-type"] || "").split(";")[0].toLowerCase();
    const allowed = new Set(["audio/mpeg", "audio/wav", "audio/x-wav", "audio/mp4", "audio/webm", "audio/ogg", "application/octet-stream"]);
    if (!allowed.has(mime)) return res.status(415).json({ error: "Use an MP3, WAV, M4A/MP4, WebM or OGG audio recording." });
    const voiceName = String(req.query.name || "My ICHA Voice").trim().replace(/[^\p{L}\p{N} _-]/gu, "").slice(0, 64) || "My ICHA Voice";
    if (!process.env.ELEVENLABS_API_KEY) return res.status(503).json({ error: "Voice cloning provider is not configured. No charge has been made." });
    if (!await ensureUsageLedgerTables()) return res.status(503).json({ error: "Secure wallet billing is not ready. No charge has been made." });
    jobId = "cln_" + crypto.randomBytes(16).toString("hex");
    await reserveAiToolCharge({ userId: current.account.$id, jobId, tool: "clone", amountNgn: VOICE_CLONE_SETUP_PRICE_NGN });
    const ext = ({ "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/mp4": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "application/octet-stream": "audio" })[mime];
    const form = new FormData();
    form.append("name", voiceName);
    form.append("description", "User-submitted voice clone; speaker authorization is confirmed by the submitting customer.");
    form.append("files[]", new Blob([req.body], { type: mime }), "voice-sample." + ext);
    let providerResponse;
    try {
      providerResponse = await fetch("https://api.elevenlabs.io/v1/voices/add", {
        method: "POST", headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY }, body: form,
        signal: AbortSignal.timeout(90000)
      });
    } catch (_) {
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Voice clone provider timed out; charge held pending status review.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", error: "The provider timed out. Your ₦1,500 reservation is held safely; contact support before retrying." });
    }
    const data = await providerResponse.json().catch(() => ({}));
    if (!providerResponse.ok || !data.voice_id) {
      if (providerResponse.status >= 400 && providerResponse.status < 500) await refundAiToolCharge(jobId, "Voice clone request was rejected; wallet refunded.").catch(() => false);
      else await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Voice clone provider returned an uncertain response.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(providerResponse.status >= 500 ? 202 : 502).json({ error: providerResponse.status >= 500 ? "Voice cloning is temporarily unavailable. Check with support before retrying." : "The provider rejected this recording. Any wallet charge has been refunded." });
    }
    const requiresVerification = data.requires_verification === true;
    await usagePatchRow("icha_ai_tool_ledger", jobId, { status: requiresVerification ? "verification_required" : "succeeded", provider_id: String(data.voice_id).slice(0, 96), updated_at: new Date().toISOString() });
    return res.status(201).json({ jobId, voiceId: data.voice_id, status: requiresVerification ? "verification_required" : "succeeded", requiresVerification, chargedNgn: VOICE_CLONE_SETUP_PRICE_NGN, message: requiresVerification ? "Your voice clone was created and is awaiting the provider's voice verification. Follow the verification steps in your ElevenLabs account." : "Your voice clone has been created and ₦1,500 was deducted from your wallet." });
  } catch (error) {
    return res.status(Number(error.statusCode) || 503).json({ error: error.message || "Could not create your voice clone safely." });
  }
});

function currentMonthKey() {
  const now = new Date();
  return now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0");
}
app.get("/api/video/usage", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in to view video pricing." });
    if (!await ensureUsageLedgerTables()) return res.status(503).json({ error: "Usage protection is being prepared." });
    const claimRowId = "u_" + crypto.createHash("sha256").update(current.account.$id).digest("hex").slice(0, 32);
    const claim = await usageGetRow(FREE_VIDEO_CLAIMS_TABLE_ID, claimRowId);
    const profile = await usageGetRow(PROFILE_TABLE_ID, current.account.$id);
    return res.json({ freeVideoAvailable: !claim, paidVideoPriceNgn: PAID_VIDEO_PRICE_NGN, walletBalanceNgn: Number(profile.credits || 0), monthlyVideoLimit: null, maintenanceSubscriptionNgn: MONTHLY_MAINTENANCE_FEE_NGN, maintenanceSubscriptionPeriod: "monthly", videoDurationSeconds: VIDEO_SECONDS, videoResolution: VIDEO_RESOLUTION });
  } catch (_) { return res.status(503).json({ error: "Could not read your video and wallet details." }); }
});
app.post("/api/video/generate", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in before creating a video." });
    const prompt = String(req.body?.prompt || "").trim();
    const imageData = String(req.body?.imageData || "");
    if (prompt.length < 10 || prompt.length > 1000) return res.status(400).json({ error: "Describe the movement or scene in 10 to 1,000 characters." });
    if (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(imageData) || imageData.length > 900000) return res.status(400).json({ error: "Upload a JPG, PNG or WebP image under 900 KB after compression." });
    if (!process.env.REPLICATE_API_TOKEN) return res.status(503).json({ error: "Video generation provider is not configured." });
    if (!await ensureUsageLedgerTables()) return res.status(503).json({ error: "The durable usage ledger is not ready. No generation was started." });
    const userId = current.account.$id;
    const deviceHash = crypto.createHash("sha256").update(req.ichaDeviceToken).digest("hex");
    // Enforce the durable device-to-account signal at the point of free-claim,
    // not only in a background registration task. A second account on the same
    // browser/device must use the paid route; it cannot claim another free video.
    const deviceCheck = await recordTrialDevice(userId, req.ichaDeviceToken);
    const allowFree = !deviceCheck.reusedByAnotherAccount;
    // Do not let a second click start and charge another video while this
    // account already has a request being processed or awaiting provider status.
    const activeQuery = JSON.stringify({ method: "equal", attribute: "user_id", values: [userId] });
    const activeUrl = usageTableUrl(USAGE_LEDGER_TABLE_ID) + "/rows?" +
      new URLSearchParams({ "queries[]": activeQuery, limit: "25" }).toString();
    const activeResponse = await fetch(activeUrl, { headers: usageHeaders(), signal: AbortSignal.timeout(12000) });
    const activeBody = await activeResponse.json().catch(() => ({}));
    if (!activeResponse.ok) throw new Error("Could not verify your existing video request. Please try again shortly.");
    const activeStatuses = new Set(["reserved", "starting", "processing", "queued", "in_progress", "provider_uncertain"]);
    const activeJob = (activeBody.rows || []).find((row) =>
      activeStatuses.has(String(row.status || "").toLowerCase()) &&
      Date.now() - new Date(row.updated_at || row.created_at || 0).getTime() < 20 * 60 * 1000
    );
    if (activeJob) return res.status(409).json({
      error: "You already have a video request processing. Open My Projects and refresh its status before submitting another.",
      jobId: activeJob.job_id,
      existing: true
    });
    const jobId = "j_" + crypto.randomBytes(16).toString("hex");
    const monthKey = currentMonthKey();
    const reservation = await stageAndCommitUsageReservation({ userId, deviceHash, jobId, prompt, monthKey, allowFree });
    let providerResponse;
    try {
      providerResponse = await fetch("https://api.replicate.com/v1/models/minimax/video-01/predictions", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + process.env.REPLICATE_API_TOKEN,
          "Content-Type": "application/json",
          "Cancel-After": "180s"
        },
        body: JSON.stringify({ input: { prompt, first_frame_image: imageData, prompt_optimizer: true } }),
        signal: AbortSignal.timeout(20000)
      });
    } catch (_) {
      await usagePatchRow(USAGE_LEDGER_TABLE_ID, jobId, { status: "provider_uncertain", error_message: "Provider response timed out; reservation retained for safety.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", message: "The provider response is taking longer than expected. Your budget reservation is retained safely; check My Projects shortly." });
    }
    const prediction = await providerResponse.json().catch(() => ({}));
    if (!providerResponse.ok) {
      // Release only for an explicit 4xx rejection; retain budget on 5xx because
      // the provider may have accepted the request before returning an error.
      if (providerResponse.status >= 400 && providerResponse.status < 500) {
        await releaseRejectedVideoReservation({ ...reservation, jobId }).catch(() => false);
      } else {
        await usagePatchRow(USAGE_LEDGER_TABLE_ID, jobId, { status: "provider_uncertain", error_message: "Provider returned a server error; reservation retained.", updated_at: new Date().toISOString() }).catch(() => {});
      }
      return res.status(providerResponse.status >= 500 ? 202 : 502).json({
        error: providerResponse.status >= 500 ? "The video provider is temporarily unavailable. Any uncertain reservation is held safely." : "The video provider rejected this request. Any wallet charge was refunded; you can try again.",
        status: providerResponse.status >= 500 ? "provider_uncertain" : "rejected"
      });
    }
    const predictionUrl = prediction.urls?.get || "";
    await usagePatchRow(USAGE_LEDGER_TABLE_ID, jobId, {
      status: String(prediction.status || "starting").slice(0, 24),
      prediction_id: String(prediction.id || "").slice(0, 64),
      prediction_url: String(predictionUrl).slice(0, 512),
      updated_at: new Date().toISOString()
    });
    return res.status(202).json({ jobId, status: prediction.status || "starting", chargedNgn: reservation.chargedNgn, free: reservation.free, message: reservation.free ? "Your lifetime free video is processing. You can check its progress in My Projects." : "Your video is processing. NGN 765 has been deducted from your wallet." });
  } catch (error) {
    const status = Number(error.statusCode) || 503;
    return res.status(status).json({ error: error.message || "Could not start video generation safely." });
  }
});

app.post("/api/video/lipsync", async (req, res) => {
  let jobId = "";
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in before making a video speak." });
    if (!process.env.SYNC_API_KEY) return res.status(503).json({ error: "Lip-sync is not enabled yet. The administrator must add SYNC_API_KEY in Render." });
    if (!process.env.ELEVENLABS_API_KEY) return res.status(503).json({ error: "Voice generation is not configured. No charge has been made." });
    const videoJobId = String(req.body?.videoJobId || "");
    const text = String(req.body?.text || "").trim();
    const language = String(req.body?.language || "auto").toLowerCase();
    const gender = String(req.body?.gender || "female").toLowerCase();
    if (!/^j_[a-f0-9]{32}$/.test(videoJobId)) return res.status(400).json({ error: "Choose a valid completed video project." });
    if (!text || text.length > 5000) return res.status(400).json({ error: "Enter speech containing 1 to 5,000 characters." });
    if (!["male", "female"].includes(gender)) return res.status(400).json({ error: "Choose a male or female voice." });
    if (!new Set(["auto", "en", "ha", "yo", "fr", "ar", "es"]).has(language)) return res.status(400).json({ error: "Choose a supported speech language." });
    const videoJob = await usageGetRow(USAGE_LEDGER_TABLE_ID, videoJobId);
    if (!videoJob || videoJob.user_id !== current.account.$id || videoJob.status !== "succeeded" || !/^https:\/\//i.test(String(videoJob.output_url || ""))) {
      return res.status(404).json({ error: "That completed video was not found in your account. Refresh My Projects and try again." });
    }
    const voiceId = gender === "male" ? (process.env.ELEVENLABS_MALE_VOICE_ID || "JBFqnCBsd6RMkjVDRZzb") : (process.env.ELEVENLABS_FEMALE_VOICE_ID || "EXAVITQu4vr4xnSDxMaL");
    if (!voiceId) return res.status(503).json({ error: "The selected voice is not configured. No charge has been made." });
    if (!await ensureUsageLedgerTables()) return res.status(503).json({ error: "Secure usage billing is not ready. No generation was started." });
    const chargeNgn = Math.ceil(text.length * VOICE_PER_1000_CHARS_PRICE_NGN / 1000);
    jobId = "lip_" + crypto.randomBytes(16).toString("hex");
    await reserveAiToolCharge({ userId: current.account.$id, jobId, tool: "lipsync", amountNgn: chargeNgn, characters: text.length });

    let audioResponse;
    try {
      const speechBody = { text, model_id: "eleven_v4" };
      if (language !== "auto") speechBody.language_code = language;
      audioResponse = await fetch("https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(voiceId) + "?output_format=mp3_44100_128", {
        method: "POST",
        headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "Content-Type": "application/json", Accept: "audio/mpeg" },
        body: JSON.stringify(speechBody),
        signal: AbortSignal.timeout(90000)
      });
    } catch (_) {
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Speech provider timed out; wallet reservation retained for review.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", message: "Speech generation timed out. Your reservation is held safely; check My Projects before retrying." });
    }
    if (!audioResponse.ok) {
      if (audioResponse.status >= 400 && audioResponse.status < 500) {
        await refundAiToolCharge(jobId, "Speech provider rejected the request; wallet refunded.").catch(() => false);
        return res.status(502).json({ error: "The voice provider rejected this speech request. Any wallet charge has been refunded." });
      }
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Speech provider server error; reservation retained.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", message: "The voice provider is temporarily unavailable. Your reservation is held safely." });
    }
    const audioBytes = Buffer.from(await audioResponse.arrayBuffer());
    if (!audioBytes.length || audioBytes.length > 25 * 1024 * 1024) {
      await refundAiToolCharge(jobId, "Speech output was empty or exceeded the safe size limit; wallet refunded.").catch(() => false);
      return res.status(502).json({ error: "The generated speech file was not usable. Any wallet charge has been refunded." });
    }

    let sourceVideo;
    try {
      sourceVideo = await fetch(videoJob.output_url, { signal: AbortSignal.timeout(120000) });
    } catch (_) {
      await refundAiToolCharge(jobId, "Source video could not be downloaded; wallet refunded.").catch(() => false);
      return res.status(502).json({ error: "Could not retrieve your source video. Any wallet charge has been refunded." });
    }
    if (!sourceVideo.ok) {
      await refundAiToolCharge(jobId, "Source video could not be retrieved; wallet refunded.").catch(() => false);
      return res.status(502).json({ error: "Your source video is no longer available. Any wallet charge has been refunded." });
    }
    const videoBytes = Buffer.from(await sourceVideo.arrayBuffer());
    if (!videoBytes.length || videoBytes.length > 100 * 1024 * 1024) {
      await refundAiToolCharge(jobId, "Source video exceeded the safe size limit; wallet refunded.").catch(() => false);
      return res.status(413).json({ error: "The source video is too large for lip-sync processing. Any wallet charge has been refunded." });
    }

    const multipart = new FormData();
    multipart.append("video", new Blob([videoBytes], { type: "video/mp4" }), "icha-source.mp4");
    multipart.append("audio", new Blob([audioBytes], { type: "audio/mpeg" }), "icha-speech.mp3");
    multipart.append("model", process.env.SYNC_LIPSYNC_MODEL || "lipsync-2");
    let syncResponse;
    try {
      syncResponse = await fetch("https://api.sync.so/v2/generate", {
        method: "POST",
        headers: { "x-api-key": process.env.SYNC_API_KEY, "Idempotency-Key": jobId },
        body: multipart,
        signal: AbortSignal.timeout(120000)
      });
    } catch (_) {
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Lip-sync provider response timed out; reservation retained.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", message: "Lip-sync is taking longer than expected. Your reservation is held safely; check My Projects before retrying." });
    }
    const syncJob = await syncResponse.json().catch(() => ({}));
    if (!syncResponse.ok || !syncJob.id) {
      if (syncResponse.status >= 400 && syncResponse.status < 500) {
        await refundAiToolCharge(jobId, "Lip-sync provider rejected the request; wallet refunded.").catch(() => false);
        return res.status(502).json({ error: "The lip-sync provider rejected this video. Any speech charge has been refunded." });
      }
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "provider_uncertain", error_message: "Lip-sync provider returned an uncertain response; reservation retained.", updated_at: new Date().toISOString() }).catch(() => {});
      return res.status(202).json({ jobId, status: "provider_uncertain", message: "The lip-sync provider has not confirmed the request yet. Your reservation is held safely." });
    }
    await usagePatchRow("icha_ai_tool_ledger", jobId, {
      status: String(syncJob.status || "processing").toLowerCase().slice(0, 24),
      provider_id: String(syncJob.id).slice(0, 96),
      updated_at: new Date().toISOString()
    });
    return res.status(202).json({ jobId, status: syncJob.status || "PENDING", message: "Your talking video is processing. The speech charge is ₦" + chargeNgn + "; lip-sync provider usage is billed to the studio's Sync account." });
  } catch (error) {
    return res.status(Number(error.statusCode) || 503).json({ error: error.message || "Could not start lip-sync safely." });
  }
});

app.get("/api/video/lipsync/:jobId", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    const jobId = String(req.params.jobId || "");
    if (!/^lip_[a-f0-9]{32}$/.test(jobId)) return res.status(400).json({ error: "Invalid lip-sync job ID." });
    const job = await usageGetRow("icha_ai_tool_ledger", jobId);
    if (!job || job.user_id !== current.account.$id || job.tool !== "lipsync") return res.status(404).json({ error: "Talking video project not found." });
    if (job.status === "succeeded" || job.status === "failed" || job.status === "refunded") {
      return res.json({ jobId, status: job.status, outputUrl: job.output_url || "", error: job.error_message || "" });
    }
    if (!job.provider_id) return res.json({ jobId, status: job.status, error: job.error_message || "Waiting for lip-sync provider confirmation." });
    const response = await fetch("https://api.sync.so/v2/generate/" + encodeURIComponent(job.provider_id), {
      headers: { "x-api-key": process.env.SYNC_API_KEY },
      signal: AbortSignal.timeout(20000)
    });
    const generation = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(503).json({ error: "Could not refresh lip-sync progress right now." });
    const providerStatus = String(generation.status || "PENDING").toUpperCase();
    const now = new Date().toISOString();
    if (providerStatus === "COMPLETED" && /^https:\/\//i.test(String(generation.outputUrl || ""))) {
      await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "succeeded", output_url: String(generation.outputUrl).slice(0, 2048), updated_at: now });
      return res.json({ jobId, status: "succeeded", outputUrl: generation.outputUrl });
    }
    if (["FAILED", "REJECTED", "NO_OP"].includes(providerStatus) || (providerStatus === "COMPLETED" && !generation.outputUrl)) {
      const reason = String(generation.error || (providerStatus === "NO_OP" ? "No speaking face was detected in this clip. Try a video with a clear, front-facing person." : "Lip-sync generation did not complete."));
      const refunded = await refundAiToolCharge(jobId, reason + " Speech charge refunded.");
      if (!refunded && Number(job.amount_ngn || 0) > 0) return res.status(503).json({ error: "Lip-sync failed, but the wallet refund is still being processed. Please refresh shortly." });
      return res.json({ jobId, status: "failed", error: reason });
    }
    await usagePatchRow("icha_ai_tool_ledger", jobId, { status: "processing", updated_at: now });
    return res.json({ jobId, status: "processing" });
  } catch (_) {
    return res.status(503).json({ error: "Could not check this talking video right now." });
  }
});

app.get("/api/video/jobs", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    if (!usageLedgerReady) return res.status(503).json({ error: "Project history is not ready." });
    const databaseId = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
    const tableId = encodeURIComponent(USAGE_LEDGER_TABLE_ID);
    const query = JSON.stringify({ method: "equal", attribute: "user_id", values: [current.account.$id] });
    const url = appwriteBase() + "/tablesdb/" + databaseId + "/tables/" + tableId + "/rows?" +
      new URLSearchParams({ "queries[]": query, limit: "25" }).toString();
    const response = await fetch(url, { headers: usageHeaders(), signal: AbortSignal.timeout(12000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Project history query failed: HTTP " + response.status + ", type=" + String(body.type || "unknown").slice(0, 80) + ", message=" + String(body.message || "").slice(0, 180));
      return res.status(502).json({ error: "Could not load your projects. Please try again shortly." });
    }
    return res.json({ jobs: (body.rows || []).map((row) => ({
      jobId: row.job_id,
      prompt: row.prompt,
      status: row.status,
      createdAt: row.created_at,
      outputUrl: row.output_url || "",
      error: row.error_message || ""
    })) });
  } catch (_) { return res.status(503).json({ error: "Could not load your projects." }); }
});
app.get("/api/video/jobs/:jobId", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    const jobId = String(req.params.jobId || "");
    if (!/^j_[a-f0-9]{32}$/.test(jobId)) return res.status(400).json({ error: "Invalid job ID." });
    const job = await usageGetRow(USAGE_LEDGER_TABLE_ID, jobId);
    if (!job || job.user_id !== current.account.$id) return res.status(404).json({ error: "Project not found." });
    if (!job.prediction_url) return res.json({ jobId, status: job.status, message: job.error_message || "Waiting for provider confirmation." });
    const response = await fetch(job.prediction_url, {
      headers: { Authorization: "Bearer " + process.env.REPLICATE_API_TOKEN },
      signal: AbortSignal.timeout(12000)
    });
    const prediction = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(502).json({ error: "Could not check video progress right now." });
    const status = String(prediction.status || job.status).slice(0, 24);
    const outputValue = prediction.output;
    const outputUrl = typeof outputValue === "string" ? outputValue
      : Array.isArray(outputValue) ? outputValue.find((item) => typeof item === "string") || "" : "";
    const update = { status, updated_at: new Date().toISOString() };
    if (status === "succeeded" && /^https:\/\//i.test(outputUrl)) update.output_url = outputUrl.slice(0, 2048);
    if ((status === "failed" || status === "canceled") && job.status !== "failed" && job.status !== "canceled") {
      if (Number(job.reserved_ngn || 0) > 0) {
        const refunded = await refundFailedPaidVideo(job);
        if (!refunded) throw new Error("Paid video refund could not be completed yet.");
        update.reserved_ngn = 0;
        update.error_message = String(prediction.error || "Video generation failed. Your NGN 765 wallet charge has been refunded.").slice(0, 256);
      } else {
        update.error_message = String(prediction.error || "The provider could not complete this free video. Your free offer has been released so you can retry.").slice(0, 256);
        const claimRowId = "u_" + crypto.createHash("sha256").update(current.account.$id).digest("hex").slice(0, 32);
        await fetch(usageTableUrl(FREE_VIDEO_CLAIMS_TABLE_ID) + "/rows/" + encodeURIComponent(claimRowId), { method: "DELETE", headers: usageHeaders(), signal: AbortSignal.timeout(10000) }).then((r) => { if (!r.ok && r.status !== 404) throw new Error("Free claim release failed."); });
      }
    }
    await usagePatchRow(USAGE_LEDGER_TABLE_ID, jobId, update);
    return res.json({ jobId, status, outputUrl: update.output_url || job.output_url || "", error: update.error_message || job.error_message || "" });
  } catch (_) { return res.status(503).json({ error: "Could not check this project right now." }); }
});

function isConfiguredAdmin(account) {
  const configured = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return Boolean(configured && account && String(account.email || "").trim().toLowerCase() === configured);
}
async function adminReadRows(tableId, limit = 100) {
  const response = await fetch(usageTableUrl(tableId) + "/rows?" + new URLSearchParams({ limit: String(limit) }).toString(), { headers: usageHeaders(), signal: AbortSignal.timeout(12000) });
  if (response.status === 404) return [];
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Could not read " + tableId + " (HTTP " + response.status + ").");
  return Array.isArray(body.rows) ? body.rows : [];
}
app.get("/api/admin/me", async (req, res) => {
  try { const current = await requireAccount(req); if (!current) return res.status(401).json({ admin: false }); return res.json({ admin: isConfiguredAdmin(current.account) }); }
  catch (_) { return res.status(503).json({ admin: false }); }
});
app.get("/api/admin/data", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    if (!isConfiguredAdmin(current.account)) return res.status(403).json({ error: "Administrator access is restricted." });
    const ids = ["icha_customer_profiles", "icha_wallet_transactions", "icha_ai_usage_ledger", "icha_ai_tool_ledger"];
    const results = await Promise.all(ids.map(async id => { try { return [id, await adminReadRows(id, 100), ""]; } catch (e) { return [id, [], String(e.message || "Unavailable")]; } }));
    const tables = Object.fromEntries(results.map(([id, rows, error]) => [id, { rows, error }]));
    const profiles = tables.icha_customer_profiles.rows, payments = tables.icha_wallet_transactions.rows;
    const paid = payments.filter(row => ["success", "successful", "paid"].includes(String(row.status || "").toLowerCase()));
    return res.json({ summary: { usersLoaded: profiles.length, depositsNgn: Math.round(paid.reduce((sum, row) => sum + Number(row.amount_kobo || 0), 0) / 100), walletBalancesNgn: profiles.reduce((sum, row) => sum + Number(row.credits || 0), 0), videoJobsLoaded: tables.icha_ai_usage_ledger.rows.length, aiToolJobsLoaded: tables.icha_ai_tool_ledger.rows.length }, tables, generatedAt: new Date().toISOString() });
  } catch (error) { return res.status(503).json({ error: error.message || "Admin dashboard data is temporarily unavailable." }); }
});

const PUSH_TABLE_ID = "icha_push_subscriptions";
let pushTableReady = false;
async function ensurePushSubscriptionsTable() {
  try {
    pushTableReady = await ensureUsageTable(PUSH_TABLE_ID, "ICHA Push Subscriptions", [
      { key: "user_id", type: "string", size: 36, required: true },
      { key: "endpoint", type: "string", size: 2048, required: true },
      { key: "p256dh", type: "string", size: 256, required: true },
      { key: "auth", type: "string", size: 256, required: true },
      { key: "created_at", type: "datetime", required: true }
    ], [{ key: "user_id_idx", type: "key", attributes: ["user_id"] }]);
    if (pushTableReady) console.log("ICHA push subscription storage ready.");
  } catch (error) {
    pushTableReady = false;
    console.error("Push subscription table setup failed: " + String(error.message || "unknown").slice(0, 160));
  }
}
function pushWebUrl() { return usageTableUrl(PUSH_TABLE_ID); }
function pushWebConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT);
}
const webPush = require("web-push");
if (pushWebConfigured()) webPush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
app.get("/api/push/public-key", (_req, res) => {
  if (!pushWebConfigured()) return res.status(503).json({ error: "Push notifications are not configured yet." });
  return res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});
app.post("/api/push/subscribe", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in before enabling notifications." });
    if (!pushTableReady) return res.status(503).json({ error: "Notification storage is not ready. Please try again shortly." });
    if (!pushWebConfigured()) return res.status(503).json({ error: "Push notifications are not configured." });
    const subscription = req.body?.subscription;
    const endpoint = String(subscription?.endpoint || "");
    const p256dh = String(subscription?.keys?.p256dh || "");
    const auth = String(subscription?.keys?.auth || "");
    if (!endpoint.startsWith("https://") || endpoint.length > 2048 || !p256dh || p256dh.length > 256 || !auth || auth.length > 256) {
      return res.status(400).json({ error: "Invalid push subscription." });
    }
    const rowId = crypto.createHash("sha256").update(String(current.account.$id) + "|" + endpoint).digest("hex").slice(0, 36);
    const url = pushWebUrl() + "/rows/" + encodeURIComponent(rowId);
    const data = { user_id: current.account.$id, endpoint, p256dh, auth, created_at: new Date().toISOString() };
    const existing = await fetch(url, { headers: usageHeaders(), signal: AbortSignal.timeout(10000) });
    let saved;
    if (existing.ok) {
      saved = await fetch(url, { method: "PATCH", headers: usageHeaders(), body: JSON.stringify({ data }), signal: AbortSignal.timeout(12000) });
    } else if (existing.status === 404) {
      saved = await fetch(pushWebUrl() + "/rows", { method: "POST", headers: usageHeaders(), body: JSON.stringify({ rowId, data }), signal: AbortSignal.timeout(12000) });
    } else {
      return res.status(502).json({ error: "Could not check notification subscription storage." });
    }
    if (!saved.ok) return res.status(502).json({ error: "Could not save this notification subscription." });
    return res.json({ ok: true, subscribed: true });
  } catch (_) { return res.status(503).json({ error: "Could not enable push notifications right now." }); }
});
app.delete("/api/push/subscribe", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    const endpoint = String(req.body?.endpoint || "");
    if (!endpoint.startsWith("https://")) return res.status(400).json({ error: "Invalid notification endpoint." });
    const rowId = crypto.createHash("sha256").update(String(current.account.$id) + "|" + endpoint).digest("hex").slice(0, 36);
    const deleted = await fetch(pushWebUrl() + "/rows/" + encodeURIComponent(rowId), { method: "DELETE", headers: usageHeaders(), signal: AbortSignal.timeout(10000) });
    if (!deleted.ok && deleted.status !== 404) return res.status(502).json({ error: "Could not remove this notification subscription." });
    return res.json({ ok: true, subscribed: false });
  } catch (_) { return res.status(503).json({ error: "Could not update notification settings." }); }
});
app.get("/api/admin/push/stats", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    if (!isConfiguredAdmin(current.account)) return res.status(403).json({ error: "Administrator access is restricted." });
    if (!pushTableReady) return res.status(503).json({ error: "Push subscription storage is not ready." });
    const rows = await adminReadRows(PUSH_TABLE_ID, 500);
    return res.json({ subscribers: rows.length, ready: pushWebConfigured() });
  } catch (_) { return res.status(503).json({ error: "Could not load push notification status." }); }
});
app.post("/api/admin/push/send", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    if (!isConfiguredAdmin(current.account)) return res.status(403).json({ error: "Administrator access is restricted." });
    if (!pushTableReady || !pushWebConfigured()) return res.status(503).json({ error: "Push notification service is not configured." });
    const title = String(req.body?.title || "").trim().slice(0, 80);
    const message = String(req.body?.message || "").trim().slice(0, 500);
    let targetUrl = String(req.body?.url || "/").trim().slice(0, 500);
    if (!title || !message) return res.status(400).json({ error: "Enter a notification title and message." });
    if (!targetUrl.startsWith("/") || targetUrl.startsWith("//")) targetUrl = "/";
    const rows = await adminReadRows(PUSH_TABLE_ID, 500);
    let sent = 0, failed = 0, removed = 0;
    const payload = JSON.stringify({ title, body: message, url: targetUrl, icon: "/icon-192.png", badge: "/icon-192.png" });
    for (const row of rows) {
      try {
        await webPush.sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload, { TTL: 86400, urgency: "normal" });
        sent++;
      } catch (error) {
        failed++;
        if (error.statusCode === 404 || error.statusCode === 410) {
          const rowId = row.$id || row.$rowId;
          if (rowId) {
            const del = await fetch(pushWebUrl() + "/rows/" + encodeURIComponent(rowId), { method: "DELETE", headers: usageHeaders(), signal: AbortSignal.timeout(8000) }).catch(() => null);
            if (del?.ok || del?.status === 404) removed++;
          }
        }
      }
    }
    return res.json({ ok: true, total: rows.length, sent, failed, removed });
  } catch (error) { return res.status(503).json({ error: "Notification send failed: " + String(error.message || "temporary error").slice(0, 180) }); }
});
app.get("/api/admin/registrations", async (req, res) => {
  try {
    const current = await requireAccount(req);
    if (!current) return res.status(401).json({ error: "Please sign in." });
    if (!isConfiguredAdmin(current.account)) return res.status(403).json({ error: "Administrator access is restricted." });
    const query = JSON.stringify({ method: "orderDesc", attribute: "$createdAt" });
    const url = appwriteBase() + "/users?" + new URLSearchParams({ "queries[]": query, limit: "30" }).toString();
    const response = await fetch(url, { headers: usageHeaders(), signal: AbortSignal.timeout(12000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(502).json({ error: "Could not read recent registrations (HTTP " + response.status + ")." });
    const registrations = (Array.isArray(body.users) ? body.users : []).map(user => ({
      id: String(user.$id || ""), name: String(user.name || "New customer").slice(0, 128),
      email: String(user.email || "").slice(0, 128), createdAt: user.$createdAt || null
    }));
    return res.json({ registrations, generatedAt: new Date().toISOString() });
  } catch (_) { return res.status(503).json({ error: "Registration notifications are temporarily unavailable." }); }
});


const FACEBOOK_GRAPH_VERSION = String(process.env.FACEBOOK_GRAPH_API_VERSION || "v27.0").replace(/^v?/, "v");
const facebookRepliedCommentIds = new Map();
function verifyFacebookSignature(req) {
  const appSecret = process.env.FACEBOOK_APP_SECRET;
  const signature = String(req.headers["x-hub-signature-256"] || "");
  if (!appSecret || !req.rawBody || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", appSecret).update(req.rawBody).digest("hex");
  const suppliedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return suppliedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}
app.get("/webhooks/facebook", (req, res) => {
  const mode = String(req.query["hub.mode"] || "");
  const token = String(req.query["hub.verify_token"] || "");
  const challenge = String(req.query["hub.challenge"] || "");
  if (mode === "subscribe" && process.env.FACEBOOK_VERIFY_TOKEN && token === process.env.FACEBOOK_VERIFY_TOKEN) {
    return res.status(200).type("text/plain").send(challenge);
  }
  return res.sendStatus(403);
});
app.post("/webhooks/facebook", async (req, res) => {
  if (!verifyFacebookSignature(req)) return res.sendStatus(401);
  if (req.body?.object !== "page") return res.sendStatus(404);
  // Acknowledge promptly; process supported comment events asynchronously.
  res.sendStatus(200);
  const pageToken = process.env.FACEBOOK_PAGE_ACCESS_TOKEN;
  const pageId = String(process.env.FACEBOOK_PAGE_ID || "");
  if (!pageToken || !pageId) return;
  const message = String(process.env.FACEBOOK_AUTO_REPLY_TEXT ||
    "Thanks for your comment! We appreciate your support. Visit https://studio.tanphat.shop").trim().slice(0, 900);
  const events = (Array.isArray(req.body.entry) ? req.body.entry : []).flatMap(entry =>
    (Array.isArray(entry.changes) ? entry.changes : []).map(change => change.value || {})
  );
  for (const event of events) {
    const commentId = String(event.comment_id || event.id || "");
    const senderId = String(event.from?.id || "");
    if (event.item !== "comment" || event.verb !== "add" || !commentId || senderId === pageId) continue;
    if (facebookRepliedCommentIds.has(commentId)) continue;
    facebookRepliedCommentIds.set(commentId, Date.now());
    // Bound memory usage and avoid duplicate replies during webhook retries.
    if (facebookRepliedCommentIds.size > 5000) {
      const oldest = facebookRepliedCommentIds.keys().next().value;
      facebookRepliedCommentIds.delete(oldest);
    }
    try {
      const endpoint = "https://graph.facebook.com/" + FACEBOOK_GRAPH_VERSION + "/" + encodeURIComponent(commentId) + "/comments";
      const reply = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ message, access_token: pageToken }),
        signal: AbortSignal.timeout(12000)
      });
      if (!reply.ok) {
        facebookRepliedCommentIds.delete(commentId);
        const details = await reply.json().catch(() => ({}));
        console.error("Facebook comment reply failed: HTTP " + reply.status + ", code=" + String(details.error?.code || "unknown"));
      }
    } catch (_) {
      facebookRepliedCommentIds.delete(commentId);
      console.error("Facebook comment reply failed: network error.");
    }
  }
});

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", app: "ICHA AI Studio" });
});

app.get("/api/status", (_req, res) => {
  res.json({
    videoProviderConfigured: Boolean(process.env.REPLICATE_API_TOKEN),
    voiceProviderConfigured: Boolean(process.env.ELEVENLABS_API_KEY),
    generationEnabled: Boolean(process.env.REPLICATE_API_TOKEN && usageLedgerReady && freeVideoClaimsReady),
    freeVideosPerCustomer: FREE_VIDEO_LIMIT_PER_CUSTOMER,
    freeVideoPolicy: FREE_VIDEO_POLICY,
    freeVideosActive: Boolean(usageLedgerReady && freeVideoClaimsReady),
    monthlyMaintenanceFeeNgn: MONTHLY_MAINTENANCE_FEE_NGN,
    monthlyAiBudgetEnforced: false,
    usageLedgerReady: Boolean(usageLedgerReady && freeVideoClaimsReady),
    videoModel: VIDEO_MODEL,
    videoDurationSeconds: VIDEO_SECONDS,
    videoResolution: VIDEO_RESOLUTION,
    aiImagePriceNgn: AI_IMAGE_PRICE_NGN,
    voicePricePer1000CharactersNgn: VOICE_PER_1000_CHARS_PRICE_NGN,
    voiceCloneSetupPriceNgn: VOICE_CLONE_SETUP_PRICE_NGN,
    note: "The one lifetime free-video claim is protected by the durable Appwrite usage ledger. NGN 3000 is a site-maintenance subscription, not an AI-generation cap."
  });
});

// Verify both credentials with non-billable account/profile requests.
// Return only HTTP status and a safe error category; never return keys or provider response bodies.
// Check Appwrite access to the configured customer table without exposing credentials.
app.get("/api/appwrite-check", async (_req, res) => {
  const required = [
    "APPWRITE_ENDPOINT",
    "APPWRITE_PROJECT_ID",
    "APPWRITE_DATABASE_ID",
    "APPWRITE_CUSTOMERS_TABLE_ID",
    "APPWRITE_API_KEY"
  ];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) {
    return res.status(503).json({
      configured: false,
      connected: false,
      missing
    });
  }

  try {
    let endpoint = process.env.APPWRITE_ENDPOINT.trim();
    while (endpoint.endsWith("/")) endpoint = endpoint.slice(0, -1);
    if (!endpoint.toLowerCase().endsWith("/v1")) endpoint += "/v1";
    const databaseId = encodeURIComponent(process.env.APPWRITE_DATABASE_ID);
    const tableId = encodeURIComponent(process.env.APPWRITE_CUSTOMERS_TABLE_ID);
    const response = await fetch(
      `${endpoint}/tablesdb/${databaseId}/tables/${tableId}`,
      {
        method: "GET",
        headers: {
          "X-Appwrite-Project": process.env.APPWRITE_PROJECT_ID,
          "X-Appwrite-Key": process.env.APPWRITE_API_KEY
        },
        signal: AbortSignal.timeout(10000)
      }
    );
    if (!response.ok) {
      return res.status(502).json({
        configured: true,
        connected: false,
        httpStatus: response.status,
        error: response.status === 401 ? "unauthorized"
          : response.status === 403 ? "permission_denied"
          : response.status === 404 ? "database_or_table_not_found"
          : response.status === 429 ? "rate_limited"
          : "appwrite_error"
      });
    }
    return res.json({
      configured: true,
      connected: true,
      databaseAccess: true,
      customersTableAccess: true
    });
  } catch (error) {
    return res.status(502).json({
      configured: true,
      connected: false,
      error: error && error.name === "TimeoutError" ? "timeout" : "network_error"
    });
  }
});

app.get("/api/provider-check", async (_req, res) => {
  const result = {
    replicate: { configured: Boolean(process.env.REPLICATE_API_TOKEN), connected: false },
    elevenlabs: { configured: Boolean(process.env.ELEVENLABS_API_KEY), connected: false },
    sync: { configured: Boolean(process.env.SYNC_API_KEY), connected: false }
  };

  const check = async (provider, url, headers) => {
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(10000)
      });
      result[provider].connected = response.ok;
      result[provider].httpStatus = response.status;
      if (!response.ok) {
        result[provider].error = response.status === 401 ? "unauthorized"
          : response.status === 403 ? "forbidden_or_missing_permission"
          : response.status === 429 ? "rate_limited"
          : "provider_error";
      }
    } catch (error) {
      result[provider].error = error && error.name === "TimeoutError" ? "timeout" : "network_error";
    }
  };

  const checks = [];
  if (result.replicate.configured) {
    checks.push(check("replicate", "https://api.replicate.com/v1/account", {
      Authorization: `Bearer ${process.env.REPLICATE_API_TOKEN}`
    }));
  }
  if (result.elevenlabs.configured) {
    checks.push(check("elevenlabs", "https://api.elevenlabs.io/v1/user", {
      "xi-api-key": process.env.ELEVENLABS_API_KEY
    }));
  }
  if (result.sync.configured) {
    checks.push(check("sync", "https://api.sync.so/v2/account", {
      "x-api-key": process.env.SYNC_API_KEY
    }));
  }

  await Promise.all(checks);
  res.json({
    providers: result,
    allConnected: result.replicate.connected && result.elevenlabs.connected && result.sync.connected,
    lipSyncEnabled: Boolean(process.env.SYNC_API_KEY && process.env.ELEVENLABS_API_KEY),
    generationEnabled: Boolean(process.env.REPLICATE_API_TOKEN && usageLedgerReady && freeVideoClaimsReady),
    note: "Provider connectivity is diagnostic only. Video generation requires the provider and durable usage/free-claim ledgers. Paid generations cost NGN 765 each and are wallet-funded."
  });
});

app.get("/reset-password.html", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "reset-password.html"));
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

ensureCustomerProfileTable();
ensureWalletTable();
ensureTrialDeviceTable().then((ready) => { trialDeviceTableReady = ready; if (ready) console.log("ICHA trial device checks ready."); });
ensureUsageLedgerTables().then((ready) => { if (ready) console.log("ICHA durable usage and lifetime free-video ledgers ready."); });
ensurePushSubscriptionsTable();

app.listen(PORT, "0.0.0.0", () => {
  console.log("ICHA AI Studio listening on port " + PORT);
});

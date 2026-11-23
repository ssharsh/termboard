import { createServer } from "node:http";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";
import { createWorker } from "tesseract.js";

const PORT = Number(process.env.PORT || 4174);
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PAGES = 100;
const MAX_TEXT_CHARS = 160_000;
const MAX_OCR_PAGES = 40;
const GOOGLE_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
const GOOGLE_REDIRECT_DEFAULT = `http://127.0.0.1:${PORT}/api/google/callback`;
const AUTH_COOKIE = "termboard_auth";
const ROOT_DIR = dirname(fileURLToPath(import.meta.url));
const DATABASE_PATH = process.env.TERMBOARD_DB_PATH || join(ROOT_DIR, ".data", "termboard.sqlite");
const OCR_CACHE_DIR = join(dirname(DATABASE_PATH), "tesseract");
mkdirSync(dirname(DATABASE_PATH), { recursive: true });
const database = new DatabaseSync(DATABASE_PATH);
database.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    email_verified_at TEXT,
    created_at TEXT NOT NULL,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    stripe_subscription_status TEXT NOT NULL DEFAULT 'inactive',
    stripe_event_created INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspaces (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS google_credentials (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    encrypted_tokens TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_email_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stripe_webhook_events (
    event_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS premium_ai_usage (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    month_key TEXT NOT NULL,
    usage_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, month_key)
  );
`);
const userColumns = new Set(database.prepare("PRAGMA table_info(users)").all().map((column) => column.name));
if (!userColumns.has("email_verified_at")) {
  database.exec("ALTER TABLE users ADD COLUMN email_verified_at TEXT");
  database.exec("UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL");
}
if (!userColumns.has("stripe_customer_id")) database.exec("ALTER TABLE users ADD COLUMN stripe_customer_id TEXT");
if (!userColumns.has("stripe_subscription_id")) database.exec("ALTER TABLE users ADD COLUMN stripe_subscription_id TEXT");
if (!userColumns.has("stripe_subscription_status")) database.exec("ALTER TABLE users ADD COLUMN stripe_subscription_status TEXT NOT NULL DEFAULT 'inactive'");
if (!userColumns.has("stripe_event_created")) database.exec("ALTER TABLE users ADD COLUMN stripe_event_created INTEGER NOT NULL DEFAULT 0");
const googleOauthStates = new Map();
const authAttempts = new Map();
let stripePriceCache = { expiresAt: 0, label: null };
const PREMIUM_AI_MONTHLY_LIMIT = 5;

const pageFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]],
  ["/service-worker.js", ["service-worker.js", "text/javascript; charset=utf-8"]],
  ["/assets/termboard-180.png", ["assets/termboard-180.png", "image/png"]],
  ["/assets/termboard-192.png", ["assets/termboard-192.png", "image/png"]],
  ["/assets/termboard-512.png", ["assets/termboard-512.png", "image/png"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function googleOauthConfig() {
  return {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    redirectUri: process.env.GOOGLE_REDIRECT_URI || GOOGLE_REDIRECT_DEFAULT
  };
}

function googleOauthConfigured() {
  const { clientId, clientSecret } = googleOauthConfig();
  return Boolean(clientId && clientSecret && getTokenEncryptionKey());
}

function getTokenEncryptionKey() {
  const value = process.env.APP_ENCRYPTION_KEY || "";
  return /^[a-f0-9]{64}$/i.test(value) ? Buffer.from(value, "hex") : null;
}

function tokenCookie(value, maxAge = 2_592_000) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${AUTH_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function requestCookie(request, name) {
  const prefix = `${name}=`;
  const entry = String(request.headers.cookie || "").split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return entry?.slice(prefix.length) || null;
}

function authTokenHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

function currentUser(request) {
  const token = requestCookie(request, AUTH_COOKIE);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = authTokenHash(token);
  const row = database.prepare(`
    SELECT users.id, users.email, users.stripe_customer_id, users.stripe_subscription_id,
      users.stripe_subscription_status, auth_sessions.expires_at
    FROM auth_sessions JOIN users ON users.id = auth_sessions.user_id
    WHERE auth_sessions.token_hash = ?
  `).get(hash);
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(hash);
    return null;
  }
  return {
    id: row.id,
    email: row.email,
    tokenHash: hash,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    stripeSubscriptionStatus: row.stripe_subscription_status
  };
}

function userHasPremium(user) {
  return user?.stripeSubscriptionStatus === "active" || user?.stripeSubscriptionStatus === "trialing";
}

function requirePremiumUser(request, feature) {
  const user = currentUser(request);
  if (!user) throw new HttpError(401, `Sign in to use ${feature}.`);
  if (!userHasPremium(user)) throw new HttpError(403, `${feature} is included with Premium. Upgrade your plan to use it.`);
  return user;
}

function consumePremiumAiCredit(userId) {
  const monthKey = new Date().toISOString().slice(0, 7);
  const row = database.prepare("SELECT usage_count FROM premium_ai_usage WHERE user_id = ? AND month_key = ?").get(userId, monthKey);
  const used = Number(row?.usage_count || 0);
  if (used >= PREMIUM_AI_MONTHLY_LIMIT) return false;
  if (row) {
    database.prepare("UPDATE premium_ai_usage SET usage_count = usage_count + 1 WHERE user_id = ? AND month_key = ? AND usage_count < ?")
      .run(userId, monthKey, PREMIUM_AI_MONTHLY_LIMIT);
  } else {
    database.prepare("INSERT INTO premium_ai_usage (user_id, month_key, usage_count) VALUES (?, ?, 1)").run(userId, monthKey);
  }
  return true;
}

function restorePremiumAiCredit(userId) {
  const monthKey = new Date().toISOString().slice(0, 7);
  database.prepare("UPDATE premium_ai_usage SET usage_count = usage_count - 1 WHERE user_id = ? AND month_key = ? AND usage_count > 0")
    .run(userId, monthKey);
  database.prepare("DELETE FROM premium_ai_usage WHERE user_id = ? AND month_key = ? AND usage_count = 0")
    .run(userId, monthKey);
}

function createAuthSession(userId, response) {
  const token = randomBytes(32).toString("hex");
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
  database.prepare("INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(authTokenHash(token), userId, expiresAt, new Date().toISOString());
  response.setHeader("Set-Cookie", tokenCookie(token));
}

function requestIp(request) {
  return request.socket.remoteAddress || "unknown";
}

function enforceAuthRateLimit(request) {
  const now = Date.now();
  const key = requestIp(request);
  const item = authAttempts.get(key) || { startedAt: now, count: 0 };
  if (now - item.startedAt > 15 * 60 * 1000) {
    item.startedAt = now;
    item.count = 0;
  }
  item.count += 1;
  authAttempts.set(key, item);
  if (item.count > 30) throw new HttpError(429, "Too many sign-in attempts. Wait 15 minutes and try again.");
}

function createEmailActionToken(userId, purpose) {
  database.prepare("DELETE FROM auth_email_tokens WHERE user_id = ? AND purpose = ?").run(userId, purpose);
  const token = randomBytes(32).toString("hex");
  const lifetime = purpose === "verify" ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  database.prepare("INSERT INTO auth_email_tokens (token_hash, user_id, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(authTokenHash(token), userId, purpose, Date.now() + lifetime, new Date().toISOString());
  return token;
}

function resolveEmailActionToken(tokenValue, purpose) {
  const token = String(tokenValue || "");
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = authTokenHash(token);
  const row = database.prepare("SELECT user_id, expires_at FROM auth_email_tokens WHERE token_hash = ? AND purpose = ?").get(hash, purpose);
  database.prepare("DELETE FROM auth_email_tokens WHERE token_hash = ?").run(hash);
  return row && row.expires_at > Date.now() ? row.user_id : null;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>\"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[character]);
}

function emailActionUrl(request, action, token) {
  let base = process.env.APP_BASE_URL;
  if (!base) {
    if (process.env.NODE_ENV === "production") throw new HttpError(503, "Account email links are not configured yet.");
    const protocol = request.socket.encrypted ? "https" : "http";
    base = `${protocol}://${request.headers.host || `127.0.0.1:${PORT}`}`;
  }
  let origin;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "https:" && process.env.NODE_ENV === "production") throw new Error("HTTPS required");
    origin = parsed.origin;
  } catch {
    throw new HttpError(503, "Set APP_BASE_URL to the public HTTPS site URL.");
  }
  const link = new URL("/", origin);
  link.searchParams.set(action, token);
  return link.href;
}

function requireProductionEmailConfig() {
  if (process.env.NODE_ENV !== "production") return;
  let secureBaseUrl = false;
  try {
    secureBaseUrl = new URL(process.env.APP_BASE_URL || "").protocol === "https:";
  } catch {
    secureBaseUrl = false;
  }
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || !secureBaseUrl) {
    throw new HttpError(503, "Email is not set up yet. Try again after the site email settings are configured.");
  }
}

function requireAccountAuthEnabled() {
  if (process.env.TERMBOARD_DEMO_MODE === "true") {
    throw new HttpError(503, "Accounts are turned off on this free preview. Your planner stays saved in this browser.");
  }
  requireProductionEmailConfig();
}

async function deliverAuthEmail(request, { to, subject, heading, message, link, button }) {
  const apiKey = process.env.RESEND_API_KEY || "";
  const from = process.env.EMAIL_FROM || "";
  const text = `${heading}\n\n${message}\n\n${button}: ${link}\n\nIf you did not request this, you can ignore this email.`;
  const html = `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#302f43;max-width:560px;margin:auto"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(message)}</p><p><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 18px;background:#7165dc;color:#fff;text-decoration:none;border-radius:7px">${escapeHtml(button)}</a></p><p>If you did not request this, you can ignore this email.</p></div>`;
  if (!apiKey || !from) {
    if (process.env.NODE_ENV === "production") throw new HttpError(503, "Account email is not configured yet.");
    console.info(`[Termboard email preview] ${to} | ${subject} | ${link}`);
    return;
  }
  const result = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text, html }),
    signal: AbortSignal.timeout(15_000)
  });
  if (!result.ok) {
    console.error(`Resend email API returned HTTP ${result.status}.`);
    throw new HttpError(503, "Could not send the account email. Please try again shortly.");
  }
}

async function sendVerificationEmail(request, user) {
  const token = createEmailActionToken(user.id, "verify");
  const link = emailActionUrl(request, "verify", token);
  await deliverAuthEmail(request, {
    to: user.email,
    subject: "Verify your Termboard email",
    heading: "Verify your email",
    message: "Confirm your email address to finish creating your Termboard account.",
    link,
    button: "Verify email"
  });
}

async function sendPasswordResetEmail(request, user) {
  const token = createEmailActionToken(user.id, "reset");
  const link = emailActionUrl(request, "reset", token);
  await deliverAuthEmail(request, {
    to: user.email,
    subject: "Reset your Termboard password",
    heading: "Reset your password",
    message: "Use this link within one hour to choose a new Termboard password.",
    link,
    button: "Reset password"
  });
}

async function sendAuthEmailWithoutEnumeration(sendEmail) {
  try {
    await sendEmail();
  } catch (error) {
    console.error(`Account email delivery failed: ${String(error.message || error).slice(0, 240)}`);
  }
}

function encryptTokens(tokens) {
  const key = getTokenEncryptionKey();
  if (!key) throw new HttpError(503, "Set a 64-character APP_ENCRYPTION_KEY in .env to store Google tokens securely.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(tokens), "utf8"), cipher.final()]);
  return [iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

function decryptTokens(encoded) {
  const key = getTokenEncryptionKey();
  if (!key) throw new HttpError(503, "APP_ENCRYPTION_KEY is missing. Set the original key to read Google tokens.");
  const [ivText, tagText, cipherText] = String(encoded).split(".");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(cipherText, "base64url")), decipher.final()]).toString("utf8");
    return JSON.parse(decrypted);
  } catch {
    throw new HttpError(500, "Google credentials could not be decrypted. Check that APP_ENCRYPTION_KEY has not changed.");
  }
}

function loadGoogleTokens(userId) {
  const row = database.prepare("SELECT encrypted_tokens FROM google_credentials WHERE user_id = ?").get(userId);
  return row ? decryptTokens(row.encrypted_tokens) : null;
}

function storeGoogleTokens(userId, tokens) {
  const encrypted = encryptTokens(tokens);
  database.prepare(`
    INSERT INTO google_credentials (user_id, encrypted_tokens, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET encrypted_tokens = excluded.encrypted_tokens, updated_at = excluded.updated_at
  `).run(userId, encrypted, new Date().toISOString());
}

function removeGoogleTokens(userId) {
  database.prepare("DELETE FROM google_credentials WHERE user_id = ?").run(userId);
}

database.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(Date.now());
database.prepare("DELETE FROM auth_email_tokens WHERE expires_at <= ?").run(Date.now());

function googleApiErrorMessage(payload, status) {
  return payload?.error?.message || `Google Calendar returned HTTP ${status}.`;
}

async function googleAccessToken(userId, tokens) {
  if (!tokens) throw new HttpError(401, "Connect Google Calendar before syncing a deadline.");
  if (tokens.accessToken && tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
  if (!tokens.refreshToken) {
    removeGoogleTokens(userId);
    throw new HttpError(401, "Google Calendar authorization expired. Connect it again to continue.");
  }
  const { clientId, clientSecret } = googleOauthConfig();
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(25_000),
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: tokens.refreshToken,
      grant_type: "refresh_token"
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    removeGoogleTokens(userId);
    throw new HttpError(401, "Could not refresh Google Calendar access. Connect it again to continue.");
  }
  tokens.accessToken = payload.access_token;
  tokens.expiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
  storeGoogleTokens(userId, tokens);
  return tokens.accessToken;
}

async function googleCalendarRequest(userId, tokens, path, method = "GET", body = undefined, allowNotFound = false) {
  const token = await googleAccessToken(userId, tokens);
  const response = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    method,
    signal: AbortSignal.timeout(25_000),
    headers: {
      "Authorization": `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (allowNotFound && response.status === 404) return null;
  const payload = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) {
    const status = response.status === 401 ? 401 : response.status === 409 ? 409 : 502;
    throw new HttpError(status, googleApiErrorMessage(payload, response.status));
  }
  return payload;
}

async function readJsonBody(request, maxBytes = 32_000) {
  const buffer = await readRequestBody(request, maxBytes);
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must contain valid JSON.");
  }
}

function validDeadlineFromRequest(value) {
  const deadline = value?.deadline;
  if (!deadline || typeof deadline !== "object") throw new HttpError(400, "A deadline is required.");
  const id = String(deadline.id || "");
  const title = String(deadline.title || "").trim();
  const type = String(deadline.type || "");
  const dateText = String(deadline.date || "");
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id)) throw new HttpError(400, "Deadline ID is invalid.");
  if (!title || title.length > 160) throw new HttpError(400, "Deadline title must be between 1 and 160 characters.");
  if (!["exam", "assignment", "reading"].includes(type)) throw new HttpError(400, "Deadline type is invalid.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText) || !validIsoDate(...dateText.split("-").map(Number))) {
    throw new HttpError(400, "Deadline date must be a valid calendar date.");
  }
  const eventId = String(deadline.googleEventId || "");
  const eventKey = String(deadline.googleEventKey || "");
  if (!/^[0-9a-v]{5,1024}$/.test(eventId) || !/^[a-f0-9]{64}$/.test(eventKey)) {
    throw new HttpError(400, "Calendar link is missing. Save the deadline and try again.");
  }
  return {
    id,
    title,
    type,
    date: dateText,
    source: String(deadline.source || "").trim().slice(0, 1000),
    course: String(deadline.course || "PSYC 210 · Intro to Cognitive Science").trim().slice(0, 160),
    courseCode: String(deadline.courseCode || "PSYC 210").trim().slice(0, 40),
    googleEventId: eventId,
    googleEventKey: eventKey
  };
}

function nextIsoDate(dateText) {
  const [year, month, day] = dateText.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
}

function googleEventBody(deadline) {
  const description = [
    "Added by Termboard",
    `Course: ${deadline.course}`,
    `Type: ${deadline.type}`,
    deadline.source ? `Syllabus source: ${deadline.source}` : ""
  ].filter(Boolean).join("\n");
  return {
    id: deadline.googleEventId,
    summary: `${deadline.courseCode} · ${deadline.title}`,
    description,
    start: { date: deadline.date },
    end: { date: nextIsoDate(deadline.date) },
    extendedProperties: {
      private: {
        termboard: "1",
        termboardDeadline: deadline.id,
        termboardKey: deadline.googleEventKey
      }
    }
  };
}

function verifyManagedEvent(event, deadlineId, eventKey) {
  const properties = event?.extendedProperties?.private || {};
  return properties.termboard === "1" && properties.termboardDeadline === deadlineId && properties.termboardKey === eventKey;
}

function googleEventPatch(existing, next) {
  return {
    summary: next.summary,
    description: next.description,
    start: next.start,
    end: next.end,
    extendedProperties: {
      ...existing.extendedProperties,
      private: {
        ...(existing.extendedProperties?.private || {}),
        ...next.extendedProperties.private
      }
    }
  };
}

async function createOrUpdateGoogleEvent(userId, tokens, deadline) {
  const eventPath = `/calendars/primary/events/${deadline.googleEventId}`;
  const eventBody = googleEventBody(deadline);
  const existing = await googleCalendarRequest(userId, tokens, eventPath, "GET", undefined, true);
  if (existing) {
    if (!verifyManagedEvent(existing, deadline.id, deadline.googleEventKey)) throw new HttpError(409, "This event ID belongs to a different calendar item.");
    await googleCalendarRequest(userId, tokens, `${eventPath}?sendUpdates=none`, "PATCH", googleEventPatch(existing, eventBody));
    return { googleEventId: deadline.googleEventId, action: "updated" };
  }
  try {
    await googleCalendarRequest(userId, tokens, "/calendars/primary/events", "POST", eventBody);
    return { googleEventId: deadline.googleEventId, action: "created" };
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    const racedEvent = await googleCalendarRequest(userId, tokens, eventPath, "GET", undefined, true);
    if (!verifyManagedEvent(racedEvent, deadline.id, deadline.googleEventKey)) throw error;
    await googleCalendarRequest(userId, tokens, `${eventPath}?sendUpdates=none`, "PATCH", googleEventPatch(racedEvent, eventBody));
    return { googleEventId: deadline.googleEventId, action: "updated" };
  }
}

async function readRequestBody(request, maxBytes, tooLargeMessage = "Request body is larger than the allowed limit.") {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBytes) throw new HttpError(413, tooLargeMessage);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function cleanPageText(items) {
  return items.map((item) => {
    const text = typeof item.str === "string" ? item.str : "";
    return `${text}${item.hasEOL ? "\n" : " "}`;
  }).join("")
    .replace(/[\t ]+\n/g, "\n")
    .replace(/\n[\t ]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[\t ]{2,}/g, " ")
    .trim();
}

async function extractPdfPages(buffer) {
  const loadingTask = getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0
  });
  try {
    const pdf = await loadingTask.promise;
    if (pdf.numPages > MAX_PAGES) {
      throw new HttpError(413, `This first version supports up to ${MAX_PAGES} pages per PDF.`);
    }

    const pages = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = cleanPageText(content.items);
      pages.push({ page: pageNumber, text, ocr: false });
    }
    const ocrResult = await ocrScannedPages(pdf, pages);
    const characterCount = pages.reduce((sum, page) => sum + page.text.length, 0);
    if (characterCount > MAX_TEXT_CHARS) {
      throw new HttpError(413, "This PDF contains more text than the first version can process. Try a shorter syllabus.");
    }
    return { pages, ocrPages: ocrResult.pages, ocrWarning: ocrResult.warning };
  } finally {
    await loadingTask.destroy();
  }
}

async function ocrScannedPages(pdf, pages) {
  const targets = pages.filter((page) => page.text.trim().length < 40);
  if (!targets.length) return { pages: 0, warning: null };
  const selected = targets.slice(0, MAX_OCR_PAGES);
  let worker;
  let recognized = 0;
  let warning = targets.length > MAX_OCR_PAGES
    ? `OCR processed ${MAX_OCR_PAGES} of ${targets.length} image-only pages. Split the PDF to scan the remaining pages.`
    : null;
  try {
    mkdirSync(OCR_CACHE_DIR, { recursive: true });
    worker = await createWorker("eng", undefined, { cachePath: OCR_CACHE_DIR });
    for (const target of selected) {
      const page = await pdf.getPage(target.page);
      const viewport = page.getViewport({ scale: 1.65 });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const canvasContext = canvas.getContext("2d");
      const canvasFactory = {
        create(width, height) {
          const created = createCanvas(width, height);
          return { canvas: created, context: created.getContext("2d") };
        },
        reset(canvasAndContext, width, height) {
          canvasAndContext.canvas.width = width;
          canvasAndContext.canvas.height = height;
        },
        destroy(canvasAndContext) {
          canvasAndContext.canvas.width = 0;
          canvasAndContext.canvas.height = 0;
          canvasAndContext.canvas = null;
          canvasAndContext.context = null;
        }
      };
      await page.render({ canvasContext, canvasFactory, viewport }).promise;
      const image = canvas.toBuffer("image/png");
      const result = await worker.recognize(image);
      const text = String(result.data.text || "").trim();
      if (text.length >= 8) {
        target.text = text;
        target.ocr = true;
        recognized += 1;
      }
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
    }
  } catch (error) {
    warning = `OCR could not finish: ${error.message}`;
  } finally {
    if (worker) await worker.terminate();
  }
  return { pages: recognized, warning };
}

const deadlinePattern = /\b(due|deadline|submit|submission|exam|midterm|final|quiz|reading|read|homework|assignment|paper|project|problem set|presentation|worksheet|chapter)\b|\blab\s+(?:report|assignment|practical|project)\b/i;
const datePattern = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember|t)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|\b\d{1,2}[/.\-]\d{1,2}(?:[/.\-]\d{2,4})?\b|\bweek\s+\d+\b/i;
const monthNames = new Map([
  ["jan", 1], ["january", 1], ["feb", 2], ["february", 2], ["mar", 3], ["march", 3],
  ["apr", 4], ["april", 4], ["may", 5], ["jun", 6], ["june", 6], ["jul", 7], ["july", 7],
  ["aug", 8], ["august", 8], ["sep", 9], ["sept", 9], ["september", 9], ["oct", 10],
  ["october", 10], ["nov", 11], ["november", 11], ["dec", 12], ["december", 12]
]);

function dateWithinTerm(dateText, context) {
  if (!context.startDate || !context.endDate) return true;
  return dateText >= context.startDate && dateText <= context.endDate;
}

function resolveMonthDay(month, day, explicitYear, context) {
  const baseYear = explicitYear || context.year;
  if (!baseYear) return null;
  const years = explicitYear ? [explicitYear] : [baseYear, baseYear + 1];
  const candidates = years.map((year) => validIsoDate(year, month, day)).filter(Boolean);
  if (context.startDate && context.endDate) return candidates.find((date) => date >= context.startDate && date <= context.endDate) || null;
  if (context.startDate && candidates.length > 1) return candidates.find((date) => date >= context.startDate) || candidates[0];
  if (context.startDate && month < Number(context.startDate.slice(5, 7)) && Number(context.startDate.slice(5, 7)) >= 8) return candidates.at(-1) || null;
  return candidates[0] || null;
}

function explicitDateIn(text, context = {}) {
  const iso = text.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) return validIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const numeric = text.match(/\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})\b/);
  if (numeric) {
    let year = Number(numeric[3]);
    if (year < 100) year += 2000;
    return validIsoDate(year, Number(numeric[1]), Number(numeric[2]));
  }
  const numericWithoutYear = text.match(/\b(\d{1,2})[/.\-](\d{1,2})\b/);
  if (numericWithoutYear && context.year) return resolveMonthDay(Number(numericWithoutYear[1]), Number(numericWithoutYear[2]), null, context);

  const named = text.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b/i)
    || text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s+(20\d{2}))?\b/i);
  if (!named) return null;
  const monthText = named[1].toLowerCase();
  const dayText = named[2];
  const yearText = named[3];
  const reversed = /^\d/.test(monthText);
  const month = monthNames.get((reversed ? dayText : monthText).toLowerCase().replace(/\.$/, ""));
  const day = Number(reversed ? monthText : dayText);
  const year = yearText ? Number(yearText) : null;
  return resolveMonthDay(month, day, year, context);
}

const weekdays = new Map([["monday", 0], ["tuesday", 1], ["wednesday", 2], ["thursday", 3], ["friday", 4], ["saturday", 5], ["sunday", 6]]);

function resolveDatePhrase(text, context = {}) {
  const explicit = explicitDateIn(text, context);
  if (explicit) return dateWithinTerm(explicit, context) ? explicit : null;
  if (!context.startDate) return null;
  const weekdayPattern = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
  const beforeWeekday = text.match(new RegExp(`\\bweek\\s+(\\d+)\\b[\\s\\S]{0,120}?\\bbefore\\s+(${weekdayPattern})\\b`, "i"));
  if (beforeWeekday) {
    const weekNumber = Number(beforeWeekday[1]);
    if (weekNumber < 1 || weekNumber > 60) return null;
    const meetingDay = weekdays.get(beforeWeekday[2].toLowerCase());
    const readingDate = new Date(`${context.startDate}T12:00:00Z`);
    const startWeekday = (readingDate.getUTCDay() + 6) % 7;
    const meetingOffset = (meetingDay - startWeekday + 7) % 7;
    readingDate.setUTCDate(readingDate.getUTCDate() + (weekNumber - 1) * 7 + meetingOffset - 1);
    const resolvedReadingDate = readingDate.toISOString().slice(0, 10);
    return dateWithinTerm(resolvedReadingDate, context) ? resolvedReadingDate : null;
  }
  const weekFirst = text.match(new RegExp(`\\bweek\\s+(\\d+)\\s*(?:(?:of|in|,|[-:])\\s*)?(${weekdayPattern})?\\b`, "i"));
  const dayFirst = text.match(new RegExp(`\\b(${weekdayPattern})\\s+(?:of|in)?\\s*week\\s+(\\d+)\\b`, "i"));
  const weekTrailingDay = text.match(new RegExp(`\\bweek\\s+(\\d+)\\s+(${weekdayPattern})\\b`, "i"));
  const week = weekFirst ? Number(weekFirst[1]) : dayFirst ? Number(dayFirst[2]) : weekTrailingDay ? Number(weekTrailingDay[1]) : null;
  const dayName = weekFirst?.[2] || dayFirst?.[1] || weekTrailingDay?.[2];
  if (!week || week < 1 || week > 60 || !dayName) return null;
  const start = new Date(`${context.startDate}T12:00:00Z`);
  if (!Number.isFinite(start.getTime())) return null;
  const startWeekday = (start.getUTCDay() + 6) % 7;
  const weekdayOffset = (weekdays.get(dayName.toLowerCase()) - startWeekday + 7) % 7;
  start.setUTCDate(start.getUTCDate() + (week - 1) * 7 + weekdayOffset);
  const resolved = start.toISOString().slice(0, 10);
  return dateWithinTerm(resolved, context) ? resolved : null;
}

function validIsoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function candidateType(text) {
  if (/\b(exam|midterm|final|quiz|test)\b/i.test(text)) return "exam";
  if (/\b(read|reading|chapter)\b/i.test(text)) return "reading";
  return "assignment";
}

function heuristicCandidates(pages, termContext = {}) {
  const candidates = [];
  const seen = new Set();
  for (const page of pages) {
    const snippets = page.text.split(/\n+|(?<=[.;])\s+(?=[A-Z0-9])/).map((part) => part.trim()).filter(Boolean);
    for (const snippet of snippets) {
      if (!deadlinePattern.test(snippet) || !datePattern.test(snippet)) continue;
      const excerpt = snippet.replace(/\s+/g, " ").slice(0, 360);
      const key = `${page.page}:${excerpt.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const dateMatch = snippet.match(datePattern);
      let title = dateMatch ? snippet.slice(0, dateMatch.index).replace(/[\s:–—-]+$/, "") : snippet;
      if (!title || title.length < 4) title = snippet;
      title = title.replace(/^(?:\d+[.)]\s*)/, "").trim().slice(0, 105);
      candidates.push({
        id: `p${page.page}-${candidates.length + 1}`,
        title,
        type: candidateType(snippet),
        date: resolveDatePhrase(snippet, termContext),
        rawDate: dateMatch?.[0] || "",
        sourcePage: page.page,
        sourceExcerpt: excerpt
      });
      if (candidates.length >= 60) return candidates;
    }
  }
  return candidates;
}

const extractionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    deadlines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          type: { type: "string", enum: ["exam", "assignment", "reading"] },
          date: { type: ["string", "null"] },
          raw_date: { type: "string" },
          source_page: { type: "integer" },
          source_excerpt: { type: "string" }
        },
        required: ["title", "type", "date", "raw_date", "source_page", "source_excerpt"]
      }
    }
  },
  required: ["deadlines"]
};

function normalizedText(text) {
  return String(text || "").normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
}

function validateModelCandidates(rawCandidates, pages, termContext = {}) {
  const pageMap = new Map(pages.map((page) => [page.page, page.text]));
  const results = [];
  for (const [index, item] of rawCandidates.entries()) {
    const sourcePage = Number(item.source_page);
    const pageText = pageMap.get(sourcePage);
    if (!pageText || !item.title || !item.source_excerpt) continue;
    if (!normalizedText(pageText).includes(normalizedText(item.source_excerpt))) continue;
    const dateSource = String(item.raw_date || item.source_excerpt || "");
    const resolvedDate = resolveDatePhrase(dateSource, termContext);
    const date = resolvedDate || (typeof item.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date)
      && dateSource.includes(item.date) ? validIsoDate(...item.date.split("-").map(Number)) : null);
    results.push({
      id: `p${sourcePage}-ai-${index + 1}`,
      title: String(item.title).trim().slice(0, 105),
      type: ["exam", "assignment", "reading"].includes(item.type) ? item.type : "assignment",
      date,
      rawDate: String(item.raw_date || "").slice(0, 80),
      sourcePage,
      sourceExcerpt: String(item.source_excerpt).replace(/\s+/g, " ").trim().slice(0, 360)
    });
  }
  return results;
}

function responseText(response) {
  const output = response.output || [];
  for (const item of output) {
    for (const content of item.content || []) {
      if (content.type === "output_text" && content.text) return content.text;
    }
  }
  throw new Error("The extraction model returned no structured text.");
}

async function extractWithModel(pages, termContext = {}) {
  const apiKey = process.env.OPENAI_API_KEY;
  const model = process.env.OPENAI_MODEL;
  if (!apiKey || !model) return null;
  const inputText = JSON.stringify({
    term_context: {
      year: termContext.year || null,
      week_1_start_date: termContext.startDate || null,
      term_end_date: termContext.endDate || null,
      week_definition: "Week 1 begins on week_1_start_date and each week is a seven-day period."
    },
    pages: pages.map((page) => ({ page: page.page, text: page.text }))
  });
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({
      model,
      input: [
        { role: "system", content: [{ type: "input_text", text: "Extract syllabus deadlines only. Return exams, quizzes, assignments, and reading deadlines. Resolve month/day dates using the provided course year only when the date falls in the stated term. Resolve Week N weekday phrases only when week_1_start_date is provided, using the supplied seven-day week definition. Keep date null whenever course context is insufficient or conflicts with the term range. Preserve the original wording in raw_date. source_page is the 1-based page number. source_excerpt must be a verbatim, contiguous excerpt from that page, including the relevant deadline. Never invent a deadline or source quote." }] },
        { role: "user", content: [{ type: "input_text", text: inputText }] }
      ],
      text: { format: { type: "json_schema", name: "syllabus_deadlines", strict: true, schema: extractionSchema } }
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload.error?.message || `OpenAI API returned HTTP ${response.status}.`;
    throw new Error(message);
  }
  const parsed = JSON.parse(responseText(payload));
  return validateModelCandidates(parsed.deadlines || [], pages, termContext);
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(value));
}

function termContextFromRequest(request) {
  const yearValue = Number(request.headers["x-term-year"] || 0);
  const year = Number.isInteger(yearValue) && yearValue >= 2000 && yearValue <= 2100 ? yearValue : null;
  const startText = String(request.headers["x-term-start-date"] || "");
  const endText = String(request.headers["x-term-end-date"] || "");
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(startText) && validIsoDate(...startText.split("-").map(Number)) ? startText : "";
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(endText) && validIsoDate(...endText.split("-").map(Number)) ? endText : "";
  return { year, startDate, endDate: endDate >= startDate ? endDate : "" };
}

function requireJson(request) {
  if (!String(request.headers["content-type"] || "").toLowerCase().includes("application/json")) {
    throw new HttpError(415, "Request body must be JSON.");
  }
}

function emailFromInput(value) {
  const email = String(value || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address.");
  return email;
}

function passwordFromInput(value) {
  const password = String(value || "");
  if (password.length < 10 || password.length > 200) throw new HttpError(400, "Password must be 10–200 characters.");
  return password;
}

async function handleAuthRegister(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to create an account." }, { Allow: "POST" });
  requireAccountAuthEnabled();
  enforceAuthRateLimit(request);
  requireJson(request);
  const input = await readJsonBody(request, 16_000);
  const email = emailFromInput(input.email);
  const password = passwordFromInput(input.password);
  const existing = database.prepare("SELECT id, email, email_verified_at FROM users WHERE email = ?").get(email);
  if (existing) {
    if (!existing.email_verified_at) await sendAuthEmailWithoutEnumeration(() => sendVerificationEmail(request, existing));
    return json(response, 202, { requiresVerification: true, message: "If this address can be registered, a verification email has been sent." });
  }
  const salt = randomBytes(16);
  const passwordHash = scryptSync(password, salt, 64).toString("hex");
  let userId;
  try {
    userId = database.prepare("INSERT INTO users (email, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?)")
      .run(email, salt.toString("hex"), passwordHash, new Date().toISOString()).lastInsertRowid;
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) return json(response, 202, { requiresVerification: true, message: "If this address can be registered, a verification email has been sent." });
    throw error;
  }
  const user = { id: userId, email };
  await sendAuthEmailWithoutEnumeration(() => sendVerificationEmail(request, user));
  return json(response, 202, { requiresVerification: true, message: "Check your email for a verification link. It expires in 24 hours." });
}

async function handleAuthLogin(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to sign in." }, { Allow: "POST" });
  requireAccountAuthEnabled();
  enforceAuthRateLimit(request);
  requireJson(request);
  const input = await readJsonBody(request, 16_000);
  const email = emailFromInput(input.email);
  const password = String(input.password || "");
  const user = database.prepare("SELECT id, email, password_salt, password_hash, email_verified_at FROM users WHERE email = ?").get(email);
  const salt = user ? Buffer.from(user.password_salt, "hex") : Buffer.alloc(16);
  const expected = user ? Buffer.from(user.password_hash, "hex") : Buffer.alloc(64);
  const actual = scryptSync(password.slice(0, 200), salt, 64);
  if (!user || !timingSafeEqual(actual, expected)) throw new HttpError(401, "Email or password is incorrect.");
  if (!user.email_verified_at) throw new HttpError(403, "Verify your email before signing in.");
  createAuthSession(user.id, response);
  return json(response, 200, { authenticated: true, isNew: false, user: { id: user.id, email: user.email } });
}

async function handleAuthVerify(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to verify an email." }, { Allow: "POST" });
  requireAccountAuthEnabled();
  enforceAuthRateLimit(request);
  requireJson(request);
  const input = await readJsonBody(request, 4_000);
  const userId = resolveEmailActionToken(input.token, "verify");
  if (!userId) throw new HttpError(400, "This verification link is invalid or expired. Request a new one.");
  database.prepare("UPDATE users SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL").run(new Date().toISOString(), userId);
  database.prepare("DELETE FROM auth_email_tokens WHERE user_id = ? AND purpose = 'verify'").run(userId);
  return json(response, 200, { verified: true });
}

async function handleAuthVerificationRequest(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to request verification." }, { Allow: "POST" });
  requireAccountAuthEnabled();
  enforceAuthRateLimit(request);
  requireJson(request);
  const input = await readJsonBody(request, 4_000);
  const email = emailFromInput(input.email);
  const user = database.prepare("SELECT id, email, email_verified_at FROM users WHERE email = ?").get(email);
  if (user && !user.email_verified_at) await sendAuthEmailWithoutEnumeration(() => sendVerificationEmail(request, user));
  return json(response, 200, { message: "If the address has an unverified account, a new verification email has been sent." });
}

async function handleAuthPasswordForgot(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to request a password reset." }, { Allow: "POST" });
  requireAccountAuthEnabled();
  enforceAuthRateLimit(request);
  requireJson(request);
  const input = await readJsonBody(request, 4_000);
  const email = emailFromInput(input.email);
  const user = database.prepare("SELECT id, email FROM users WHERE email = ? AND email_verified_at IS NOT NULL").get(email);
  if (user) await sendAuthEmailWithoutEnumeration(() => sendPasswordResetEmail(request, user));
  return json(response, 200, { message: "If an account exists for that address, a password reset email has been sent." });
}

async function handleAuthPasswordReset(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to reset a password." }, { Allow: "POST" });
  requireAccountAuthEnabled();
  enforceAuthRateLimit(request);
  requireJson(request);
  const input = await readJsonBody(request, 8_000);
  const password = passwordFromInput(input.password);
  const userId = resolveEmailActionToken(input.token, "reset");
  if (!userId) throw new HttpError(400, "This reset link is invalid or expired. Request a new one.");
  const salt = randomBytes(16);
  const passwordHash = scryptSync(password, salt, 64).toString("hex");
  database.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?").run(salt.toString("hex"), passwordHash, userId);
  database.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(userId);
  database.prepare("DELETE FROM auth_email_tokens WHERE user_id = ?").run(userId);
  return json(response, 200, { reset: true });
}

function handleAuthMe(request, response) {
  const user = currentUser(request);
  return json(response, 200, user ? {
    authenticated: true,
    user: { id: user.id, email: user.email, plan: userHasPremium(user) ? "premium" : "free" }
  } : { authenticated: false, user: null });
}

function handleAuthLogout(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to sign out." }, { Allow: "POST" });
  const user = currentUser(request);
  if (user) database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(user.tokenHash);
  return json(response, 200, { authenticated: false }, { "Set-Cookie": tokenCookie("", 0) });
}

function stripeWebhookSecretConfigured() {
  const secret = process.env.STRIPE_WEBHOOK_SECRET || "";
  return secret.startsWith("whsec_") && secret.length > 12;
}

function stripeConfigurationError() {
  if (process.env.TERMBOARD_DEMO_MODE === "true") return "Checkout is disabled on this free preview. Enable durable account storage before taking payments.";
  if (process.env.TERMBOARD_BILLING_ENABLED !== "true") return "Billing is switched off. Enable it only after durable storage, account email, and Stripe webhooks are ready.";
  if (!/^sk_(?:test|live)_[A-Za-z0-9]+$/.test(process.env.STRIPE_SECRET_KEY || "") || !/^price_[A-Za-z0-9]+$/.test(process.env.STRIPE_PREMIUM_PRICE_ID || "")) {
    return "Stripe is not configured yet. Add a Stripe secret key and recurring Premium price ID.";
  }
  if (!stripeWebhookSecretConfigured()) return "Add the Stripe webhook signing secret so paid subscriptions can be verified.";
  if (process.env.NODE_ENV === "production") {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
      return "Configure production account email before enabling subscriptions.";
    }
    try {
      if (new URL(process.env.APP_BASE_URL || "").protocol !== "https:") throw new Error("HTTPS required");
    } catch {
      return "Set APP_BASE_URL to the public HTTPS site URL before enabling checkout.";
    }
  }
  return "";
}

function publicAppOrigin(request) {
  const configured = process.env.APP_BASE_URL;
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol !== "https:" && process.env.NODE_ENV === "production") throw new Error("HTTPS required");
      return parsed.origin;
    } catch {
      throw new HttpError(503, "Set APP_BASE_URL to the public HTTPS site URL before enabling checkout.");
    }
  }
  if (process.env.NODE_ENV === "production") throw new HttpError(503, "Set APP_BASE_URL to the public HTTPS site URL before enabling checkout.");
  const protocol = request.socket.encrypted ? "https" : "http";
  return `${protocol}://${request.headers.host || `127.0.0.1:${PORT}`}`;
}

async function stripeApiRequest(path, { method = "POST", params = new URLSearchParams(), idempotencyKey = "" } = {}) {
  const headers = { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` };
  if (method !== "GET") headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  let response;
  try {
    response = await fetch(`https://api.stripe.com${path}`, {
      method,
      headers,
      ...(method === "GET" ? {} : { body: params.toString() }),
      signal: AbortSignal.timeout(15_000)
    });
  } catch {
    throw new HttpError(502, "Could not reach Stripe billing. Try again shortly.");
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = String(payload.error?.message || "").slice(0, 240);
    console.error(`Stripe API returned HTTP ${response.status} for ${path}.`);
    throw new HttpError(502, detail ? `Stripe could not complete this request: ${detail}` : "Stripe billing is temporarily unavailable. Try again shortly.");
  }
  return payload;
}

async function stripePremiumPriceLabel() {
  const secretKey = process.env.STRIPE_SECRET_KEY || "";
  const priceId = process.env.STRIPE_PREMIUM_PRICE_ID || "";
  if (!/^sk_(?:test|live)_[A-Za-z0-9]+$/.test(secretKey) || !/^price_[A-Za-z0-9]+$/.test(priceId)) return null;
  if (stripePriceCache.expiresAt > Date.now()) return stripePriceCache.label;
  try {
    const price = await stripeApiRequest(`/v1/prices/${encodeURIComponent(priceId)}`, { method: "GET" });
    const rawAmount = price.unit_amount ?? price.unit_amount_decimal;
    const amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount <= 0 || !price.currency || price.recurring?.interval !== "month" || Number(price.recurring?.interval_count || 1) !== 1) return null;
    const currency = String(price.currency).toUpperCase();
    const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
    const displayAmount = new Intl.NumberFormat("en", { style: "currency", currency }).format(amount / (10 ** digits));
    const intervalCount = Number(price.recurring.interval_count || 1);
    const interval = String(price.recurring.interval);
    const cadence = intervalCount === 1 ? interval : `${intervalCount} ${interval}${intervalCount === 1 ? "" : "s"}`;
    stripePriceCache = { expiresAt: Date.now() + 5 * 60 * 1000, label: `${displayAmount} / ${cadence}` };
    return stripePriceCache.label;
  } catch (error) {
    console.warn(`Could not retrieve the configured Stripe price: ${error.message}`);
    stripePriceCache = { expiresAt: Date.now() + 60_000, label: null };
    return null;
  }
}

async function handleBillingStatus(request, response) {
  if (request.method !== "GET") return json(response, 405, { error: "Use GET to check your plan." }, { Allow: "GET" });
  const user = currentUser(request);
  let configurationError = stripeConfigurationError();
  const priceLabel = await stripePremiumPriceLabel();
  if (!configurationError && !priceLabel) configurationError = "Confirm that your Stripe price ID points to a monthly recurring price.";
  const monthKey = new Date().toISOString().slice(0, 7);
  const aiUsed = user ? Number(database.prepare("SELECT usage_count FROM premium_ai_usage WHERE user_id = ? AND month_key = ?").get(user.id, monthKey)?.usage_count || 0) : 0;
  return json(response, 200, {
    ready: !configurationError,
    configured: /^sk_(?:test|live)_[A-Za-z0-9]+$/.test(process.env.STRIPE_SECRET_KEY || "") && /^price_[A-Za-z0-9]+$/.test(process.env.STRIPE_PREMIUM_PRICE_ID || "") && stripeWebhookSecretConfigured(),
    demoMode: process.env.TERMBOARD_DEMO_MODE === "true",
    reason: configurationError,
    priceLabel,
    premium: userHasPremium(user),
    subscriptionStatus: user?.stripeSubscriptionStatus || "inactive",
    aiExtractionsUsed: aiUsed,
    aiExtractionsLimit: PREMIUM_AI_MONTHLY_LIMIT,
    requiresLogin: !user,
    canManage: Boolean(user?.stripeCustomerId)
  });
}

async function handleBillingCheckout(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to start checkout." }, { Allow: "POST" });
  requireJson(request);
  await readJsonBody(request, 2_000);
  const configurationError = stripeConfigurationError();
  if (configurationError) throw new HttpError(503, configurationError);
  if (!await stripePremiumPriceLabel()) throw new HttpError(503, "Confirm that your Stripe price ID points to a monthly recurring price.");
  requireProductionEmailConfig();
  const user = currentUser(request);
  if (!user) throw new HttpError(401, "Create an account or sign in before upgrading.");
  if (userHasPremium(user)) throw new HttpError(409, "Your account already has Premium. Use Manage plan instead.");
  if (["incomplete", "past_due", "unpaid", "paused"].includes(user.stripeSubscriptionStatus)) {
    throw new HttpError(409, "Your Stripe subscription needs attention. Use Manage plan to update it.");
  }
  const origin = publicAppOrigin(request);
  const params = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": process.env.STRIPE_PREMIUM_PRICE_ID,
    "line_items[0][quantity]": "1",
    client_reference_id: String(user.id),
    "metadata[termboard_user_id]": String(user.id),
    "subscription_data[metadata][termboard_user_id]": String(user.id),
    success_url: `${origin}/?billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/?billing=cancelled`
  });
  if (user.stripeCustomerId) params.set("customer", user.stripeCustomerId);
  else params.set("customer_email", user.email);
  const checkout = await stripeApiRequest("/v1/checkout/sessions", {
    method: "POST",
    params,
    idempotencyKey: randomUUID()
  });
  if (!checkout.url || !String(checkout.url).startsWith("https://checkout.stripe.com/")) {
    throw new HttpError(502, "Stripe did not return a valid checkout page.");
  }
  return json(response, 200, { url: checkout.url });
}

async function handleBillingPortal(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST to manage your plan." }, { Allow: "POST" });
  requireJson(request);
  await readJsonBody(request, 2_000);
  const configurationError = stripeConfigurationError();
  if (configurationError) throw new HttpError(503, configurationError);
  const user = currentUser(request);
  if (!user) throw new HttpError(401, "Sign in to manage your Premium subscription.");
  if (!user.stripeCustomerId) throw new HttpError(404, "No billing profile is linked to this account yet.");
  const origin = publicAppOrigin(request);
  const portal = await stripeApiRequest("/v1/billing_portal/sessions", {
    method: "POST",
    params: new URLSearchParams({ customer: user.stripeCustomerId, return_url: `${origin}/` }),
    idempotencyKey: randomUUID()
  });
  if (!portal.url || !String(portal.url).startsWith("https://billing.stripe.com/")) {
    throw new HttpError(502, "Stripe did not return a valid billing page.");
  }
  return json(response, 200, { url: portal.url });
}

function verifyStripeSignature(rawBody, signatureHeader) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET || "";
  const parts = String(signatureHeader || "").split(",").map((part) => part.split("=", 2));
  const timestamp = Number(parts.find(([name]) => name === "t")?.[1]);
  const signatures = parts.filter(([name]) => name === "v1").map(([, value]) => value || "");
  if (!stripeWebhookSecretConfigured() || !Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300 || !signatures.length) return false;
  const expected = createHmac("sha256", secret).update(Buffer.from(`${timestamp}.`)).update(rawBody).digest();
  return signatures.some((signature) => {
    if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
    const actual = Buffer.from(signature, "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}

function stripeObjectId(value) {
  if (typeof value === "string") return value;
  return value && typeof value.id === "string" ? value.id : null;
}

function applyStripeBillingEvent(event) {
  const object = event.data?.object || {};
  const customerId = stripeObjectId(object.customer);
  if (event.type === "checkout.session.completed") {
    const userId = Number(object.client_reference_id || object.metadata?.termboard_user_id);
    if (Number.isSafeInteger(userId) && userId > 0) {
      const subscriptionId = stripeObjectId(object.subscription);
      database.prepare(`UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id),
        stripe_subscription_id = COALESCE(?, stripe_subscription_id) WHERE id = ?`)
        .run(customerId, subscriptionId, userId);
    }
    return;
  }
  if (!event.type.startsWith("customer.subscription.")) return;

  const metadataUserId = Number(object.metadata?.termboard_user_id || 0);
  let userId = Number.isSafeInteger(metadataUserId) && metadataUserId > 0
    ? metadataUserId
    : 0;
  if (userId && !database.prepare("SELECT id FROM users WHERE id = ?").get(userId)) userId = 0;
  if (!userId && customerId) {
    userId = Number(database.prepare("SELECT id FROM users WHERE stripe_customer_id = ?").get(customerId)?.id || 0);
  }
  if (!userId) return;

  const existing = database.prepare("SELECT stripe_event_created FROM users WHERE id = ?").get(userId);
  const eventCreated = Number(event.created || 0);
  if (eventCreated < Number(existing?.stripe_event_created || 0)) return;
  const status = event.type === "customer.subscription.deleted"
    ? "canceled"
    : event.type === "customer.subscription.paused"
      ? "paused"
      : event.type === "customer.subscription.resumed"
        ? "active"
        : String(object.status || "inactive").slice(0, 40);
  database.prepare(`UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id),
    stripe_subscription_id = ?, stripe_subscription_status = ?, stripe_event_created = ? WHERE id = ?`)
    .run(customerId, stripeObjectId(object), status, eventCreated, userId);
}

async function handleStripeWebhook(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST for Stripe webhooks." }, { Allow: "POST" });
  if (!stripeWebhookSecretConfigured()) throw new HttpError(503, "Stripe webhook signing is not configured.");
  const rawBody = await readRequestBody(request, 1_000_000, "Stripe webhook is too large.");
  if (!verifyStripeSignature(rawBody, request.headers["stripe-signature"])) throw new HttpError(400, "Stripe webhook signature is invalid.");
  let event;
  try { event = JSON.parse(rawBody.toString("utf8")); }
  catch { throw new HttpError(400, "Stripe webhook body is invalid JSON."); }
  if (!event.id || !event.type || !event.data?.object) throw new HttpError(400, "Stripe webhook event is incomplete.");

  database.exec("BEGIN IMMEDIATE");
  try {
    if (database.prepare("SELECT event_id FROM stripe_webhook_events WHERE event_id = ?").get(event.id)) {
      database.exec("COMMIT");
      return json(response, 200, { received: true, duplicate: true });
    }
    applyStripeBillingEvent(event);
    database.prepare("INSERT INTO stripe_webhook_events (event_id, created_at) VALUES (?, ?)")
      .run(String(event.id).slice(0, 255), new Date().toISOString());
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return json(response, 200, { received: true });
}

function cleanWorkspace(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.deadlines)) throw new HttpError(400, "Workspace data is invalid.");
  if (value.deadlines.length > 500) throw new HttpError(413, "A workspace can contain up to 500 deadlines.");
  const deadlines = value.deadlines.map((deadline) => {
    if (!deadline || typeof deadline !== "object") throw new HttpError(400, "A deadline in the workspace is invalid.");
    const id = String(deadline.id || "");
    const title = String(deadline.title || "").trim();
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id) || !title || title.length > 160) throw new HttpError(400, "A deadline has an invalid ID or title.");
    if (!["exam", "assignment", "reading"].includes(deadline.type)) throw new HttpError(400, "A deadline type is invalid.");
    const date = String(deadline.date || "");
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !validIsoDate(...date.split("-").map(Number)))) throw new HttpError(400, "A deadline date is invalid.");
    const item = {
      id, title, type: deadline.type, date,
      source: String(deadline.source || "").trim().slice(0, 1000)
    };
    if (/^[0-9a-v]{5,1024}$/.test(String(deadline.googleEventId || ""))) item.googleEventId = deadline.googleEventId;
    if (/^[a-f0-9]{64}$/.test(String(deadline.googleEventKey || ""))) item.googleEventKey = deadline.googleEventKey;
    if (deadline.calendarSyncedAt) item.calendarSyncedAt = String(deadline.calendarSyncedAt).slice(0, 40);
    return item;
  });
  let course = null;
  if (value.course && typeof value.course === "object") {
    const yearValue = value.course.year === null || value.course.year === "" ? null : Number(value.course.year);
    const year = Number.isInteger(yearValue) && yearValue >= 2000 && yearValue <= 2100 ? yearValue : null;
    const rawStartDate = String(value.course.startDate || "");
    const rawEndDate = String(value.course.endDate || "");
    const validStartDate = /^\\d{4}-\\d{2}-\\d{2}$/.test(rawStartDate) && validIsoDate(...rawStartDate.split("-").map(Number)) ? rawStartDate : "";
    const validEndDate = /^\\d{4}-\\d{2}-\\d{2}$/.test(rawEndDate) && validIsoDate(...rawEndDate.split("-").map(Number)) ? rawEndDate : "";
    course = {
      code: String(value.course.code || "").trim().slice(0, 40),
      title: String(value.course.title || "").trim().slice(0, 140),
      term: String(value.course.term || "").trim().slice(0, 40),
      year,
      startDate: validStartDate,
      endDate: validEndDate && (!validStartDate || validEndDate >= validStartDate) ? validEndDate : "",
      timezone: String(value.course.timezone || "UTC").slice(0, 80)
    };
  }
  const syllabus = value.syllabus && typeof value.syllabus === "object" ? {
    name: String(value.syllabus.name || "").slice(0, 220),
    size: Math.max(0, Math.min(Number(value.syllabus.size || 0), MAX_FILE_BYTES)),
    pageCount: Math.max(0, Math.min(Number(value.syllabus.pageCount || 0), MAX_PAGES)),
    selectedAt: String(value.syllabus.selectedAt || "").slice(0, 40)
  } : null;
  const workspace = { deadlines, course, syllabus };
  if (JSON.stringify(workspace).length > 400_000) throw new HttpError(413, "Workspace data is too large to save.");
  return workspace;
}

async function handleWorkspace(request, response) {
  const user = requirePremiumUser(request, "Cross-device workspace sync");
  if (request.method === "GET") {
    const row = database.prepare("SELECT data_json, updated_at FROM workspaces WHERE user_id = ?").get(user.id);
    return json(response, 200, { workspace: row ? JSON.parse(row.data_json) : null, updatedAt: row?.updated_at || null });
  }
  if (request.method !== "PUT") return json(response, 405, { error: "Use GET or PUT for workspace data." }, { Allow: "GET, PUT" });
  requireJson(request);
  const input = await readJsonBody(request, 450_000);
  const workspace = cleanWorkspace(input);
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO workspaces (user_id, data_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
  `).run(user.id, JSON.stringify(workspace), now);
  return json(response, 200, { saved: true, updatedAt: now });
}

async function handleExtract(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return json(response, 405, { error: "Use POST to extract a syllabus." });
  }
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.includes("application/pdf")) return json(response, 415, { error: "Upload a PDF file." });
  const buffer = await readRequestBody(request, MAX_FILE_BYTES, "PDF is larger than the 20 MB upload limit.");
  if (buffer.length < 8 || !buffer.subarray(0, 1024).includes(Buffer.from("%PDF-"))) {
    return json(response, 400, { error: "This file does not look like a readable PDF." });
  }

  const termContext = termContextFromRequest(request);
  const extraction = await extractPdfPages(buffer);
  const { pages, ocrPages, ocrWarning } = extraction;
  if (!pages.length) return json(response, 422, { error: "No pages could be read from this PDF." });
  const totalTextLength = pages.reduce((sum, page) => sum + page.text.length, 0);
  if (totalTextLength < 40) {
    return json(response, 422, {
      error: ocrWarning || "The PDF had no selectable text, and OCR could not recover readable text.",
      ocrPages,
      pages
    });
  }

  let candidates = null;
  let method = "heuristic";
  let warning = "Model extraction is not configured. These suggestions were found with text pattern matching and need review.";
  let extractionUser = null;
  let aiCreditReserved = false;
  if (ocrWarning) warning = `${ocrWarning} ${warning}`;
  try {
    extractionUser = currentUser(request);
    const modelConfigured = Boolean(process.env.OPENAI_API_KEY && process.env.OPENAI_MODEL);
    if (userHasPremium(extractionUser) && modelConfigured && !consumePremiumAiCredit(extractionUser.id)) {
      warning = `${ocrWarning ? `${ocrWarning} ` : ""}You’ve used this month’s ${PREMIUM_AI_MONTHLY_LIMIT} AI-assisted extractions. Showing text-matched suggestions instead.`;
    } else if (userHasPremium(extractionUser)) {
      aiCreditReserved = modelConfigured;
      candidates = await extractWithModel(pages, termContext);
      if (candidates) aiCreditReserved = false;
    } else if (modelConfigured) {
      warning = `${ocrWarning ? `${ocrWarning} ` : ""}AI-assisted extraction is a Premium feature. Showing text-matched suggestions instead.`;
    }
    if (candidates) {
      method = "ai";
      warning = `${ocrWarning ? `${ocrWarning} ` : ""}${candidates.length ? "Check each date and source before adding it to your planner." : "No deadlines were returned. Review the extracted pages and add anything that was missed."}`;
    }
  } catch (error) {
    if (aiCreditReserved && extractionUser) restorePremiumAiCredit(extractionUser.id);
    aiCreditReserved = false;
    warning = `AI extraction could not be completed (${error.message}). Showing text-matched suggestions instead.`;
  }
  if (aiCreditReserved && !candidates && extractionUser) restorePremiumAiCredit(extractionUser.id);
  if (!candidates) candidates = heuristicCandidates(pages, termContext);
  return json(response, 200, {
    filename: (() => {
      try { return decodeURIComponent(String(request.headers["x-filename"] || "syllabus.pdf")); }
      catch { return "syllabus.pdf"; }
    })(),
    pageCount: pages.length,
    characterCount: totalTextLength,
    ocrPages,
    termContext,
    method,
    warning,
    candidates,
    pages
  });
}

function handleGoogleStatus(request, response) {
  const user = currentUser(request);
  const premium = userHasPremium(user);
  return json(response, 200, {
    configured: googleOauthConfigured(),
    connected: Boolean(user && premium && loadGoogleTokens(user.id)),
    requiresLogin: !user,
    requiresPremium: Boolean(user && !premium),
    encryptionKeyConfigured: Boolean(getTokenEncryptionKey()),
    redirectUri: googleOauthConfig().redirectUri
  });
}

function handleGoogleConnect(request, response) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return json(response, 405, { error: "Use GET to connect Google Calendar." });
  }
  const user = requirePremiumUser(request, "Google Calendar sync");
  if (!googleOauthConfigured()) return json(response, 503, { error: "Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and APP_ENCRYPTION_KEY in .env to enable Google Calendar." });
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  googleOauthStates.set(user.id, { state, verifier, createdAt: Date.now() });

  const { clientId, redirectUri } = googleOauthConfig();
  const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authorization.searchParams.set("client_id", clientId);
  authorization.searchParams.set("redirect_uri", redirectUri);
  authorization.searchParams.set("response_type", "code");
  authorization.searchParams.set("scope", GOOGLE_SCOPE);
  authorization.searchParams.set("access_type", "offline");
  authorization.searchParams.set("include_granted_scopes", "true");
  authorization.searchParams.set("prompt", "consent");
  authorization.searchParams.set("state", state);
  authorization.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  authorization.searchParams.set("code_challenge_method", "S256");
  response.writeHead(302, {
    "Location": authorization.href,
    "Cache-Control": "no-store"
  });
  response.end();
}

async function handleGoogleCallback(request, response, url) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return json(response, 405, { error: "Use GET for the Google Calendar callback." });
  }
  const user = currentUser(request);
  if (user && !userHasPremium(user)) {
    googleOauthStates.delete(user.id);
    response.writeHead(303, { "Location": "/?calendar=error", "Cache-Control": "no-store" });
    return response.end();
  }
  const providerError = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const pending = user ? googleOauthStates.get(user.id) : null;
  if (providerError || !user || !pending || Date.now() - pending.createdAt > 10 * 60 * 1000 || !state || state !== pending.state || !code) {
    if (user) googleOauthStates.delete(user.id);
    response.writeHead(303, { "Location": "/?calendar=error", "Cache-Control": "no-store" });
    return response.end();
  }

  const { clientId, clientSecret, redirectUri } = googleOauthConfig();
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(25_000),
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: pending.verifier
    })
  });
  const tokenPayload = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenPayload.access_token) {
    googleOauthStates.delete(user.id);
    response.writeHead(303, { "Location": "/?calendar=error", "Cache-Control": "no-store" });
    return response.end();
  }
  const existingTokens = loadGoogleTokens(user.id);
  const tokens = {
    accessToken: tokenPayload.access_token,
    refreshToken: tokenPayload.refresh_token || existingTokens?.refreshToken || null,
    expiresAt: Date.now() + Number(tokenPayload.expires_in || 3600) * 1000
  };
  storeGoogleTokens(user.id, tokens);
  googleOauthStates.delete(user.id);
  response.writeHead(303, { "Location": "/?calendar=connected", "Cache-Control": "no-store" });
  response.end();
}

async function handleGoogleSync(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return json(response, 405, { error: "Use POST to sync a deadline." });
  }
  if (!String(request.headers["content-type"] || "").toLowerCase().includes("application/json")) {
    return json(response, 415, { error: "Request body must be JSON." });
  }
  const user = requirePremiumUser(request, "Google Calendar sync");
  const tokens = loadGoogleTokens(user.id);
  if (!tokens) return json(response, 401, { error: "Connect Google Calendar before syncing a deadline." });
  const value = await readJsonBody(request);
  const deadline = validDeadlineFromRequest(value);
  const result = await createOrUpdateGoogleEvent(user.id, tokens, deadline);
  return json(response, 200, result);
}

async function handleGoogleEventDelete(request, response, deadlineId) {
  if (request.method !== "DELETE") {
    response.setHeader("Allow", "DELETE");
    return json(response, 405, { error: "Use DELETE to remove a Termboard event from Google Calendar." });
  }
  const user = requirePremiumUser(request, "Google Calendar sync");
  const tokens = loadGoogleTokens(user.id);
  if (!tokens) return json(response, 401, { error: "Connect Google Calendar before removing a calendar event." });
  let id;
  try { id = decodeURIComponent(deadlineId); } catch { throw new HttpError(400, "Deadline ID is invalid."); }
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id)) throw new HttpError(400, "Deadline ID is invalid.");
  const value = await readJsonBody(request);
  const eventId = String(value.googleEventId || "");
  const eventKey = String(value.googleEventKey || "");
  if (!/^[0-9a-v]{5,1024}$/.test(eventId) || !/^[a-f0-9]{64}$/.test(eventKey)) throw new HttpError(400, "Calendar link is invalid.");
  const eventPath = `/calendars/primary/events/${eventId}`;
  const event = await googleCalendarRequest(user.id, tokens, eventPath, "GET", undefined, true);
  if (!event) return json(response, 404, { error: "No linked calendar event was found." });
  if (!verifyManagedEvent(event, id, eventKey)) throw new HttpError(403, "This calendar event is not linked to this Termboard deadline.");
  await googleCalendarRequest(user.id, tokens, `${eventPath}?sendUpdates=none`, "DELETE");
  return json(response, 200, { deleted: true });
}

async function handleGoogleDisconnect(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return json(response, 405, { error: "Use POST to disconnect Google Calendar." });
  }
  const user = currentUser(request);
  if (!user) return json(response, 401, { error: "Sign in before disconnecting Google Calendar." });
  const tokens = loadGoogleTokens(user.id);
  const token = tokens?.refreshToken || tokens?.accessToken;
  if (token) {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST" });
    } catch {
      // Remove local access even if Google's revocation endpoint is temporarily unreachable.
    }
  }
  removeGoogleTokens(user.id);
  googleOauthStates.delete(user.id);
  return json(response, 200, { connected: false });
}

async function handleRequest(request, response) {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  if (url.pathname === "/api/stripe/webhook") return handleStripeWebhook(request, response);
  if (url.pathname === "/api/billing/status") return handleBillingStatus(request, response);
  if (url.pathname === "/api/billing/checkout") return handleBillingCheckout(request, response);
  if (url.pathname === "/api/billing/portal") return handleBillingPortal(request, response);
  if (url.pathname === "/api/extract") return handleExtract(request, response);
  if (url.pathname === "/api/auth/register") return handleAuthRegister(request, response);
  if (url.pathname === "/api/auth/login") return handleAuthLogin(request, response);
  if (url.pathname === "/api/auth/verify") return handleAuthVerify(request, response);
  if (url.pathname === "/api/auth/verification/request") return handleAuthVerificationRequest(request, response);
  if (url.pathname === "/api/auth/password/forgot") return handleAuthPasswordForgot(request, response);
  if (url.pathname === "/api/auth/password/reset") return handleAuthPasswordReset(request, response);
  if (url.pathname === "/api/auth/me") return handleAuthMe(request, response);
  if (url.pathname === "/api/auth/logout") return handleAuthLogout(request, response);
  if (url.pathname === "/api/workspace") return handleWorkspace(request, response);
  if (url.pathname === "/api/health") return json(response, 200, { ok: true });
  if (url.pathname === "/api/google/status") return handleGoogleStatus(request, response);
  if (url.pathname === "/api/google/connect") return handleGoogleConnect(request, response);
  if (url.pathname === "/api/google/callback") return handleGoogleCallback(request, response, url);
  if (url.pathname === "/api/google/sync") return handleGoogleSync(request, response);
  if (url.pathname === "/api/google/disconnect") return handleGoogleDisconnect(request, response);
  if (url.pathname.startsWith("/api/google/events/")) return handleGoogleEventDelete(request, response, url.pathname.slice("/api/google/events/".length));
  const entry = pageFiles.get(url.pathname);
  if (!entry || request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return response.end("Not found");
  }
  const [filename, contentType] = entry;
  const data = await (await import("node:fs/promises")).readFile(new URL(`./${filename}`, import.meta.url));
  response.writeHead(200, { "Content-Type": contentType, "Content-Length": data.length, "X-Content-Type-Options": "nosniff" });
  response.end(request.method === "HEAD" ? undefined : data);
}

const server = createServer((request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  handleRequest(request, response).catch((error) => {
    if (response.headersSent) return response.destroy(error);
    const status = error instanceof HttpError ? error.status : 500;
    json(response, status, { error: status === 500 ? "The PDF could not be processed. Try another readable PDF." : error.message });
  });
});

const HOST = process.env.HOST || "127.0.0.1";
server.listen(PORT, HOST, () => {
  console.log(`Termboard is running at http://${HOST}:${PORT}`);
});

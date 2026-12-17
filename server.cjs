const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { resolveCampaignDataDir } = require("./campaign-storage.cjs");

const root = __dirname;
const siteRoot = path.join(root, "site");
const dataDir = resolveCampaignDataDir(process.env, root);
const suppressionFile = path.join(dataDir, "suppression.json");
const suppressionInitializedFile = path.join(dataDir, ".suppression-initialized");
const recipientTokenSecretFile = path.join(dataDir, ".recipient-token-secret");
const recipientTokenSecretInitializedFile = path.join(dataDir, ".recipient-token-secret-initialized");
const preferenceFile = path.join(dataDir, "preferences.json");
const preferenceInitializedFile = path.join(dataDir, ".preferences-initialized");
const auditFile = path.join(dataDir, "campaign-audit.jsonl");
let approvedSenderEmails = new Set();
let administratorEmails = new Set();
let configuredTenantId = "";
const rateLimits = new Map();
const senderIdentityCache = new Map();
let recipientTokenSecret;
const recipientTokenTtlSeconds = 90 * 24 * 60 * 60;
const relativeDataPath = path.relative(siteRoot, path.resolve(dataDir));
if (!relativeDataPath.startsWith("..") && !path.isAbsolute(relativeDataPath)) {
  throw new Error("CAMPAIGN_DATA_DIR must be outside the public document root.");
}
fs.mkdirSync(dataDir, { recursive: true });
try {
  fs.chmodSync(dataDir, 0o700);
} catch (error) {
  throw new Error("Could not restrict campaign data directory permissions: " + error.message);
}
function restrictFilePermissions(file) {
  try { fs.chmodSync(file, 0o600); }
  catch (error) { throw new Error("Could not restrict campaign data file permissions: " + error.message); }
}

async function loadSenderAllowlist() {
  const moduleUrl = pathToFileURL(path.join(root, "campaign-config.js")).href;
  const configModule = await import(moduleUrl);
  const configured = configModule.default && configModule.default.approvedSenderEmails;
  const tenantId = configModule.default && configModule.default.tenantId;
  if (!Array.isArray(configured) || configured.length === 0 ||
      configured.some(email => typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) {
    throw new Error("campaign-config.js must define valid approvedSenderEmails.");
  }
  approvedSenderEmails = new Set(configured.map(email => email.trim().toLowerCase()));
  if (typeof tenantId !== "string" || !/^[a-f0-9-]{36}$/i.test(tenantId)) {
    throw new Error("campaign-config.js must define a valid tenantId.");
  }
  if (process.env.CAMPAIGN_PUBLIC_ORIGIN) {
    let publicOrigin;
    try { publicOrigin = new URL(process.env.CAMPAIGN_PUBLIC_ORIGIN); }
    catch (error) { throw new Error("CAMPAIGN_PUBLIC_ORIGIN must be a valid origin."); }
    const localHttp = publicOrigin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(publicOrigin.hostname);
    if ((!localHttp && publicOrigin.protocol !== "https:") ||
        publicOrigin.username || publicOrigin.password || publicOrigin.pathname !== "/" ||
        publicOrigin.search || publicOrigin.hash) {
      throw new Error("CAMPAIGN_PUBLIC_ORIGIN must be an HTTPS origin without a path.");
    }
  }
  configuredTenantId = tenantId.toLowerCase();
  administratorEmails = new Set(String(process.env.CAMPAIGN_ADMIN_EMAILS || "")
    .split(",").map(email => email.trim().toLowerCase()).filter(Boolean));
  if (process.env.NODE_ENV === "production" && administratorEmails.size === 0) {
    throw new Error("CAMPAIGN_ADMIN_EMAILS must be configured in production.");
  }
  if (Array.from(administratorEmails).some(email => !validEmail(email))) {
    throw new Error("CAMPAIGN_ADMIN_EMAILS must contain only valid email addresses.");
  }
  if (process.env.NODE_ENV === "production" && !process.env.CAMPAIGN_PUBLIC_ORIGIN) {
    throw new Error("CAMPAIGN_PUBLIC_ORIGIN must be configured in production.");
  }
}

function readSuppression() {
  let suppression;
  try {
    suppression = JSON.parse(fs.readFileSync(suppressionFile, "utf8"));
  } catch (error) {
    throw new Error("Could not read the centralized suppression list: " + error.message);
  }
  if (!Array.isArray(suppression) || suppression.some(item => !item || typeof item.email !== "string" || !validEmail(item.email))) {
    throw new Error("The centralized suppression list has an invalid format.");
  }
  const normalized = [];
  const seen = new Set();
  for (const item of suppression) {
    const email = normalizeEmail(item.email);
    if (seen.has(email)) continue;
    seen.add(email);
    normalized.push(Object.assign({}, item, { email }));
  }
  return normalized;
}
function readPreferences() {
  let preferences;
  try {
    preferences = JSON.parse(fs.readFileSync(preferenceFile, "utf8"));
  } catch (error) {
    throw new Error("Could not read saved preferences: " + error.message);
  }
  if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
    throw new Error("Saved preferences have an invalid format.");
  }
  const normalized = {};
  const seenEmails = new Set();
  for (const email of Object.keys(preferences)) {
    const preference = preferences[email];
    const normalizedEmail = normalizeEmail(email);
    if (!validEmail(email) || seenEmails.has(normalizedEmail) ||
        !preference || typeof preference !== "object" || Array.isArray(preference) ||
        typeof preference.marketing !== "boolean" || typeof preference.propertyUpdates !== "boolean" ||
        typeof preference.updatedAt !== "string" || !Number.isFinite(Date.parse(preference.updatedAt)) ||
        Object.keys(preference).some(key => !["marketing", "propertyUpdates", "updatedAt"].includes(key))) {
      throw new Error("Saved preferences have an invalid format.");
    }
    seenEmails.add(normalizedEmail);
    normalized[normalizedEmail] = preference;
  }
  return normalized;
}
function writeJson(file, value) {
  const temporary = file + "." + crypto.randomUUID() + ".tmp";
  try {
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, JSON.stringify(value, null, 2));
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
  } catch (error) {
    try { fs.unlinkSync(temporary); }
    catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") console.error("Could not clean up temporary campaign data: " + cleanupError.message);
    }
    throw error;
  }
}
function initializePreferencesStore() {
  const initialized = fs.existsSync(preferenceInitializedFile);
  if (!fs.existsSync(preferenceFile)) {
    if (initialized) throw new Error("Saved preferences are missing; refusing to discard recipient choices.");
    writeJson(preferenceFile, {});
  }
  const original = JSON.parse(fs.readFileSync(preferenceFile, "utf8"));
  const normalized = readPreferences();
  if (JSON.stringify(original) !== JSON.stringify(normalized)) writeJson(preferenceFile, normalized);
  if (!initialized) fs.writeFileSync(preferenceInitializedFile, "initialized\n", { flag: "wx", mode: 0o600 });
  restrictFilePermissions(preferenceFile);
  restrictFilePermissions(preferenceInitializedFile);
}
function initializeRecipientTokenSecret() {
  const initialized = fs.existsSync(recipientTokenSecretInitializedFile);
  if (!fs.existsSync(recipientTokenSecretFile)) {
    if (initialized) throw new Error("The recipient token signing key is missing; refusing to invalidate existing links.");
    fs.writeFileSync(recipientTokenSecretFile, crypto.randomBytes(32).toString("hex") + "\n", {
      flag: "wx",
      mode: 0o600
    });
  }
  const secret = fs.readFileSync(recipientTokenSecretFile, "utf8").trim();
  if (!/^[a-f0-9]{64}$/i.test(secret)) throw new Error("The recipient token signing key is invalid.");
  restrictFilePermissions(recipientTokenSecretFile);
  recipientTokenSecret = Buffer.from(secret, "hex");
  if (!initialized) fs.writeFileSync(recipientTokenSecretInitializedFile, "initialized\n", { flag: "wx", mode: 0o600 });
  restrictFilePermissions(recipientTokenSecretInitializedFile);
}
function initializeSuppressionStore() {
  const initialized = fs.existsSync(suppressionInitializedFile);
  if (!fs.existsSync(suppressionFile)) {
    if (initialized) throw new Error("The centralized suppression list is missing; refusing to start.");
    writeJson(suppressionFile, []);
  }
  if (!initialized) fs.writeFileSync(suppressionInitializedFile, "initialized\n", { flag: "wx", mode: 0o600 });
  const original = JSON.parse(fs.readFileSync(suppressionFile, "utf8"));
  const normalized = readSuppression();
  if (JSON.stringify(original) !== JSON.stringify(normalized)) writeJson(suppressionFile, normalized);
  restrictFilePermissions(suppressionFile);
  restrictFilePermissions(suppressionInitializedFile);
}
initializeSuppressionStore();
initializeRecipientTokenSecret();
initializePreferencesStore();
function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}
function validEmail(value) {
  const email = normalizeEmail(value);
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
function recipientTokenHost(request) {
  const configuredOrigin = process.env.CAMPAIGN_PUBLIC_ORIGIN;
  if (configuredOrigin) {
    try { return new URL(configuredOrigin).host.toLowerCase(); }
    catch (error) { throw new Error("CAMPAIGN_PUBLIC_ORIGIN must be a valid origin."); }
  }
  return String(request.headers.host || "").trim().toLowerCase();
}
function createRecipientToken(email, purpose, host) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1,
    email: normalizeEmail(email),
    purpose: purpose,
    host: host,
    iat: issuedAt,
    exp: issuedAt + recipientTokenTtlSeconds,
    nonce: crypto.randomBytes(32).toString("base64url")
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", recipientTokenSecret).update(encodedPayload).digest("base64url");
  return encodedPayload + "." + signature;
}
function verifyRecipientToken(token, email, purpose, host) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return false;
  const parts = token.split(".");
  const expected = crypto.createHmac("sha256", recipientTokenSecret).update(parts[0]).digest();
  const actual = Buffer.from(parts[1], "base64url");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    return payload && payload.v === 1 &&
      payload.email === normalizeEmail(email) &&
      payload.purpose === purpose &&
      payload.host === host &&
      Number.isInteger(payload.iat) &&
      Number.isInteger(payload.exp) &&
      payload.iat <= Math.floor(Date.now() / 1000) + 60 &&
      payload.exp > Math.floor(Date.now() / 1000) &&
      payload.exp > payload.iat &&
      payload.exp <= payload.iat + recipientTokenTtlSeconds &&
      typeof payload.nonce === "string" && /^[A-Za-z0-9_-]{43}$/.test(payload.nonce);
  } catch (error) {
    return false;
  }
}
function validRecipientToken(request, email, purpose, token) {
  return validEmail(email) && verifyRecipientToken(token, email, purpose, recipientTokenHost(request));
}
function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}
function sendAuthorizationError(request, response, error) {
  request.resume();
  return sendJson(response, error.status, { error: error.message });
}
function expectedRequestOrigin(request) {
  if (process.env.CAMPAIGN_PUBLIC_ORIGIN) {
    try { return new URL(process.env.CAMPAIGN_PUBLIC_ORIGIN).origin; }
    catch (error) { throw new Error("CAMPAIGN_PUBLIC_ORIGIN must be a valid origin."); }
  }
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const protocol = forwardedProto === "https" ? "https:" : "http:";
  return protocol + "//" + String(request.headers.host || "").toLowerCase();
}
function requestOriginIsAllowed(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).origin === expectedRequestOrigin(request);
  } catch (error) {
    return false;
  }
}
function rateLimit(request, pathname) {
  const limits = {
    "/api/authorize-sender": 30,
    "/api/recipient-tokens": 10,
    "/api/send-mail": 120,
    "/api/suppression": 60,
    "/api/unsubscribe": 30,
    "/api/preferences": 30
  };
  const key = pathname + "|" + String(request.socket.remoteAddress || "unknown");
  const now = Date.now();
  let entry = rateLimits.get(key);
  if (!entry || entry.expiresAt <= now) entry = { count: 0, expiresAt: now + 60000 };
  entry.count++;
  rateLimits.set(key, entry);
  if (rateLimits.size > 10000) {
    for (const [storedKey, storedEntry] of rateLimits) {
      if (storedEntry.expiresAt <= now) rateLimits.delete(storedKey);
    }
  }
  return entry.count <= limits[pathname] ? 0 : Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
}
function auditCampaignEvent(event) {
  const record = Object.assign({ timestamp: new Date().toISOString() }, event);
  fs.appendFileSync(auditFile, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
  restrictFilePermissions(auditFile);
}
function requireJsonContentType(request) {
  const contentType = String(request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  return contentType === "application/json" || contentType.endsWith("+json");
}
function clientErrorStatus(error) {
  return error && (error.statusCode === 400 || error.statusCode === 413) ? error.statusCode : 500;
}
function validSendRequest(body) {
  const message = body && body.message;
  const recipients = message && message.toRecipients;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["message", "saveToSentItems"].includes(key)) ||
      body.saveToSentItems !== true ||
      !message || typeof message !== "object" || Array.isArray(message) ||
      Object.keys(message).some(key => !["subject", "body", "toRecipients", "attachments"].includes(key)) ||
      !Array.isArray(recipients) || recipients.length !== 1 ||
      !recipients[0] || Object.keys(recipients[0]).some(key => key !== "emailAddress") ||
      !recipients[0].emailAddress || typeof recipients[0].emailAddress !== "object" ||
      Object.keys(recipients[0].emailAddress).some(key => key !== "address") ||
      !validEmail(recipients[0].emailAddress.address) ||
      typeof message.subject !== "string" || !message.subject.trim() ||
      message.subject.length > 255 || /[\r\n]/.test(message.subject) ||
      !message.body || typeof message.body !== "object" || Array.isArray(message.body) ||
      Object.keys(message.body).some(key => !["contentType", "content"].includes(key)) ||
      !["HTML", "Text"].includes(message.body.contentType) ||
      typeof message.body.content !== "string" || !message.body.content.length ||
      message.body.content.length > 3.5 * 1024 * 1024) return false;

  const attachments = message.attachments === undefined ? [] : message.attachments;
  if (!Array.isArray(attachments) || attachments.length > 20) return false;
  let totalAttachmentBytes = 0;
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment) ||
        Object.keys(attachment).some(key => ![
          "@odata.type", "name", "contentType", "contentBytes", "isInline", "contentId"
        ].includes(key)) ||
        attachment["@odata.type"] !== "#microsoft.graph.fileAttachment" ||
        typeof attachment.name !== "string" || !attachment.name.trim() ||
        attachment.name.length > 255 || /[\\/\r\n]/.test(attachment.name) ||
        !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(attachment.contentType) ||
        typeof attachment.contentBytes !== "string" ||
        !attachment.contentBytes.length ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(attachment.contentBytes) ||
        attachment.isInline !== true || typeof attachment.contentId !== "string" ||
        !attachment.contentId || attachment.contentId.length > 255) return false;
    totalAttachmentBytes += Buffer.byteLength(attachment.contentBytes, "base64");
    if (totalAttachmentBytes > 2.5 * 1024 * 1024) return false;
  }
  return true;
}
async function verifyAdministrator(request) {
  const identity = await verifyMicrosoftIdentity(request);
  if (identity.error) return identity;
  if (!administratorEmails.has(identity.identity.userPrincipalName) &&
      !administratorEmails.has(identity.identity.email)) {
    return { error: { status: 403, message: "Administrator authorization is required." } };
  }
  return identity;
}
function readBody(request, maxBytes = 100000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bodyBytes = 0;
    let settled = false;
    request.on("data", chunk => {
      if (settled) return;
      bodyBytes += chunk.length;
      if (bodyBytes > maxBytes) {
        settled = true;
        const tooLarge = new Error("Request too large");
        tooLarge.statusCode = 413;
        reject(tooLarge);
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      const body = Buffer.concat(chunks).toString("utf8");
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (error) {
        const invalidJson = new Error("Invalid JSON");
        invalidJson.statusCode = 400;
        reject(invalidJson);
      }
    });
    request.on("error", error => {
      if (!settled) reject(error);
    });
  });
}

function bearerToken(request) {
  const match = /^Bearer\s+([^\s]+)$/i.exec(String(request.headers.authorization || ""));
  return match ? match[1] : "";
}
function tokenClaims(accessToken) {
  const parts = accessToken.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return claims && typeof claims === "object" ? claims : {};
  } catch (error) {
    return {};
  }
}
async function verifyMicrosoftIdentity(request) {
  const accessToken = bearerToken(request);
  if (!accessToken) return { error: { status: 401, message: "A Microsoft access token is required." } };

  const claims = tokenClaims(accessToken);
  if (claims) {
    if (!Number.isInteger(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) {
      return { error: { status: 401, message: "The Microsoft access token is expired or invalid." } };
    }
    if (String(claims.tid || "").toLowerCase() !== configuredTenantId) {
      return { error: { status: 403, message: "The Microsoft access token belongs to an unapproved tenant." } };
    }
  }
  const tokenHash = crypto.createHash("sha256").update(accessToken).digest("hex");
  const cached = senderIdentityCache.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) return { identity: cached.identity };
  if (cached) senderIdentityCache.delete(tokenHash);

  let graphResponse;
  try {
    graphResponse = await fetch("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", {
      headers: { "Authorization": "Bearer " + accessToken }
    });
  } catch (error) {
    console.error("Could not verify Microsoft identity: " + error.message);
    return { error: { status: 502, message: "Microsoft identity could not be verified." } };
  }
  if (!graphResponse.ok) {
    return {
      error: {
        status: graphResponse.status === 401 ? 401 : 502,
        message: "Microsoft identity verification failed."
      }
    };
  }

  let profile;
  try {
    profile = await graphResponse.json();
  } catch (error) {
    return { error: { status: 502, message: "Microsoft returned an invalid sender identity response." } };
  }
  const userPrincipalName = normalizeEmail(profile && profile.userPrincipalName);
  const email = normalizeEmail(profile && profile.mail);
  if (!validEmail(userPrincipalName) || (email && !validEmail(email))) {
    return { error: { status: 403, message: "Microsoft returned an invalid account identity." } };
  }

  const identity = { userPrincipalName: userPrincipalName, email: email || userPrincipalName };
  if (senderIdentityCache.size >= 1000) senderIdentityCache.delete(senderIdentityCache.keys().next().value);
  const cacheExpiry = claims ? Math.min(Date.now() + 120000, claims.exp * 1000) : Date.now() + 120000;
  senderIdentityCache.set(tokenHash, { identity: identity, expiresAt: cacheExpiry });
  return { identity: identity };
}
async function verifyApprovedSender(request) {
  const result = await verifyMicrosoftIdentity(request);
  if (result.error) return result;
  const identity = result.identity;
  if (!approvedSenderEmails.has(identity.userPrincipalName) ||
      !approvedSenderEmails.has(identity.email)) {
    return { error: { status: 403, message: "Only explicitly approved sender mailboxes are permitted." } };
  }
  return result;
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[ch]));
}
function suppressionPage(email, suppressed, unsubscribeToken, preferencesToken) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LAND-STAR email preferences</title></head><body style="font-family:Arial,sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#1d2b34"><h1>LAND-STAR email preferences</h1><p>${suppressed ? "This address has been removed from LAND-STAR marketing email." : "Address: " + escapeHtml(email)}</p><form method="post" action="/api/unsubscribe"><input type="hidden" name="email" value="${escapeHtml(email)}"><input type="hidden" name="token" value="${escapeHtml(unsubscribeToken)}"><button type="submit">Unsubscribe</button></form><p><a href="/preferences.html?email=${encodeURIComponent(email)}&amp;token=${encodeURIComponent(preferencesToken)}">Manage preferences</a></p></body></html>`;
}
function unsubscribeSuccessPage() {
  return "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Unsubscribed</title></head><body style=\"font-family:Arial,sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#1d2b34\"><h1>You are unsubscribed</h1><p>This address has been removed from LAND-STAR marketing email.</p></body></html>";
}

async function handleApi(request, response, pathname, url) {
  const methodMap = {
    "/api/authorize-sender": ["POST"],
    "/api/recipient-tokens": ["POST"],
    "/api/send-mail": ["POST"],
    "/api/suppression": ["GET", "POST"],
    "/api/unsubscribe": ["POST"],
    "/api/preferences": ["GET", "POST"]
  };
  const allowedMethods = methodMap[pathname];
  if (!allowedMethods) return sendJson(response, 404, { error: "Not found" });
  if (!allowedMethods.includes(request.method)) {
    response.setHeader("Allow", allowedMethods.join(", "));
    return sendJson(response, 405, { error: "Method not allowed" });
  }
  const maxRequestBytes = pathname === "/api/send-mail" ? 4 * 1024 * 1024 : 100000;
  if (Number(request.headers["content-length"] || 0) > maxRequestBytes) {
    request.resume();
    return sendJson(response, 413, { error: "Request too large." });
  }
  if (request.method === "GET" &&
      (Number(request.headers["content-length"] || 0) > 0 || request.headers["transfer-encoding"])) {
    request.resume();
    return sendJson(response, 400, { error: "GET requests must not include a body." });
  }
  const retrySeconds = rateLimit(request, pathname);
  if (retrySeconds) {
    response.setHeader("Retry-After", String(retrySeconds));
    return sendJson(response, 429, { error: "Too many requests. Please retry later." });
  }
  if (request.method !== "GET" && !requestOriginIsAllowed(request)) {
    return sendJson(response, 403, { error: "Cross-origin requests are not allowed." });
  }
  if (pathname === "/api/authorize-sender" && request.method === "POST") {
    const hasBody = Number(request.headers["content-length"] || 0) > 0 || !!request.headers["transfer-encoding"];
    if (hasBody && !requireJsonContentType(request)) {
      request.resume();
      return sendJson(response, 415, { error: "Content-Type must be application/json." });
    }
    try {
      const body = await readBody(request, 1024);
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
        return sendJson(response, 400, { error: "This endpoint does not accept a request body." });
      }
    } catch (error) {
      return sendJson(response, clientErrorStatus(error), { error: error.statusCode ? error.message : "Invalid request." });
    }
    const result = await verifyApprovedSender(request);
    if (result.error) return sendJson(response, result.error.status, { error: result.error.message });
    return sendJson(response, 200, result.identity);
  }
  if (pathname === "/api/recipient-tokens" && request.method === "POST") {
    const sender = await verifyApprovedSender(request);
    if (sender.error) return sendAuthorizationError(request, response, sender.error);
    try {
      if (!requireJsonContentType(request)) return sendJson(response, 415, { error: "Content-Type must be application/json." });
      const body = await readBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(key => key !== "emails") ||
          !Array.isArray(body.emails) || body.emails.length < 1 || body.emails.length > 1000 ||
          body.emails.some(email => !validEmail(email))) {
        return sendJson(response, 400, { error: "Between 1 and 1000 valid recipient emails are required." });
      }
      const host = recipientTokenHost(request);
      if (!host) return sendJson(response, 400, { error: "Request host is required." });
      return sendJson(response, 200, {
        links: body.emails.map(email => {
          const normalizedEmail = normalizeEmail(email);
          return {
            email: normalizedEmail,
            unsubscribeToken: createRecipientToken(normalizedEmail, "unsubscribe", host),
            preferencesToken: createRecipientToken(normalizedEmail, "preferences", host)
          };
        })
      });
    } catch (error) {
      if (!error.statusCode) console.error("Recipient token request failed: " + error.message);
      return sendJson(response, clientErrorStatus(error), {
        error: error.statusCode ? error.message : "Recipient token service unavailable."
      });
    }
  }
  if (pathname === "/api/send-mail" && request.method === "POST") {
    try {
      if (!requireJsonContentType(request)) return sendJson(response, 415, { error: "Content-Type must be application/json." });
      const body = await readBody(request, 4 * 1024 * 1024);
      if (!validSendRequest(body)) return sendJson(response, 400, { error: "The message structure or recipient is invalid." });
      const recipientEmail = normalizeEmail(body.message.toRecipients[0].emailAddress.address);

      const sender = await verifyApprovedSender(request);
      if (sender.error) return sendAuthorizationError(request, response, sender.error);
      let suppression;
      try {
        suppression = readSuppression();
      } catch (error) {
        console.error(error.message);
        return sendJson(response, 500, { error: "Suppression list unavailable; sending is blocked." });
      }
      if (suppression.some(item => normalizeEmail(item.email) === recipientEmail)) {
        auditCampaignEvent({
          event: "suppression_decision",
          sender: sender.identity.email,
          recipientHash: crypto.createHmac("sha256", recipientTokenSecret).update(recipientEmail).digest("hex"),
          decision: "blocked"
        });
        return sendJson(response, 409, { error: "Recipient is on the centralized suppression list." });
      }

      const accessToken = bearerToken(request);
      const recipientHash = crypto.createHmac("sha256", recipientTokenSecret).update(recipientEmail).digest("hex");
      auditCampaignEvent({ event: "send_attempt", sender: sender.identity.email, recipientHash });
      let graphResponse;
      try {
        graphResponse = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + accessToken,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(body)
        });
      } catch (error) {
        auditCampaignEvent({
          event: "graph_response",
          sender: sender.identity.email,
          recipientHash,
          status: null,
          outcome: "unknown"
        });
        throw error;
      }
      auditCampaignEvent({
        event: "graph_response",
        sender: sender.identity.email,
        recipientHash,
        status: graphResponse.status,
        outcome: graphResponse.status === 202 ? "accepted" : "rejected_or_unknown"
      });
      const responseHeaders = {
        "Content-Type": graphResponse.headers.get("content-type") || "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-LANDSTAR-Verified-Sender": sender.identity.email
      };
      const retryAfter = graphResponse.headers.get("retry-after");
      if (retryAfter) responseHeaders["Retry-After"] = retryAfter;
      const graphBody = Buffer.from(await graphResponse.arrayBuffer());
      response.writeHead(graphResponse.status, responseHeaders);
      return response.end(graphBody);
    } catch (error) {
      if (!error.statusCode) console.error("Server-side campaign send failed: " + error.message);
      return sendJson(response, error.statusCode ? clientErrorStatus(error) : 502, {
        error: error.statusCode ? error.message : "Server-side campaign send failed."
      });
    }
  }
  if (pathname === "/api/suppression" && request.method === "GET") {
    const sender = await verifyApprovedSender(request);
    if (sender.error) return sendAuthorizationError(request, response, sender.error);
    if (Array.from(url.searchParams.keys()).some(key => key !== "email") ||
        url.searchParams.getAll("email").length > 1) {
      return sendJson(response, 400, { error: "One email address is required." });
    }
    const email = normalizeEmail(url.searchParams.get("email"));
    if (!validEmail(email)) return sendJson(response, 400, { error: "Valid email required" });
    try {
      const suppression = readSuppression();
      return sendJson(response, 200, { email, suppressed: suppression.some(item => normalizeEmail(item.email) === email) });
    } catch (error) {
      console.error(error.message);
      return sendJson(response, 500, { error: "Suppression list unavailable" });
    }
  }
  if (pathname === "/api/suppression" && request.method === "POST") {
    const sender = await verifyAdministrator(request);
    if (sender.error) return sendAuthorizationError(request, response, sender.error);
    try {
      if (!requireJsonContentType(request)) return sendJson(response, 415, { error: "Content-Type must be application/json." });
      const body = await readBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(key => !["email", "reason"].includes(key))) {
        return sendJson(response, 400, { error: "Email and a suppression reason are required." });
      }
      const email = normalizeEmail(body.email);
      if (!validEmail(email) || typeof body.reason !== "string" ||
          !body.reason.trim() || body.reason.trim().length > 500) {
        return sendJson(response, 400, { error: "A valid email and suppression reason of at most 500 characters are required." });
      }
      const suppression = readSuppression();
      if (!suppression.some(item => normalizeEmail(item.email) === email)) {
        suppression.push({
          email,
          reason: body.reason.trim(),
          addedBy: sender.identity.email,
          timestamp: new Date().toISOString()
        });
        writeJson(suppressionFile, suppression);
      }
      return sendJson(response, 200, { email, suppressed: true });
    } catch (error) {
      if (!error.statusCode) console.error("Suppression update failed: " + error.message);
      return sendJson(response, clientErrorStatus(error), {
        error: error.statusCode ? error.message : "Suppression update failed."
      });
    }
  }
  if (pathname === "/api/unsubscribe" && request.method === "POST") {
    try {
      let body = {};
      const contentType = request.headers["content-type"] || "";
      const isJson = requireJsonContentType(request);
      if (isJson) {
        body = await readBody(request);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).some(key => !["email", "token"].includes(key))) {
          return sendJson(response, 400, { error: "Email and a signed token are required." });
        }
      }
      else if (String(contentType).split(";")[0].trim().toLowerCase() === "application/x-www-form-urlencoded") {
        let raw = "";
        let rawBytes = 0;
        for await (const chunk of request) {
          rawBytes += chunk.length;
          if (rawBytes > 100000) {
            const tooLarge = new Error("Request too large");
            tooLarge.statusCode = 413;
            throw tooLarge;
          }
          raw += chunk.toString("utf8");
        }
        const params = new URLSearchParams(raw);
        if (Array.from(params.keys()).some(key => !["email", "token"].includes(key)) ||
            params.getAll("email").length > 1 || params.getAll("token").length > 1) {
          return sendJson(response, 400, { error: "Email and a signed token are required." });
        }
        body.email = params.get("email");
        body.token = params.get("token");
      } else return sendJson(response, 415, { error: "Unsupported content type." });
      if (!validEmail(body.email)) {
        return sendJson(response, 400, { error: "Email and a signed token are required." });
      }
      const email = normalizeEmail(body.email);
      if (!validRecipientToken(request, email, "unsubscribe", body.token)) {
        return sendJson(response, 403, { error: "A valid recipient unsubscribe token is required." });
      }
      const suppression = readSuppression();
      if (!suppression.some(item => normalizeEmail(item.email) === email)) {
        suppression.push({ email, reason: "unsubscribe", timestamp: new Date().toISOString() });
        writeJson(suppressionFile, suppression);
      }
      if (isJson) return sendJson(response, 200, { success: true });
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(unsubscribeSuccessPage());
    } catch (error) {
      if (!error.statusCode) console.error("Unsubscribe failed: " + error.message);
      return sendJson(response, clientErrorStatus(error), {
        error: error.statusCode ? error.message : "Unsubscribe service unavailable."
      });
    }
  }
  if (pathname === "/api/preferences" && request.method === "GET") {
    if (Array.from(url.searchParams.keys()).some(key => !["email", "token"].includes(key)) ||
        url.searchParams.getAll("email").length > 1 || url.searchParams.getAll("token").length > 1) {
      return sendJson(response, 400, { error: "Email and a signed token are required." });
    }
    const email = normalizeEmail(url.searchParams.get("email"));
    if (!validRecipientToken(request, email, "preferences", url.searchParams.get("token"))) {
      return sendJson(response, 403, { error: "A valid recipient preferences token is required." });
    }
    try {
      const preferences = readPreferences();
      return sendJson(response, 200, {
        preferences: preferences[email] || { marketing: true, propertyUpdates: true }
      });
    } catch (error) {
      console.error(error.message);
      return sendJson(response, 500, { error: "Saved preferences unavailable" });
    }
  }
  if (pathname === "/api/preferences" && request.method === "POST") {
    try {
      if (!requireJsonContentType(request)) return sendJson(response, 415, { error: "Content-Type must be application/json." });
      const body = await readBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(key => !["email", "token", "marketing", "propertyUpdates"].includes(key)) ||
          typeof body.marketing !== "boolean" || typeof body.propertyUpdates !== "boolean") {
        return sendJson(response, 400, { error: "Both preference fields must be boolean values." });
      }
      const email = normalizeEmail(body.email);
      if (!validRecipientToken(request, email, "preferences", body.token)) {
        return sendJson(response, 403, { error: "A valid recipient preferences token is required." });
      }
      const preferences = readPreferences();
      const updatedPreference = {
        marketing: body.marketing !== false,
        propertyUpdates: body.propertyUpdates !== false,
        updatedAt: new Date().toISOString()
      };
      if (updatedPreference.marketing === false) {
        const suppression = readSuppression();
        if (!suppression.some(item => normalizeEmail(item.email) === email)) {
          suppression.push({ email, reason: "preference choice", timestamp: new Date().toISOString() });
          writeJson(suppressionFile, suppression);
        }
      }
      preferences[email] = updatedPreference;
      writeJson(preferenceFile, preferences);
      return sendJson(response, 200, { email, preferences: updatedPreference });
    } catch (error) {
      if (!error.statusCode) console.error("Preference update failed: " + error.message);
      return sendJson(response, clientErrorStatus(error), {
        error: error.statusCode ? error.message : "Saved preferences unavailable."
      });
    }
  }
  return sendJson(response, 404, { error: "Not found" });
}

// Managed hosting may probe HEAD /healthz or GET/HEAD / with an internal Host.
function sendHealth(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    return sendJson(response, 405, { error: "Method not allowed" });
  }
  // Do not report readiness if the deployment is missing its built pages.
  const ready = ["index.html", "campaign-builder.html", "redirect.html"].every(name => {
    try { return fs.statSync(path.join(siteRoot, name)).isFile(); }
    catch (error) { return false; }
  });
  if (!ready) console.error("Campaign health check failed: built site pages missing.");
  const body = JSON.stringify({ status: ready ? "ok" : "not-ready", service: "landstar-campaign" });
  response.writeHead(ready ? 200 : 503, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  return response.end(request.method === "HEAD" ? undefined : body);
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/healthz" || url.pathname === "/Healthz") return sendHealth(request, response);
  response.setHeader("Content-Security-Policy",
    "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; " +
    "form-action 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self' 'unsafe-inline'; connect-src 'self' https://login.microsoftonline.com; " +
    "frame-src 'self' https://login.microsoftonline.com");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader("Strict-Transport-Security", "max-age=31536000");
  const configuredOrigin = process.env.CAMPAIGN_PUBLIC_ORIGIN;
  if (configuredOrigin) {
    try {
      const expectedHost = new URL(configuredOrigin).host.toLowerCase();
      const receivedHost = String(request.headers.host || "").toLowerCase();
      if (expectedHost !== receivedHost) {
        const details = { expectedHost, receivedHost: receivedHost.slice(0, 250), method: request.method };
        // A bare root read on an unfamiliar host may be a platform health probe.
        // Only return non-sensitive readiness JSON: never serve the campaign UI,
        // recipient links, or APIs under an unauthorized hostname.
        if (request.url === "/" && (request.method === "GET" || request.method === "HEAD")) {
          console.info("Campaign root health probe (noncanonical host): " + JSON.stringify(details));
          return sendHealth(request, response);
        }
        console.warn("Campaign host rejected: " + JSON.stringify(details));
        return sendJson(response, 403, { error: "Request host is not authorized." });
      }
    } catch (error) {
      console.error("Invalid CAMPAIGN_PUBLIC_ORIGIN configuration.");
      return sendJson(response, 500, { error: "Campaign server configuration is invalid." });
    }
  }
  if (url.pathname.startsWith("/api/")) return handleApi(request, response, url.pathname, url);
  if (url.pathname === "/unsubscribe") {
    if (request.method !== "GET") {
      response.setHeader("Allow", "GET");
      return sendJson(response, 405, { error: "Method not allowed" });
    }
    const email = normalizeEmail(url.searchParams.get("email"));
    const unsubscribeToken = url.searchParams.get("token");
    const preferencesToken = url.searchParams.get("preferencesToken");
    if (!validRecipientToken(request, email, "unsubscribe", unsubscribeToken) ||
        !validRecipientToken(request, email, "preferences", preferencesToken)) {
      response.writeHead(403, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
      });
      response.end("<h1>Invalid or expired recipient link</h1>");
      return;
    }
    try {
      const suppression = readSuppression();
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(suppressionPage(email, suppression.some(item => item.email === email), unsubscribeToken, preferencesToken));
    } catch (error) {
      console.error(error.message);
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return response.end("Unsubscribe service unavailable");
    }
  }
  if (url.pathname === "/preferences.html") {
    if (request.method !== "GET") {
      response.setHeader("Allow", "GET");
      return sendJson(response, 405, { error: "Method not allowed" });
    }
    fs.readFile(path.join(siteRoot, "preferences.html"), (error, data) => {
      if (error) { response.writeHead(404); response.end("Not found"); return; }
    response.writeHead(200, {
      "Content-Type":"text/html; charset=utf-8",
      "Cache-Control":"no-store",
      "Referrer-Policy":"no-referrer",
      "X-Content-Type-Options":"nosniff"
    });
      response.end(data);
    });
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    return sendJson(response, 405, { error: "Method not allowed" });
  }
  let file = path.resolve(siteRoot, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
  if (!file.startsWith(siteRoot + path.sep)) { response.writeHead(403); response.end("Forbidden"); return; }
  fs.readFile(file, (error, data) => {
    if (error) { response.writeHead(404); response.end("Not found"); return; }
    const types = {
      ".html":"text/html; charset=utf-8",
      ".js":"application/javascript; charset=utf-8",
      ".css":"text/css; charset=utf-8",
      ".svg":"image/svg+xml",
      ".png":"image/png",
      ".jpg":"image/jpeg",
      ".jpeg":"image/jpeg",
      ".gif":"image/gif",
      ".webp":"image/webp",
      ".ico":"image/x-icon"
    };
    response.writeHead(200, {
      "Content-Type": (types[path.extname(file).toLowerCase()] || "application/octet-stream"),
      "Cache-Control": "no-cache"
    });
    response.end(request.method === "HEAD" ? undefined : data);
  });
});

const port = process.env.PORT ? Number(process.env.PORT) : 4173;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("PORT must be an integer between 0 and 65535.");
}
loadSenderAllowlist().then(() => {
  server.listen(port, "0.0.0.0", () => console.log("LAND-STAR campaign server listening on port " + server.address().port));
}).catch(error => {
  console.error("Campaign sender allowlist setup failed: " + error.message);
  process.exitCode = 1;
});

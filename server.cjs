const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

const root = __dirname;
const siteRoot = path.join(root, "site");
const dataDir = process.env.CAMPAIGN_DATA_DIR || path.join(root, "data");
const suppressionFile = path.join(dataDir, "suppression.json");
const suppressionInitializedFile = path.join(dataDir, ".suppression-initialized");
const preferenceFile = path.join(dataDir, "preferences.json");
let approvedSenderEmails = new Set();
const senderIdentityCache = new Map();
fs.mkdirSync(dataDir, { recursive: true });

async function loadSenderAllowlist() {
  const moduleUrl = pathToFileURL(path.join(root, "campaign-config.js")).href;
  const configModule = await import(moduleUrl);
  const configured = configModule.default && configModule.default.approvedSenderEmails;
  if (!Array.isArray(configured) || configured.length === 0 ||
      configured.some(email => typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) {
    throw new Error("campaign-config.js must define valid approvedSenderEmails.");
  }
  approvedSenderEmails = new Set(configured.map(email => email.trim().toLowerCase()));
}

function readSuppression() {
  let suppression;
  try {
    suppression = JSON.parse(fs.readFileSync(suppressionFile, "utf8"));
  } catch (error) {
    throw new Error("Could not read the centralized suppression list: " + error.message);
  }
  if (!Array.isArray(suppression) || suppression.some(item => !item || typeof item.email !== "string")) {
    throw new Error("The centralized suppression list has an invalid format.");
  }
  return suppression;
}
function readPreferences() {
  let preferences;
  try {
    preferences = JSON.parse(fs.readFileSync(preferenceFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error("Could not read saved preferences: " + error.message);
  }
  if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
    throw new Error("Saved preferences have an invalid format.");
  }
  return preferences;
}
function writeJson(file, value) {
  const temporary = file + "." + crypto.randomUUID() + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
  fs.renameSync(temporary, file);
}
function initializeSuppressionStore() {
  const initialized = fs.existsSync(suppressionInitializedFile);
  if (!fs.existsSync(suppressionFile)) {
    if (initialized) throw new Error("The centralized suppression list is missing; refusing to start.");
    writeJson(suppressionFile, []);
  }
  if (!initialized) fs.writeFileSync(suppressionInitializedFile, "initialized\n", { flag: "wx" });
  readSuppression();
}
initializeSuppressionStore();
function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}
function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(value));
}
function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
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
async function verifyApprovedSender(request) {
  const accessToken = bearerToken(request);
  if (!accessToken) return { error: { status: 401, message: "A Microsoft access token is required." } };

  const tokenHash = crypto.createHash("sha256").update(accessToken).digest("hex");
  const cached = senderIdentityCache.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) return { identity: cached.identity };

  let graphResponse;
  try {
    graphResponse = await fetch("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", {
      headers: { "Authorization": "Bearer " + accessToken }
    });
  } catch (error) {
    console.error("Could not verify Microsoft sender identity: " + error.message);
    return { error: { status: 502, message: "Microsoft sender identity could not be verified." } };
  }
  if (!graphResponse.ok) {
    return {
      error: {
        status: graphResponse.status === 401 ? 401 : 502,
        message: "Microsoft sender identity verification failed."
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
  if (!validEmail(userPrincipalName) || !approvedSenderEmails.has(userPrincipalName) ||
      (email && (!validEmail(email) || !approvedSenderEmails.has(email)))) {
    return { error: { status: 403, message: "Only explicitly approved sender mailboxes are permitted." } };
  }

  const identity = { userPrincipalName: userPrincipalName, email: email || userPrincipalName };
  if (senderIdentityCache.size >= 1000) senderIdentityCache.delete(senderIdentityCache.keys().next().value);
  senderIdentityCache.set(tokenHash, { identity: identity, expiresAt: Date.now() + 120000 });
  return { identity: identity };
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[ch]));
}
function suppressionPage(email, suppressed) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LAND-STAR email preferences</title></head><body style="font-family:Arial,sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#1d2b34"><h1>LAND-STAR email preferences</h1><p>${suppressed ? "This address has been removed from LAND-STAR marketing email." : "Address: " + escapeHtml(email)}</p><form method="post" action="/api/unsubscribe"><input type="hidden" name="email" value="${escapeHtml(email)}"><button type="submit">Unsubscribe</button></form><p><a href="/preferences.html?email=${encodeURIComponent(email)}">Manage preferences</a></p></body></html>`;
}

async function handleApi(request, response, pathname, url) {
  if (pathname === "/api/authorize-sender" && request.method === "POST") {
    const result = await verifyApprovedSender(request);
    if (result.error) return sendJson(response, result.error.status, { error: result.error.message });
    return sendJson(response, 200, result.identity);
  }
  if (pathname === "/api/send-mail" && request.method === "POST") {
    try {
      const body = await readBody(request, 4 * 1024 * 1024);
      const recipients = body && body.message && body.message.toRecipients;
      const recipientEmail = recipients && recipients.length === 1 &&
        recipients[0] && recipients[0].emailAddress && normalizeEmail(recipients[0].emailAddress.address);
      if (!body || !body.message || !Array.isArray(recipients) || recipients.length !== 1 ||
          !validEmail(recipientEmail) || body.saveToSentItems !== true) {
        return sendJson(response, 400, { error: "A single valid recipient and saveToSentItems=true are required." });
      }

      const sender = await verifyApprovedSender(request);
      if (sender.error) return sendJson(response, sender.error.status, { error: sender.error.message });
      let suppression;
      try {
        suppression = readSuppression();
      } catch (error) {
        console.error(error.message);
        return sendJson(response, 500, { error: "Suppression list unavailable; sending is blocked." });
      }
      if (suppression.some(item => item.email === recipientEmail)) {
        return sendJson(response, 409, { error: "Recipient is on the centralized suppression list." });
      }

      const accessToken = bearerToken(request);
      const graphResponse = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + accessToken,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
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
      return sendJson(response, error.statusCode || 502, {
        error: error.statusCode ? error.message : "Server-side campaign send failed."
      });
    }
  }
  if (pathname === "/api/suppression" && request.method === "GET") {
    const email = normalizeEmail(url.searchParams.get("email"));
    if (!validEmail(email)) return sendJson(response, 400, { error: "Valid email required" });
    try {
      const suppression = readSuppression();
      return sendJson(response, 200, { email, suppressed: suppression.some(item => item.email === email) });
    } catch (error) {
      console.error(error.message);
      return sendJson(response, 500, { error: "Suppression list unavailable" });
    }
  }
  if (pathname === "/api/suppression" && request.method === "POST") {
    try {
      const body = await readBody(request);
      const email = normalizeEmail(body.email);
      if (!validEmail(email)) return sendJson(response, 400, { error: "Valid email required" });
      const suppression = readSuppression();
      if (!suppression.some(item => item.email === email)) {
        suppression.push({ email, reason: String(body.reason || "recipient request").slice(0, 500), timestamp: new Date().toISOString() });
        writeJson(suppressionFile, suppression);
      }
      return sendJson(response, 200, { email, suppressed: true });
    } catch (error) {
      if (!error.statusCode) console.error(error.message);
      return sendJson(response, error.statusCode || 500, { error: error.message });
    }
  }
  if (pathname === "/api/unsubscribe" && request.method === "POST") {
    try {
      let body = {};
      const contentType = request.headers["content-type"] || "";
      if (contentType.includes("application/json")) body = await readBody(request);
      else {
        let raw = "";
        for await (const chunk of request) raw += chunk;
        if (raw.length > 100000) throw new Error("Request too large");
        const params = new URLSearchParams(raw);
        body.email = params.get("email");
      }
      const email = normalizeEmail(body.email);
      if (!validEmail(email)) return sendJson(response, 400, { error: "Valid email required" });
      const suppression = readSuppression();
      if (!suppression.some(item => item.email === email)) {
        suppression.push({ email, reason: "unsubscribe", timestamp: new Date().toISOString() });
        writeJson(suppressionFile, suppression);
      }
      if (contentType.includes("application/json")) return sendJson(response, 200, { email, suppressed: true });
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return response.end(suppressionPage(email, true));
    } catch (error) {
      if (!error.statusCode) console.error(error.message);
      return sendJson(response, error.statusCode || 500, { error: error.message });
    }
  }
  if (pathname === "/api/preferences" && request.method === "GET") {
    const email = normalizeEmail(url.searchParams.get("email"));
    if (!validEmail(email)) return sendJson(response, 400, { error: "Valid email required" });
    try {
      const preferences = readPreferences();
      return sendJson(response, 200, { email, preferences: preferences[email] || { marketing: true, propertyUpdates: true } });
    } catch (error) {
      console.error(error.message);
      return sendJson(response, 500, { error: "Saved preferences unavailable" });
    }
  }
  if (pathname === "/api/preferences" && request.method === "POST") {
    try {
      const body = await readBody(request);
      const email = normalizeEmail(body.email);
      if (!validEmail(email)) return sendJson(response, 400, { error: "Valid email required" });
      const preferences = readPreferences();
      const updatedPreference = {
        marketing: body.marketing !== false,
        propertyUpdates: body.propertyUpdates !== false,
        updatedAt: new Date().toISOString()
      };
      if (updatedPreference.marketing === false) {
        const suppression = readSuppression();
        if (!suppression.some(item => item.email === email)) {
          suppression.push({ email, reason: "preference choice", timestamp: new Date().toISOString() });
          writeJson(suppressionFile, suppression);
        }
      }
      preferences[email] = updatedPreference;
      writeJson(preferenceFile, preferences);
      return sendJson(response, 200, { email, preferences: updatedPreference });
    } catch (error) {
      if (!error.statusCode) console.error(error.message);
      return sendJson(response, error.statusCode || 500, { error: error.message });
    }
  }
  return sendJson(response, 404, { error: "Not found" });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname.startsWith("/api/")) return handleApi(request, response, url.pathname, url);
  if (url.pathname === "/unsubscribe") {
    const email = normalizeEmail(url.searchParams.get("email"));
    if (!validEmail(email)) {
      response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<h1>Invalid unsubscribe link</h1>");
      return;
    }
    try {
      const suppression = readSuppression();
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      return response.end(suppressionPage(email, suppression.some(item => item.email === email)));
    } catch (error) {
      console.error(error.message);
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return response.end("Unsubscribe service unavailable");
    }
  }
  if (url.pathname === "/preferences.html") {
    fs.readFile(path.join(root, "preferences.html"), (error, data) => {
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
  let file = path.resolve(siteRoot, "." + (url.pathname === "/" ? "/campaign-builder.html" : url.pathname));
  if (!file.startsWith(siteRoot + path.sep)) { response.writeHead(403); response.end("Forbidden"); return; }
  fs.readFile(file, (error, data) => {
    if (error) { response.writeHead(404); response.end("Not found"); return; }
    const types = { ".html":"text/html", ".js":"application/javascript", ".css":"text/css", ".svg":"image/svg+xml", ".png":"image/png", ".gif":"image/gif" };
    response.writeHead(200, { "Content-Type": (types[path.extname(file)] || "application/octet-stream"), "X-Content-Type-Options":"nosniff" });
    response.end(data);
  });
});

const port = Number(process.env.PORT || 4173);
loadSenderAllowlist().then(() => {
  server.listen(port, () => console.log("LAND-STAR campaign server listening on port " + server.address().port));
}).catch(error => {
  console.error("Campaign sender allowlist setup failed: " + error.message);
  process.exitCode = 1;
});

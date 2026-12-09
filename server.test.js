import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkRecipientSuppression, verifyCampaignDestinations } from "./campaign-delivery.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { resolveCampaignDataDir } = require("./campaign-storage.cjs");

test("production storage defaults to the persistent mount and administrator configuration remains required", function () {
  assert.equal(resolveCampaignDataDir({ NODE_ENV: "production" }, root), "/private/campaign-data");
  assert.equal(
    resolveCampaignDataDir({ NODE_ENV: "production", CAMPAIGN_DATA_DIR: "/mnt/campaign-data" }, root),
    "/mnt/campaign-data"
  );
  assert.equal(resolveCampaignDataDir({ NODE_ENV: "test" }, root), path.join(root, "data"));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "landstar-production-config-"));
  try {
    const missingAdministrators = spawnSync(process.execPath, [path.join(root, "server.cjs")], {
      cwd: root,
      env: Object.assign({}, process.env, {
        NODE_ENV: "production",
        PORT: "0",
        CAMPAIGN_DATA_DIR: dataDir,
        CAMPAIGN_PUBLIC_ORIGIN: "https://campaign.land-star.us",
        CAMPAIGN_ADMIN_EMAILS: ""
      }),
      encoding: "utf8"
    });
    assert.notEqual(missingAdministrators.status, 0);
    assert.match(missingAdministrators.stderr, /CAMPAIGN_ADMIN_EMAILS must be configured in production/i);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("health checks support managed-host root probes without authorizing protected routes", async function (t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "landstar-health-check-"));
  const child = spawn(process.execPath, [path.join(root, "server.cjs")], {
    cwd: root,
    env: Object.assign({}, process.env, {
      NODE_ENV: "test",
      PORT: "0",
      CAMPAIGN_DATA_DIR: dataDir,
      CAMPAIGN_PUBLIC_ORIGIN: "https://campaign.land-star.us"
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });

  t.after(async function () {
    if (child.exitCode == null && child.signalCode == null) {
      await new Promise(resolve => {
        child.once("exit", resolve);
        if (!child.kill()) resolve();
      });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Health-check server did not start. " + stderr)), 5000);
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error("Health-check server exited with code " + code + ". " + stderr));
    });
    child.stdout.on("data", function onData() {
      const match = stdout.match(/listening on port (\d+)/);
      if (!match) return;
      child.stdout.removeListener("data", onData);
      clearTimeout(timer);
      resolve("http://127.0.0.1:" + match[1]);
    });
  });

  function request(pathname, method, host = "internal-health-monitor", headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(baseUrl + pathname, {
        method,
        headers: { ...headers, Host: host }
      }, response => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", chunk => { body += chunk; });
        response.on("end", () => resolve({ response, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  const health = await request("/healthz", "GET");
  assert.equal(health.response.statusCode, 200);
  assert.equal(health.response.headers["cache-control"], "no-store");
  assert.equal(health.response.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(JSON.parse(health.body), {
    status: "ok",
    service: "landstar-campaign"
  });

  const unsupportedMethod = await request("/healthz", "POST");
  assert.equal(unsupportedMethod.response.statusCode, 405);
  assert.equal(unsupportedMethod.response.headers.allow, "GET, HEAD");
  assert.deepEqual(JSON.parse(unsupportedMethod.body), { error: "Method not allowed" });

  const rootProbe = await request("/", "GET");
  assert.equal(rootProbe.response.statusCode, 200);
  assert.deepEqual(JSON.parse(rootProbe.body), JSON.parse(health.body));
  assert.equal(rootProbe.response.headers["cache-control"], "no-store");

  const historicalPath = await request("/Healthz", "GET");
  assert.equal(historicalPath.response.statusCode, 200);
  assert.deepEqual(JSON.parse(historicalPath.body), JSON.parse(health.body));

  for (const route of ["/", "/healthz", "/Healthz"]) {
    const head = await request(route, "HEAD");
    assert.equal(head.response.statusCode, 200);
    assert.equal(head.body, "");
  }

  const canonicalRoot = await request("/", "GET", "campaign.land-star.us");
  assert.equal(canonicalRoot.response.statusCode, 200);
  assert.match(canonicalRoot.response.headers["content-type"], /text\/html/);
  assert.match(canonicalRoot.body, /campaign-builder\.html/);

  for (const [route, method] of [
    ["/?probe=1", "GET"], ["/", "POST"], ["/campaign-builder.html", "GET"],
    ["/api/authorize-sender", "POST"], ["/unsubscribe", "GET"],
    ["/preferences.html", "GET"]
  ]) {
    const unauthorizedHost = await request(route, method, "internal-health-monitor", {
      "X-Forwarded-Host": "campaign.land-star.us"
    });
    assert.equal(unauthorizedHost.response.statusCode, 403, method + " " + route);
    assert.deepEqual(JSON.parse(unauthorizedHost.body), { error: "Request host is not authorized." });
  }
});

test("server refuses to regenerate a missing recipient-token signing key", function () {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "landstar-token-key-"));
  try {
    fs.writeFileSync(path.join(dataDir, "suppression.json"), "[]", "utf8");
    fs.writeFileSync(path.join(dataDir, ".suppression-initialized"), "initialized\n", "utf8");
    fs.writeFileSync(path.join(dataDir, ".recipient-token-secret-initialized"), "initialized\n", "utf8");
    const result = spawnSync(process.execPath, [path.join(root, "server.cjs")], {
      cwd: root,
      env: Object.assign({}, process.env, {
        NODE_ENV: "test",
        PORT: "0",
        CAMPAIGN_DATA_DIR: dataDir,
        CAMPAIGN_ADMIN_EMAILS: "assistant3@land-star.us"
      }),
      encoding: "utf8"
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /recipient token signing key is missing/i);
    assert.equal(fs.existsSync(path.join(dataDir, ".recipient-token-secret")), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("server validates approved senders, proxies sends, and handles suppression", async function (t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "landstar-campaign-"));
  const graphFetchStub = path.join(dataDir, "graph-fetch-stub.cjs");
  fs.writeFileSync(graphFetchStub, `
const users = {
  "approved-assistant3": { mail: "assistant3@land-star.us", userPrincipalName: "assistant3@land-star.us" },
  "approved-shabeer": { mail: "shabeer@land-star.us", userPrincipalName: "shabeer@land-star.us" },
  "approved-assistant4": { mail: "assistant4@land-star.us", userPrincipalName: "assistant4@land-star.us" },
  "campaign-admin": { mail: "admin@example.test", userPrincipalName: "admin@example.test" },
  "unapproved-sender": { mail: "other@land-star.us", userPrincipalName: "other@land-star.us" },
  "unapproved-mail": { mail: "other@land-star.us", userPrincipalName: "assistant3@land-star.us" }
};
global.fetch = async function (url, options) {
  if (String(url).startsWith("https://graph.microsoft.com/v1.0/me?")) {
    const token = String(options.headers.Authorization || "").replace(/^Bearer /i, "");
    const user = users[token];
    return new Response(user ? JSON.stringify(user) : "Unauthorized", {
      status: user ? 200 : 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (String(url) === "https://graph.microsoft.com/v1.0/me/sendMail") {
    return new Response(null, { status: 202 });
  }
  throw new Error("Unexpected Graph request: " + url);
};
`);
  const child = spawn(process.execPath, ["--require", graphFetchStub, path.join(root, "app.js")], {
    cwd: root,
    env: Object.assign({}, process.env, {
      NODE_ENV: "test",
      PORT: "0",
      CAMPAIGN_DATA_DIR: dataDir,
      CAMPAIGN_ADMIN_EMAILS: "admin@example.test"
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });

  async function stopServer() {
    if (child.exitCode == null && child.signalCode == null) {
      await new Promise(resolve => {
        child.once("exit", resolve);
        if (!child.kill()) resolve();
      });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  t.after(stopServer);

  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Campaign server did not start. " + stderr)), 5000);
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error("Campaign server exited with code " + code + ". " + stderr));
    });
    child.stdout.on("data", function onData() {
      const match = stdout.match(/listening on port (\d+)/);
      if (!match) return;
      child.stdout.removeListener("data", onData);
      clearTimeout(timer);
      resolve("http://127.0.0.1:" + match[1]);
    });
  });
  async function request(url, options) {
    try {
      return await fetch(url, options);
    } catch (error) {
      throw new Error("Request failed for " + url + ". stdout: " + stdout + " stderr: " + stderr + " cause: " + error.message);
    }
  }

  const homePage = await request(baseUrl + "/");
  assert.equal(homePage.status, 200);
  const homeHtml = await homePage.text();
  assert.match(homeHtml, /campaign-builder\.html/);
  const campaignPage = await request(baseUrl + "/campaign-builder.html");
  assert.equal(campaignPage.status, 200);
  const campaignHtml = await campaignPage.text();
  assert.match(campaignHtml, /id="campaign-form"/);
  const scriptAsset = campaignHtml.match(/src="\.\.\/assets\/([^"]+\.js)"|src="\.\/assets\/([^"]+\.js)"/);
  assert.ok(scriptAsset);
  const scriptName = scriptAsset[1] || scriptAsset[2];
  const appScript = await request(baseUrl + "/assets/" + scriptName);
  assert.equal(appScript.status, 200);
  const logoName = fs.readdirSync(path.join(root, "site", "assets")).find(name => /^Logo.*\.svg$/i.test(name));
  assert.ok(logoName);
  const logoAsset = await request(baseUrl + "/assets/" + logoName);
  assert.equal(logoAsset.status, 200);
  assert.equal(logoAsset.headers.get("content-type"), "image/svg+xml");
  const iabsPage = await request(baseUrl + "/iabs.html");
  assert.equal(iabsPage.status, 200);
  assert.match(await iabsPage.text(), /iabs-information\.jpg/);
  const builtPreferencesPage = await request(baseUrl + "/preferences.html");
  assert.equal(builtPreferencesPage.status, 200);
  assert.equal(builtPreferencesPage.headers.get("cache-control"), "no-store");
  assert.match(await builtPreferencesPage.text(), /preferences-form/);
  const iabsImage = await request(baseUrl + "/iabs-information.jpg");
  assert.equal(iabsImage.status, 200);
  assert.equal(iabsImage.headers.get("content-type"), "image/jpeg");
  assert.equal((await request(baseUrl + "/data/suppression.json")).status, 404);

  const authUrl = baseUrl + "/api/authorize-sender";
  const authWithoutToken = await request(authUrl, { method: "POST" });
  assert.equal(authWithoutToken.status, 401);
  const unapprovedAuth = await request(authUrl, {
    method: "POST",
    headers: { Authorization: "Bearer unapproved-sender" }
  });
  assert.equal(unapprovedAuth.status, 403);
  const mismatchedMailAuth = await request(authUrl, {
    method: "POST",
    headers: { Authorization: "Bearer unapproved-mail" }
  });
  assert.equal(mismatchedMailAuth.status, 403);
  const approvedAuth = await request(authUrl, {
    method: "POST",
    headers: { Authorization: "Bearer approved-assistant4" }
  });
  assert.equal(approvedAuth.status, 200);
  assert.equal(approvedAuth.headers.get("content-security-policy").includes("frame-ancestors 'none'"), true);
  assert.equal(approvedAuth.headers.get("x-content-type-options"), "nosniff");
  assert.equal(approvedAuth.headers.get("x-frame-options"), "DENY");
  assert.equal(approvedAuth.headers.get("referrer-policy"), "no-referrer");
  assert.equal(fs.existsSync(path.join(dataDir, "preferences.json")), true);
  assert.deepEqual(await approvedAuth.json(), {
    userPrincipalName: "assistant4@land-star.us",
    email: "assistant4@land-star.us"
  });
  const approvedShabeer = await request(authUrl, {
    method: "POST",
    headers: { Authorization: "Bearer approved-shabeer" }
  });
  assert.equal(approvedShabeer.status, 200);

  const tokenWithoutSender = await request(baseUrl + "/api/recipient-tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emails: ["lead+unsubscribe@example.test"] })
  });
  assert.equal(tokenWithoutSender.status, 401);
  const tokenUnapprovedSender = await request(baseUrl + "/api/recipient-tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer unapproved-sender" },
    body: JSON.stringify({ emails: ["lead+unsubscribe@example.test"] })
  });
  assert.equal(tokenUnapprovedSender.status, 403);
  const issueTokens = async function (emails) {
    const response = await request(baseUrl + "/api/recipient-tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer approved-assistant3" },
      body: JSON.stringify({ emails: emails })
    });
    assert.equal(response.status, 200);
    return (await response.json()).links;
  };
  const email = "lead+unsubscribe@example.test";
  const recipientTokens = (await issueTokens([email]))[0];
  assert.equal(recipientTokens.email, email);
  assert.ok(recipientTokens.unsubscribeToken);
  assert.ok(recipientTokens.preferencesToken);
  const tokenPayload = JSON.parse(Buffer.from(recipientTokens.preferencesToken.split(".")[0], "base64url").toString("utf8"));
  assert.equal(tokenPayload.email, email);
  assert.equal(tokenPayload.purpose, "preferences");
  assert.ok(Number.isInteger(tokenPayload.iat));
  assert.ok(tokenPayload.exp > tokenPayload.iat);
  assert.equal(tokenPayload.exp, tokenPayload.iat + 90 * 24 * 60 * 60);
  assert.match(tokenPayload.nonce, /^[A-Za-z0-9_-]{43}$/);
  const signingSecret = Buffer.from(fs.readFileSync(path.join(dataDir, ".recipient-token-secret"), "utf8").trim(), "hex");
  const signRecipientToken = function (tokenEmail, purpose, issuedAt, expiresAt) {
    const payload = {
      v: 1,
      email: tokenEmail,
      purpose: purpose,
      host: new URL(baseUrl).host,
      iat: issuedAt,
      exp: expiresAt,
      nonce: crypto.randomBytes(32).toString("base64url")
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = crypto.createHmac("sha256", signingSecret).update(encoded).digest("base64url");
    return encoded + "." + signature;
  };

  const sendBody = {
    message: {
      subject: "Controlled test",
      body: { contentType: "HTML", content: "<p>Test</p>" },
      toRecipients: [{ emailAddress: { address: "graph-send@example.test" } }],
      attachments: []
    },
    saveToSentItems: true
  };
  const unapprovedSend = await request(baseUrl + "/api/send-mail", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer unapproved-sender" },
    body: JSON.stringify(sendBody)
  });
  assert.equal(unapprovedSend.status, 403);
  const approvedSend = await request(baseUrl + "/api/send-mail", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer approved-assistant3" },
    body: JSON.stringify(sendBody)
  });
  assert.equal(approvedSend.status, 202);
  assert.equal(approvedSend.headers.get("x-landstar-verified-sender"), "assistant3@land-star.us");
  const auditAfterSend = fs.readFileSync(path.join(dataDir, "campaign-audit.jsonl"), "utf8");
  assert.match(auditAfterSend, /"event":"send_attempt"/);
  assert.match(auditAfterSend, /"event":"graph_response"/);
  assert.match(auditAfterSend, /"sender":"assistant3@land-star.us"/);
  assert.doesNotMatch(auditAfterSend, /graph-send@example\.test|approved-assistant3|Bearer /);

  const unauthenticatedSuppression = await request(baseUrl + "/api/suppression", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "graph-send@example.test" })
  });
  assert.equal(unauthenticatedSuppression.status, 401);
  const unapprovedSuppression = await request(baseUrl + "/api/suppression", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer unapproved-sender" },
    body: JSON.stringify({ email: "graph-send@example.test" })
  });
  assert.equal(unapprovedSuppression.status, 403);
  const approvedNonAdminSuppression = await request(baseUrl + "/api/suppression", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer approved-assistant4" },
    body: JSON.stringify({ email: "graph-send@example.test", reason: "administrative test" })
  });
  assert.equal(approvedNonAdminSuppression.status, 403);
  const crossOriginSuppression = await request(baseUrl + "/api/suppression", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer campaign-admin",
      Origin: "https://attacker.example"
    },
    body: JSON.stringify({ email: "graph-send@example.test", reason: "administrative test" })
  });
  assert.equal(crossOriginSuppression.status, 403);
  const addSuppression = await request(baseUrl + "/api/suppression", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer campaign-admin" },
    body: JSON.stringify({ email: "Graph-Send@Example.TEST", reason: "administrative test" })
  });
  assert.equal(addSuppression.status, 200);
  const storedAdminSuppression = JSON.parse(fs.readFileSync(path.join(dataDir, "suppression.json"), "utf8"));
  assert.equal(storedAdminSuppression[0].addedBy, "admin@example.test");
  assert.equal(storedAdminSuppression[0].email, "graph-send@example.test");
  const duplicateSuppression = await request(baseUrl + "/api/suppression", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer campaign-admin" },
    body: JSON.stringify({ email: "GRAPH-SEND@EXAMPLE.TEST", reason: "duplicate test" })
  });
  assert.equal(duplicateSuppression.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "suppression.json"), "utf8")).length, 1);
  const suppressedSend = await request(baseUrl + "/api/send-mail", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer approved-assistant3" },
    body: JSON.stringify(sendBody)
  });
  assert.equal(suppressedSend.status, 409);

  const unauthenticatedSuppressionRead = await request(
    baseUrl + "/api/suppression?email=" + encodeURIComponent(email)
  );
  assert.equal(unauthenticatedSuppressionRead.status, 401);
  assert.equal(await verifyCampaignDestinations(
    baseUrl + "/unsubscribe",
    baseUrl + "/preferences.html",
    email,
    baseUrl,
    recipientTokens,
    (url, options) => fetch(url, options)
  ), true);
  const invalidLinkResponse = await request(baseUrl + "/unsubscribe?email=" + encodeURIComponent(email));
  assert.equal(invalidLinkResponse.status, 403);
  const tamperedLinkResponse = await request(
    baseUrl + "/unsubscribe?email=" + encodeURIComponent("other@example.test") +
    "&token=" + encodeURIComponent(recipientTokens.unsubscribeToken) +
    "&preferencesToken=" + encodeURIComponent(recipientTokens.preferencesToken)
  );
  assert.equal(tamperedLinkResponse.status, 403);
  const linkResponse = await request(
    baseUrl + "/unsubscribe?email=" + encodeURIComponent(email) +
    "&token=" + encodeURIComponent(recipientTokens.unsubscribeToken) +
    "&preferencesToken=" + encodeURIComponent(recipientTokens.preferencesToken)
  );
  assert.equal(linkResponse.status, 200);
  assert.match(await linkResponse.text(), /action="\/api\/unsubscribe"/);

  const unsubscribeWithoutToken = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email })
  });
  assert.equal(unsubscribeWithoutToken.status, 403);
  const signatureSeparator = recipientTokens.unsubscribeToken.indexOf(".");
  const tamperedSignatureToken = recipientTokens.unsubscribeToken.slice(0, signatureSeparator + 1) +
    (recipientTokens.unsubscribeToken[signatureSeparator + 1] === "A" ? "B" : "A") +
    recipientTokens.unsubscribeToken.slice(signatureSeparator + 2);
  const unsubscribeWithTamperedToken = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email, token: tamperedSignatureToken })
  });
  assert.equal(unsubscribeWithTamperedToken.status, 403);
  const unsubscribeWithWrongPurposeToken = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email, token: recipientTokens.preferencesToken })
  });
  assert.equal(unsubscribeWithWrongPurposeToken.status, 403);
  const unsubscribeResponse = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email, token: recipientTokens.unsubscribeToken })
  });
  assert.equal(unsubscribeResponse.status, 200);
  assert.match(await unsubscribeResponse.text(), /removed from LAND-STAR marketing email/);

  const suppressionResponse = await request(baseUrl + "/api/suppression?email=" + encodeURIComponent(email), {
    headers: { Authorization: "Bearer approved-assistant3" }
  });
  assert.equal(suppressionResponse.status, 200);
  assert.deepEqual(await suppressionResponse.json(), { email: email, suppressed: true });
  assert.equal(await checkRecipientSuppression(
    email, "approved-assistant3", (url, options) => fetch(baseUrl + url, options)
  ), true);

  const repeatedUnsubscribe = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email, token: recipientTokens.unsubscribeToken })
  });
  await repeatedUnsubscribe.text();
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "suppression.json"), "utf8"));
  assert.equal(stored.length, 2);
  assert.ok(stored.some(item => item.email === email));
  assert.ok(stored.every(item => Date.parse(item.timestamp) <= Date.now()));

  const preferencesPage = await request(
    baseUrl + "/preferences.html?email=" + encodeURIComponent(email) +
    "&token=" + encodeURIComponent(recipientTokens.preferencesToken)
  );
  assert.equal(preferencesPage.status, 200);
  assert.equal(preferencesPage.headers.get("cache-control"), "no-store");
  assert.match(await preferencesPage.text(), /preferences-form/);

  const preferenceEmail = "preference-only@example.test";
  const preferenceToken = (await issueTokens([preferenceEmail]))[0].preferencesToken;
  const unauthenticatedPreferencesRead = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail)
  );
  assert.equal(unauthenticatedPreferencesRead.status, 403);
  const wrongPurposePreferencesRead = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(email) +
    "&token=" + encodeURIComponent(recipientTokens.unsubscribeToken)
  );
  assert.equal(wrongPurposePreferencesRead.status, 403);
  const wrongHostRequest = new URL(baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail) +
    "&token=" + encodeURIComponent(preferenceToken));
  const wrongHostResponse = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: wrongHostRequest.port,
      path: wrongHostRequest.pathname + wrongHostRequest.search,
      headers: { Host: "other.example.test" }
    }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(wrongHostResponse, 403);
  const tamperedPreferencesRead = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(email) +
    "&token=" + encodeURIComponent(preferenceToken)
  );
  assert.equal(tamperedPreferencesRead.status, 403);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiredPreferenceToken = signRecipientToken(
    preferenceEmail, "preferences", nowSeconds - 60, nowSeconds - 1
  );
  const expiredPreferencesRead = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail) +
    "&token=" + encodeURIComponent(expiredPreferenceToken)
  );
  assert.equal(expiredPreferencesRead.status, 403);
  const expiredUnsubscribeToken = signRecipientToken(
    email, "unsubscribe", nowSeconds - 60, nowSeconds - 1
  );
  const expiredUnsubscribe = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email, token: expiredUnsubscribeToken })
  });
  assert.equal(expiredUnsubscribe.status, 403);
  const expiredUnsubscribePage = await request(
    baseUrl + "/unsubscribe?email=" + encodeURIComponent(email) +
    "&token=" + encodeURIComponent(expiredUnsubscribeToken) +
    "&preferencesToken=" + encodeURIComponent(recipientTokens.preferencesToken)
  );
  assert.equal(expiredUnsubscribePage.status, 403);
  const overlongPreferencesToken = signRecipientToken(
    preferenceEmail, "preferences", nowSeconds, nowSeconds + 91 * 24 * 60 * 60
  );
  const overlongPreferencesRead = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail) +
    "&token=" + encodeURIComponent(overlongPreferencesToken)
  );
  assert.equal(overlongPreferencesRead.status, 403);
  const wrongRecipientToken = signRecipientToken(
    "other@example.test", "preferences", nowSeconds, nowSeconds + 3600
  );
  const wrongRecipientPreferencesRead = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail) +
    "&token=" + encodeURIComponent(wrongRecipientToken)
  );
  assert.equal(wrongRecipientPreferencesRead.status, 403);
  const unauthenticatedPreferenceUpdate = await request(baseUrl + "/api/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: preferenceEmail, marketing: false, propertyUpdates: true })
  });
  assert.equal(unauthenticatedPreferenceUpdate.status, 403);
  const tamperedPreferenceUpdate = await request(baseUrl + "/api/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: email,
      token: preferenceToken,
      marketing: false,
      propertyUpdates: false
    })
  });
  assert.equal(tamperedPreferenceUpdate.status, 403);
  const savePreference = await request(baseUrl + "/api/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: preferenceEmail, token: preferenceToken, marketing: false, propertyUpdates: true })
  });
  assert.equal(savePreference.status, 200, await savePreference.clone().text());
  const savedPreference = (await savePreference.json()).preferences;
  assert.equal(savedPreference.marketing, false);
  assert.equal(savedPreference.propertyUpdates, true);
  assert.ok(Date.parse(savedPreference.updatedAt) <= Date.now());
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "preferences.json"), "utf8"))[preferenceEmail].marketing, false);
  const invalidPreference = await request(baseUrl + "/api/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: preferenceEmail,
      token: preferenceToken,
      marketing: "false",
      propertyUpdates: true
    })
  });
  assert.equal(invalidPreference.status, 400);
  const loadPreference = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail) +
    "&token=" + encodeURIComponent(preferenceToken)
  );
  assert.equal(loadPreference.status, 200);
  assert.equal((await loadPreference.json()).preferences.marketing, false);
  const storedPreferences = fs.readFileSync(path.join(dataDir, "preferences.json"), "utf8");
  fs.writeFileSync(path.join(dataDir, "preferences.json"), "{invalid", "utf8");
  const corruptedPreferences = await request(
    baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail) +
    "&token=" + encodeURIComponent(preferenceToken)
  );
  assert.equal(corruptedPreferences.status, 500);
  assert.deepEqual(await corruptedPreferences.json(), { error: "Saved preferences unavailable" });
  fs.writeFileSync(path.join(dataDir, "preferences.json"), storedPreferences, "utf8");
  assert.equal(await checkRecipientSuppression(
    preferenceEmail, "approved-assistant3", (url, options) => fetch(baseUrl + url, options)
  ), true);

  fs.writeFileSync(path.join(dataDir, "suppression.json"), "{invalid", "utf8");
  const unavailableResponse = await request(baseUrl + "/api/suppression?email=" + encodeURIComponent(email), {
    headers: { Authorization: "Bearer approved-assistant3" }
  });
  assert.equal(unavailableResponse.status, 500);
  assert.deepEqual(await unavailableResponse.json(), { error: "Suppression list unavailable" });

  fs.unlinkSync(path.join(dataDir, "suppression.json"));
  const missingResponse = await request(baseUrl + "/api/suppression?email=" + encodeURIComponent(email), {
    headers: { Authorization: "Bearer approved-assistant3" }
  });
  assert.equal(missingResponse.status, 500);
  const restart = spawnSync(process.execPath, [path.join(root, "server.cjs")], {
    cwd: root,
    env: Object.assign({}, process.env, {
      NODE_ENV: "test",
      PORT: "0",
      CAMPAIGN_DATA_DIR: dataDir,
      CAMPAIGN_ADMIN_EMAILS: "assistant3@land-star.us"
    }),
    encoding: "utf8"
  });
  assert.notEqual(restart.status, 0);
  assert.match(restart.stderr, /suppression list is missing; refusing to start/i);

  const unsupportedMethod = await request(baseUrl + "/api/unsubscribe", { method: "GET" });
  assert.equal(unsupportedMethod.status, 405);
  let rateLimitResponse;
  for (let i = 0; i < 26; i++) {
    rateLimitResponse = await request(authUrl, { method: "POST" });
  }
  assert.equal(rateLimitResponse.status, 429);
  assert.ok(Number(rateLimitResponse.headers.get("retry-after")) > 0);
});

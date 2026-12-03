import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkRecipientSuppression, verifyCampaignDestinations } from "./campaign-delivery.js";

const root = path.dirname(fileURLToPath(import.meta.url));

test("server validates approved senders, proxies sends, and handles suppression", async function (t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "landstar-campaign-"));
  const graphFetchStub = path.join(dataDir, "graph-fetch-stub.cjs");
  fs.writeFileSync(graphFetchStub, `
const users = {
  "approved-assistant3": { mail: "assistant3@land-star.us", userPrincipalName: "assistant3@land-star.us" },
  "approved-shabeer": { mail: "shabeer@land-star.us", userPrincipalName: "shabeer@land-star.us" },
  "approved-assistant4": { mail: "assistant4@land-star.us", userPrincipalName: "assistant4@land-star.us" },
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
  const child = spawn(process.execPath, ["--require", graphFetchStub, path.join(root, "server.cjs")], {
    cwd: root,
    env: Object.assign({}, process.env, { PORT: "0", CAMPAIGN_DATA_DIR: dataDir }),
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
  assert.deepEqual(await approvedAuth.json(), {
    userPrincipalName: "assistant4@land-star.us",
    email: "assistant4@land-star.us"
  });
  const approvedShabeer = await request(authUrl, {
    method: "POST",
    headers: { Authorization: "Bearer approved-shabeer" }
  });
  assert.equal(approvedShabeer.status, 200);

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

  const addSuppression = await request(baseUrl + "/api/suppression", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "graph-send@example.test" })
  });
  assert.equal(addSuppression.status, 200);
  const suppressedSend = await request(baseUrl + "/api/send-mail", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer approved-assistant3" },
    body: JSON.stringify(sendBody)
  });
  assert.equal(suppressedSend.status, 409);

  const email = "lead+unsubscribe@example.test";
  assert.equal(await verifyCampaignDestinations(
    baseUrl + "/unsubscribe",
    baseUrl + "/preferences.html",
    email,
    baseUrl,
    (url, options) => fetch(url, options)
  ), true);
  const linkResponse = await request(baseUrl + "/unsubscribe?email=" + encodeURIComponent(email));
  assert.equal(linkResponse.status, 200);
  assert.match(await linkResponse.text(), /action="\/api\/unsubscribe"/);

  const unsubscribeResponse = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email })
  });
  assert.equal(unsubscribeResponse.status, 200);
  assert.match(await unsubscribeResponse.text(), /removed from LAND-STAR marketing email/);

  const suppressionResponse = await request(baseUrl + "/api/suppression?email=" + encodeURIComponent(email));
  assert.equal(suppressionResponse.status, 200);
  assert.deepEqual(await suppressionResponse.json(), { email: email, suppressed: true });
  assert.equal(await checkRecipientSuppression(email, (url, options) => fetch(baseUrl + url, options)), true);

  const repeatedUnsubscribe = await request(baseUrl + "/api/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: email })
  });
  await repeatedUnsubscribe.text();
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "suppression.json"), "utf8"));
  assert.equal(stored.length, 2);
  assert.ok(stored.some(item => item.email === email));
  assert.ok(stored.every(item => Date.parse(item.timestamp) <= Date.now()));

  const preferencesPage = await request(baseUrl + "/preferences.html?email=" + encodeURIComponent(email));
  assert.equal(preferencesPage.status, 200);
  assert.equal(preferencesPage.headers.get("cache-control"), "no-store");
  assert.match(await preferencesPage.text(), /preferences-form/);

  const preferenceEmail = "preference-only@example.test";
  const savePreference = await request(baseUrl + "/api/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: preferenceEmail, marketing: false, propertyUpdates: true })
  });
  assert.equal(savePreference.status, 200, await savePreference.clone().text());
  const savedPreference = (await savePreference.json()).preferences;
  assert.equal(savedPreference.marketing, false);
  assert.equal(savedPreference.propertyUpdates, true);
  assert.ok(Date.parse(savedPreference.updatedAt) <= Date.now());
  const loadPreference = await request(baseUrl + "/api/preferences?email=" + encodeURIComponent(preferenceEmail));
  assert.equal(loadPreference.status, 200);
  assert.equal((await loadPreference.json()).preferences.marketing, false);
  assert.equal(await checkRecipientSuppression(preferenceEmail, (url, options) => fetch(baseUrl + url, options)), true);

  fs.writeFileSync(path.join(dataDir, "suppression.json"), "{invalid", "utf8");
  const unavailableResponse = await request(baseUrl + "/api/suppression?email=" + encodeURIComponent(email));
  assert.equal(unavailableResponse.status, 500);
  assert.deepEqual(await unavailableResponse.json(), { error: "Suppression list unavailable" });

  fs.unlinkSync(path.join(dataDir, "suppression.json"));
  const missingResponse = await request(baseUrl + "/api/suppression?email=" + encodeURIComponent(email));
  assert.equal(missingResponse.status, 500);
  const restart = spawnSync(process.execPath, [path.join(root, "server.cjs")], {
    cwd: root,
    env: Object.assign({}, process.env, { PORT: "0", CAMPAIGN_DATA_DIR: dataDir }),
    encoding: "utf8"
  });
  assert.notEqual(restart.status, 0);
  assert.match(restart.stderr, /suppression list is missing; refusing to start/i);
});

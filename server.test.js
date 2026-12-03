import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkRecipientSuppression, verifyCampaignDestinations } from "./campaign-delivery.js";

const root = path.dirname(fileURLToPath(import.meta.url));

test("unsubscribe submission updates the shared suppression list and reads fail closed", async function (t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "landstar-campaign-"));
  const child = spawn(process.execPath, [path.join(root, "server.cjs")], {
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
  assert.equal(stored.length, 1);
  assert.equal(stored[0].email, email);
  assert.ok(Date.parse(stored[0].timestamp) <= Date.now());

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
  assert.equal(savePreference.status, 200);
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

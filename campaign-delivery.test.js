import assert from "node:assert/strict";
import test from "node:test";
import {
  checkRecipientSuppression,
  createPreferencesUrl,
  createUnsubscribeUrl,
  requestRecipientTokens,
  sendGraphMessage,
  shouldSkipRecipient,
  validateCampaignDestinationUrl,
  verifyCampaignDestinations
} from "./campaign-delivery.js";

const recipientTokens = {
  unsubscribeToken: "signed-unsubscribe-token",
  preferencesToken: "signed-preferences-token"
};

function makeResponse(status, options) {
  options = options || {};
  return {
    status: status,
    headers: {
      get: function (name) {
        if (name.toLowerCase() === "retry-after") return options.retryAfter || null;
        if (name.toLowerCase() === "x-landstar-verified-sender") return options.senderEmail || null;
        return null;
      }
    },
    text: async function () { return options.body || ""; }
  };
}

function makeRecord(status) {
  return {
    sendingStatus: status || "Sending",
    attemptCount: 0,
    lastAttemptTimestamp: null,
    graphResponseStatus: null,
    errorMessage: ""
  };
}

function sendOptions(record, fetchImpl, extras) {
  return Object.assign({
    recipientEmail: "recipient@example.test",
    requestBody: "{\"message\":{}}",
    token: { accessToken: "test-token" },
    getAccessToken: async function () { return { accessToken: "refreshed-token" }; },
    record: record,
    persist: function () {},
    fetchImpl: fetchImpl,
    sleepImpl: async function () {}
  }, extras || {});
}

test("suppression check accepts only a matching, well-formed successful response", async function () {
  var requestedUrl;
  var suppressed = await checkRecipientSuppression("Recipient@Example.test", "sender-token", async function (url, options) {
    requestedUrl = url;
    assert.equal(options.headers.Authorization, "Bearer sender-token");
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { email: "recipient@example.test", suppressed: true };
      }
    };
  });
  assert.equal(requestedUrl, "/api/suppression?email=Recipient%40Example.test");
  assert.equal(suppressed, true);

  assert.equal(await checkRecipientSuppression("recipient@example.test", "sender-token", async function () {
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { email: "recipient@example.test", suppressed: false };
      }
    };
  }), false);
});

test("unsubscribe links bind each recipient to the same-origin HTTPS endpoint", function () {
  assert.equal(
    createUnsubscribeUrl("https://campaign.example/unsubscribe?source=email", "Lead+tag@example.test", "https://campaign.example",
      recipientTokens.unsubscribeToken, recipientTokens.preferencesToken),
    "https://campaign.example/unsubscribe?source=email&email=Lead%2Btag%40example.test&token=signed-unsubscribe-token&preferencesToken=signed-preferences-token"
  );
  assert.throws(function () {
    createUnsubscribeUrl("https://other.example/unsubscribe", "recipient@example.test", "https://campaign.example",
      recipientTokens.unsubscribeToken, recipientTokens.preferencesToken);
  }, /Campaign Builder host/);
  assert.throws(function () {
    createUnsubscribeUrl("https://campaign.example/preferences", "recipient@example.test", "https://campaign.example",
      recipientTokens.unsubscribeToken, recipientTokens.preferencesToken);
  }, /Campaign Builder host/);
  assert.equal(
    createPreferencesUrl("https://campaign.example/preferences.html", "recipient@example.test", "https://campaign.example",
      recipientTokens.preferencesToken),
    "https://campaign.example/preferences.html?email=recipient%40example.test&token=signed-preferences-token"
  );
  assert.throws(function () {
    createPreferencesUrl("https://campaign.example/other.html", "recipient@example.test", "https://campaign.example",
      recipientTokens.preferencesToken);
  }, /preferences URL/);
  assert.throws(function () {
    createPreferencesUrl("https://campaign.example/preferences.html", "recipient@example.test", "https://campaign.example");
  }, /signed recipient token/);
  assert.equal(validateCampaignDestinationUrl(
    "https://campaign.example/preferences.html", "https://campaign.example", "/preferences.html", "preferences"
  ).pathname, "/preferences.html");
});

test("campaign review verifies both live pages and expected forms", async function () {
  var requested = [];
  var verified = await verifyCampaignDestinations(
    "https://campaign.example/unsubscribe",
    "https://campaign.example/preferences.html",
    "recipient@example.test",
    "https://campaign.example",
    recipientTokens,
    async function (url, options) {
      requested.push({ url: url, options: options });
      return {
        ok: true,
        status: 200,
        headers: { get: function () { return "text/html; charset=utf-8"; } },
        text: async function () {
          return url.indexOf("/unsubscribe") >= 0
            ? '<form action="/api/unsubscribe">'
            : '<form id="preferences-form">';
        }
      };
    }
  );
  assert.equal(verified, true);
  assert.equal(requested.length, 2);
  assert.equal(new URL(requested[0].url).searchParams.get("email"), "recipient@example.test");
  assert.equal(new URL(requested[1].url).searchParams.get("email"), "recipient@example.test");
  assert.equal(new URL(requested[0].url).searchParams.get("token"), recipientTokens.unsubscribeToken);
  assert.equal(new URL(requested[0].url).searchParams.get("preferencesToken"), recipientTokens.preferencesToken);
  assert.equal(new URL(requested[1].url).searchParams.get("token"), recipientTokens.preferencesToken);
  assert.equal(requested[0].options.method, "GET");

  await assert.rejects(verifyCampaignDestinations(
    "https://campaign.example/unsubscribe",
    "https://campaign.example/preferences.html",
    "recipient@example.test",
    "https://campaign.example",
    recipientTokens,
    async function () {
      return { ok: false, status: 404 };
    }
  ), /Unsubscribe page returned HTTP 404/);

  var callCount = 0;
  await assert.rejects(verifyCampaignDestinations(
    "https://campaign.example/unsubscribe",
    "https://campaign.example/preferences.html",
    "recipient@example.test",
    "https://campaign.example",
    recipientTokens,
    async function () {
      callCount++;
      return {
        ok: callCount === 1,
        status: callCount === 1 ? 200 : 503,
        headers: { get: function () { return "text/html"; } },
        text: async function () { return '<form action="/api/unsubscribe">'; }
      };
    }
  ), /Preferences page returned HTTP 503/);
});

test("recipient token requests are authenticated and validate the returned recipient-bound links", async function () {
  var requestOptions;
  var tokens = await requestRecipientTokens(["Lead@example.test"], "sender-token", async function (url, options) {
    assert.equal(url, "/api/recipient-tokens");
    requestOptions = options;
    return {
      ok: true,
      status: 200,
      json: async function () {
        return {
          links: [{
            email: "lead@example.test",
            unsubscribeToken: "unsubscribe-capability",
            preferencesToken: "preferences-capability"
          }]
        };
      }
    };
  });
  assert.equal(requestOptions.headers.Authorization, "Bearer sender-token");
  assert.deepEqual(tokens["lead@example.test"], {
    unsubscribeToken: "unsubscribe-capability",
    preferencesToken: "preferences-capability"
  });
  await assert.rejects(requestRecipientTokens(["lead@example.test"], "sender-token", async function () {
    return { ok: true, json: async function () { return { links: [] }; } };
  }), /invalid response/);
});

for (const status of [404, 500, 503]) {
  test("suppression HTTP " + status + " response blocks sending", async function () {
    await assert.rejects(checkRecipientSuppression("recipient@example.test", "sender-token", async function () {
      return { ok: false, status: status };
    }), new RegExp("HTTP " + status));
  });
}

for (const data of [
  null,
  { email: "recipient@example.test" },
  { email: "other@example.test", suppressed: false },
  { email: "recipient@example.test", suppressed: "false" },
  []
]) {
  test("malformed suppression response blocks sending", async function () {
    await assert.rejects(checkRecipientSuppression("recipient@example.test", "sender-token", async function () {
      return { ok: true, status: 200, json: async function () { return data; } };
    }), /invalid response/);
  });
}

test("only HTTP 202 is accepted by Graph", async function () {
  var record = makeRecord();
  var result = await sendGraphMessage(sendOptions(record, async function () {
    return makeResponse(202);
  }));
  assert.equal(result.response.status, 202);
  assert.equal(record.sendingStatus, "Accepted by Graph");
  assert.equal(record.attemptCount, 1);
});

test("accepted messages use the server send endpoint and return the verified sender", async function () {
  var requestedUrl;
  var result = await sendGraphMessage(sendOptions(makeRecord(), async function (url) {
    requestedUrl = url;
    return makeResponse(202, { senderEmail: "assistant3@land-star.us" });
  }));
  assert.equal(requestedUrl, "/api/send-mail");
  assert.equal(result.senderEmail, "assistant3@land-star.us");
});

for (const status of [200, 201, 204, 400, 403, 404]) {
  test("HTTP " + status + " is a terminal Graph error", async function () {
    var record = makeRecord();
    var fetchCount = 0;
    await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
      fetchCount++;
      return makeResponse(status, { body: "rejected" });
    })), function (error) {
      assert.equal(error.httpStatus, status);
      assert.equal(error.outcomeUnknown, false);
      return true;
    });
    assert.equal(fetchCount, 1);
    assert.equal(record.sendingStatus, "Failed");
    assert.equal(record.graphResponseStatus, status);
  });
}

test("HTTP 401 refreshes the token once before retrying", async function () {
  var record = makeRecord();
  var calls = 0;
  var refreshes = 0;
  var result = await sendGraphMessage(sendOptions(record, async function (url, request) {
    calls++;
    if (calls === 1) {
      assert.equal(request.headers.Authorization, "Bearer test-token");
      return makeResponse(401);
    }
    assert.equal(request.headers.Authorization, "Bearer refreshed-token");
    return makeResponse(202);
  }, {
    getAccessToken: async function () {
      refreshes++;
      return { accessToken: "refreshed-token" };
    }
  }));
  assert.equal(result.token.accessToken, "refreshed-token");
  assert.equal(calls, 2);
  assert.equal(refreshes, 1);
  assert.equal(record.attemptCount, 2);
});

test("HTTP 401 after refresh fails without looping", async function () {
  var record = makeRecord();
  var calls = 0;
  await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
    calls++;
    return makeResponse(401);
  })), function (error) {
    assert.equal(error.httpStatus, 401);
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(record.sendingStatus, "Failed");
});

test("HTTP 401 refresh failure is distinct from a network failure", async function () {
  var record = makeRecord();
  await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
    return makeResponse(401);
  }, {
    getAccessToken: async function () { throw new Error("interaction required"); }
  })), function (error) {
    assert.equal(error.outcomeUnknown, false);
    return true;
  });
  assert.equal(record.sendingStatus, "Failed");
  assert.match(record.errorMessage, /token refresh failed/);
});

test("HTTP 429 honors Retry-After and retries within the attempt bound", async function () {
  var record = makeRecord();
  var calls = 0;
  var delays = [];
  await sendGraphMessage(sendOptions(record, async function () {
    calls++;
    return calls === 1 ? makeResponse(429, { retryAfter: "3" }) : makeResponse(202);
  }, {
    sleepImpl: async function (delay) { delays.push(delay); }
  }));
  assert.deepEqual(delays, [3000]);
  assert.equal(calls, 2);
  assert.equal(record.sendingStatus, "Accepted by Graph");
});

test("HTTP 429 honors an HTTP-date Retry-After value", async function () {
  var record = makeRecord();
  var delays = [];
  var retryAfter = new Date(Date.now() + 10000).toUTCString();
  await sendGraphMessage(sendOptions(record, async function () {
    return makeResponse(delays.length ? 202 : 429, { retryAfter: retryAfter });
  }, {
    sleepImpl: async function (delay) { delays.push(delay); }
  }));
  assert.equal(delays.length, 1);
  assert.ok(delays[0] > 7000 && delays[0] <= 10000);
});

test("HTTP 429 does not retry before an excessive Retry-After value", async function () {
  var record = makeRecord();
  var delays = [];
  var calls = 0;
  await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
    calls++;
    return makeResponse(429, { retryAfter: "999" });
  }, {
    sleepImpl: async function (delay) { delays.push(delay); }
  })), /Retry-After: 999/);
  assert.deepEqual(delays, []);
  assert.equal(calls, 1);
  assert.equal(record.attemptCount, 1);
  assert.equal(record.sendingStatus, "Failed");
});

test("HTTP 429 uses bounded exponential backoff without Retry-After", async function () {
  var record = makeRecord();
  var delays = [];
  await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
    return makeResponse(429);
  }, {
    sleepImpl: async function (delay) { delays.push(delay); }
  })));
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.equal(record.attemptCount, 4);
});

test("HTTP 408 is unknown and never automatically retried", async function () {
  var record = makeRecord();
  var calls = 0;
  await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
    calls++;
    return makeResponse(408);
  })), function (error) {
    assert.equal(error.httpStatus, 408);
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(record.sendingStatus, "Unknown outcome");
});

for (const status of [500, 502, 503, 504]) {
  test("HTTP " + status + " is unknown and never automatically retried", async function () {
    var record = makeRecord();
    var calls = 0;
    await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
      calls++;
      return makeResponse(status, { body: "server error" });
    })), function (error) {
      assert.equal(error.httpStatus, status);
      assert.equal(error.outcomeUnknown, true);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(record.sendingStatus, "Unknown outcome");
  });
}

test("network rejection is recorded as Unknown outcome", async function () {
  var record = makeRecord();
  await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
    throw new TypeError("fetch failed");
  })), function (error) {
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(record.sendingStatus, "Unknown outcome");
  assert.equal(record.graphResponseStatus, null);
});

test("local persistence errors are not mislabeled as network failures", async function () {
  var record = makeRecord();
  var fetchCount = 0;
  await assert.rejects(sendGraphMessage(sendOptions(record, async function () {
    fetchCount++;
    return makeResponse(202);
  }, {
    persist: function () { throw new Error("storage unavailable"); }
  })), /storage unavailable/);
  assert.equal(fetchCount, 0);
  assert.equal(record.sendingStatus, "Sending");
});

test("accepted, unknown, and interrupted recipients are skipped on resume", function () {
  ["Accepted by Graph", "Unknown outcome", "Sending", "Suppressed"].forEach(function (status) {
    assert.equal(shouldSkipRecipient(makeRecord(status)), true);
  });
  ["Pending", "Failed"].forEach(function (status) {
    assert.equal(shouldSkipRecipient(makeRecord(status)), false);
  });
});

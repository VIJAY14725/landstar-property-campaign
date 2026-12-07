function errorWithOutcome(message, outcomeUnknown, httpStatus) {
  var error = new Error(message);
  error.outcomeUnknown = outcomeUnknown;
  error.httpStatus = httpStatus;
  return error;
}

async function responseDetail(response) {
  try {
    var detail = await response.text();
    return String(detail || "").slice(0, 500);
  } catch (error) {
    return "Response body unavailable: " + (error.message || String(error));
  }
}

function retryDelay(response, retryIndex, maxRetryDelayMs) {
  var retryAfter = response.headers && response.headers.get("Retry-After");
  var delay = null;
  if (retryAfter && /^\d+$/.test(retryAfter)) {
    delay = Number(retryAfter) * 1000;
  } else if (retryAfter) {
    var retryDate = Date.parse(retryAfter);
    if (!isNaN(retryDate)) delay = Math.max(0, retryDate - Date.now());
  }
  if (delay !== null) return delay <= maxRetryDelayMs ? delay : null;
  return Math.min(8000, 1000 * Math.pow(2, retryIndex));
}

export function shouldSkipRecipient(record) {
  return ["Accepted by Graph", "Unknown outcome", "Sending", "Suppressed"].indexOf(record.sendingStatus) >= 0;
}

export async function checkRecipientSuppression(email, accessToken, fetchImpl) {
  if (typeof accessToken !== "string" || !accessToken.trim()) {
    throw new Error("An authenticated sender token is required to check suppression.");
  }
  var request = fetchImpl || fetch;
  var response = await request("/api/suppression?email=" + encodeURIComponent(email), {
    headers: { "Authorization": "Bearer " + accessToken }
  });
  if (!response || response.ok !== true) {
    throw new Error("Suppression service returned HTTP " + (response ? response.status : "no response"));
  }

  var data = await response.json();
  var normalizedEmail = String(email).trim().toLowerCase();
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      typeof data.email !== "string" || data.email.trim().toLowerCase() !== normalizedEmail ||
      typeof data.suppressed !== "boolean") {
    throw new Error("Suppression service returned an invalid response.");
  }
  return data.suppressed;
}

export function validateCampaignDestinationUrl(baseUrl, expectedOrigin, pathname, label) {
  var url;
  try {
    url = new URL(baseUrl);
  } catch (error) {
    throw new Error("The " + label + " URL is invalid.");
  }
  var isLocalHttp = url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  if ((!isLocalHttp && url.protocol !== "https:") ||
      url.origin !== expectedOrigin || url.pathname !== pathname) {
    throw new Error("The " + label + " URL must use this Campaign Builder host's " +
      (isLocalHttp ? "" : "HTTPS ") + pathname + " endpoint.");
  }
  return url;
}

function createCampaignEndpointUrl(baseUrl, email, expectedOrigin, pathname, label, token, preferencesToken) {
  if (typeof email !== "string" || !email.trim()) {
    throw new Error("A recipient email is required to create a " + label.toLowerCase() + " link.");
  }
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("A signed recipient token is required to create a " + label.toLowerCase() + " link.");
  }
  var url = validateCampaignDestinationUrl(baseUrl, expectedOrigin, pathname, label);
  url.searchParams.set("email", email);
  url.searchParams.set("token", token);
  if (label === "unsubscribe") {
    if (typeof preferencesToken !== "string" || !preferencesToken.trim()) {
      throw new Error("A signed preferences token is required for the unsubscribe link.");
    }
    url.searchParams.set("preferencesToken", preferencesToken);
  }
  return url.toString();
}

export function createUnsubscribeUrl(baseUrl, email, expectedOrigin, unsubscribeToken, preferencesToken) {
  return createCampaignEndpointUrl(baseUrl, email, expectedOrigin, "/unsubscribe", "unsubscribe", unsubscribeToken, preferencesToken);
}

export function createPreferencesUrl(baseUrl, email, expectedOrigin, preferencesToken) {
  return createCampaignEndpointUrl(baseUrl, email, expectedOrigin, "/preferences.html", "preferences", preferencesToken);
}

export async function requestRecipientTokens(emails, accessToken, fetchImpl) {
  if (!Array.isArray(emails) || emails.length < 1 || emails.length > 1000 ||
      emails.some(function (email) { return typeof email !== "string" || !email.trim(); })) {
    throw new Error("Valid recipient emails are required to create campaign links.");
  }
  if (typeof accessToken !== "string" || !accessToken.trim()) {
    throw new Error("An authenticated sender token is required to create campaign links.");
  }
  var request = fetchImpl || fetch;
  var response = await request("/api/recipient-tokens", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + accessToken,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ emails: emails })
  });
  if (!response || response.ok !== true) {
    throw new Error("Recipient link service returned HTTP " + (response ? response.status : "no response"));
  }
  var data = await response.json();
  if (!data || !Array.isArray(data.links) || data.links.length !== emails.length) {
    throw new Error("Recipient link service returned an invalid response.");
  }
  var links = Object.create(null);
  for (var i = 0; i < emails.length; i++) {
    var link = data.links[i];
    if (!link || typeof link.email !== "string" ||
        link.email.trim().toLowerCase() !== emails[i].trim().toLowerCase() ||
        typeof link.unsubscribeToken !== "string" || !link.unsubscribeToken ||
        typeof link.preferencesToken !== "string" || !link.preferencesToken) {
      throw new Error("Recipient link service returned an invalid response.");
    }
    links[link.email.trim().toLowerCase()] = {
      unsubscribeToken: link.unsubscribeToken,
      preferencesToken: link.preferencesToken
    };
  }
  return links;
}

export async function verifyCampaignDestinations(unsubscribeUrl, preferencesUrl, email, expectedOrigin, recipientTokens, fetchImpl) {
  var request = fetchImpl || fetch;
  var destinations = [
    {
      label: "Unsubscribe",
      url: createUnsubscribeUrl(unsubscribeUrl, email, expectedOrigin,
        recipientTokens && recipientTokens.unsubscribeToken, recipientTokens && recipientTokens.preferencesToken),
      marker: 'action="/api/unsubscribe"'
    },
    {
      label: "Preferences",
      url: createPreferencesUrl(preferencesUrl, email, expectedOrigin,
        recipientTokens && recipientTokens.preferencesToken),
      marker: 'id="preferences-form"'
    }
  ];

  for (var i = 0; i < destinations.length; i++) {
    var destination = destinations[i];
    var response = await request(destination.url, { method: "GET", cache: "no-store" });
    if (!response || response.ok !== true) {
      throw new Error(destination.label + " page returned HTTP " + (response ? response.status : "no response") + ".");
    }
    var contentType = response.headers && response.headers.get("content-type");
    if (!contentType || contentType.toLowerCase().indexOf("text/html") < 0) {
      throw new Error(destination.label + " page did not return HTML.");
    }
    var content = await response.text();
    if (content.indexOf(destination.marker) < 0) {
      throw new Error(destination.label + " page does not contain its expected form.");
    }
  }
  return true;
}

export async function sendGraphMessage(options) {
  var record = options.record;
  var token = options.token;
  var refreshedToken = false;
  var maxAttempts = options.maxAttempts || 4;
  var maxRetryDelayMs = options.maxRetryDelayMs || 60000;
  var fetchImpl = options.fetchImpl || fetch;
  var sleepImpl = options.sleepImpl || function (delay) {
    return new Promise(function (resolve) { setTimeout(resolve, delay); });
  };

  for (var attempt = 0; attempt < maxAttempts; attempt++) {
    record.attemptCount++;
    record.lastAttemptTimestamp = new Date().toISOString();
    options.persist();

    var response;
    try {
      response = await fetchImpl("/api/send-mail", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + token.accessToken,
          "Content-Type": "application/json"
        },
        body: options.requestBody
      });
    } catch (error) {
      record.sendingStatus = "Unknown outcome";
      record.errorMessage = "Network failure before a Microsoft Graph response: " + (error.message || String(error));
      options.persist();
      throw errorWithOutcome(
        "The send result for " + options.recipientEmail + " is unknown because the connection failed. Check Sent Items before attempting another send.",
        true,
        null
      );
    }

    record.graphResponseStatus = response.status;
    if (response.status === 202) {
      record.sendingStatus = "Accepted by Graph";
      record.errorMessage = "";
      options.persist();
      return {
        token: token,
        response: response,
        senderEmail: response.headers && response.headers.get("X-LANDSTAR-Verified-Sender")
      };
    }
    options.persist();
    var retryAfterHeader = response.status === 429 && response.headers
      ? response.headers.get("Retry-After")
      : null;

    if (response.status === 401 && !refreshedToken && attempt + 1 < maxAttempts) {
      refreshedToken = true;
      try {
        token = await options.getAccessToken();
      } catch (error) {
        record.sendingStatus = "Failed";
        record.errorMessage = "Microsoft Graph HTTP 401; token refresh failed: " + (error.message || String(error));
        options.persist();
        throw errorWithOutcome(record.errorMessage, false, 401);
      }
      continue;
    }

    if (response.status === 429 && attempt + 1 < maxAttempts) {
      var delay = retryDelay(response, attempt, maxRetryDelayMs);
      if (delay !== null) {
        if (options.onRetry) options.onRetry(delay);
        await sleepImpl(delay);
        continue;
      }
    }

    var detail = await responseDetail(response);
    if (retryAfterHeader) {
      detail = "Retry-After: " + retryAfterHeader + ". Do not retry before this time. " + detail;
    }
    var uncertain = response.status === 408 || (response.status >= 500 && response.status <= 599);
    record.sendingStatus = uncertain ? "Unknown outcome" : "Failed";
    record.errorMessage = "Microsoft Graph HTTP " + response.status + ": " + detail;
    options.persist();
    if (uncertain) {
      throw errorWithOutcome(
        "The campaign send endpoint returned HTTP " + response.status + " for " + options.recipientEmail + ". The outcome cannot be confirmed; check Sent Items before retrying.",
        true,
        response.status
      );
    }
    throw errorWithOutcome(
      "The campaign send endpoint rejected the message for " + options.recipientEmail + " (HTTP " + response.status + "). " + detail,
      false,
      response.status
    );
  }
}

import { InteractionRequiredAuthError, PublicClientApplication } from "@azure/msal-browser";
import config from "./campaign-config.js";
import logoUrl from "./Logo.svg?url";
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

window.LANDSTAR_AUTH = {
  PublicClientApplication: PublicClientApplication,
  InteractionRequiredAuthError: InteractionRequiredAuthError,
  config: config,
  logoUrl: logoUrl,
  checkRecipientSuppression: checkRecipientSuppression,
  createPreferencesUrl: createPreferencesUrl,
  createUnsubscribeUrl: createUnsubscribeUrl,
  requestRecipientTokens: requestRecipientTokens,
  sendGraphMessage: sendGraphMessage,
  shouldSkipRecipient: shouldSkipRecipient,
  validateCampaignDestinationUrl: validateCampaignDestinationUrl,
  verifyCampaignDestinations: verifyCampaignDestinations
};

// Mark readiness before dispatch so late listeners can detect the loaded module.
window.LANDSTAR_AUTH_READY = true;
window.dispatchEvent(new Event("landstar-auth-ready"));

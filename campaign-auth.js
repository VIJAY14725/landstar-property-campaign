import { InteractionRequiredAuthError, PublicClientApplication } from "@azure/msal-browser";
import config from "./campaign-config.js";
import logoUrl from "./Logo.svg?url";
import {
  checkRecipientSuppression,
  createPreferencesUrl,
  createUnsubscribeUrl,
  sendGraphMessage,
  shouldSkipRecipient,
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
  sendGraphMessage: sendGraphMessage,
  shouldSkipRecipient: shouldSkipRecipient,
  verifyCampaignDestinations: verifyCampaignDestinations
};

window.dispatchEvent(new Event("landstar-auth-ready"));

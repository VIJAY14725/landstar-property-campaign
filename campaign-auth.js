import { InteractionRequiredAuthError, PublicClientApplication } from "@azure/msal-browser";
import config from "./campaign-config.js";
import logoUrl from "./Logo.svg?url";

window.LANDSTAR_AUTH = {
  PublicClientApplication: PublicClientApplication,
  InteractionRequiredAuthError: InteractionRequiredAuthError,
  config: config,
  logoUrl: logoUrl
};

window.dispatchEvent(new Event("landstar-auth-ready"));

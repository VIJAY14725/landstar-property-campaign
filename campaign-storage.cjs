const path = require("node:path");

function resolveCampaignDataDir(env, root) {
  const configuredDir = String(env.CAMPAIGN_DATA_DIR || "").trim();
  if (configuredDir) return configuredDir;
  if (env.NODE_ENV === "production") return "/private/campaign-data";
  return path.join(root, "data");
}

module.exports = { resolveCampaignDataDir };

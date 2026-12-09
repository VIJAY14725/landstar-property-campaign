# LAND-STAR — GoDaddy managed Node.js Hosting deployment

This package fixes a build compatibility issue: GoDaddy managed Node.js Hosting installs production dependencies, so Vite is listed in dependencies rather than devDependencies. The package also explicitly identifies app.js as the entry point. No sender, recipient-token, or cross-origin security checks have been removed. This revision also supports GET/HEAD readiness probes at /healthz and bare-root probes with internal Host headers without serving the campaign UI or APIs to a noncanonical hostname.

## Deploy and verify

- Use the existing Node.js app, not static hosting. Upload the ZIP as-is; package.json is at the root. Do not upload node_modules, local .env files, or campaign data.
- GoDaddy runs the build script (npm run build) and server (npm start). The server reads the assigned PORT.
- In your live app's Settings, set CAMPAIGN_PUBLIC_ORIGIN=https://campaign.land-star.us, CAMPAIGN_ADMIN_EMAILS to your authorized administrators, and CAMPAIGN_DATA_DIR to your EXISTING private, writable, durable storage path. The previous default /private/campaign-data is not verified to be supported by your particular GoDaddy plan. Confirm private storage with GoDaddy before deploying. Do not copy the production signing key or suppression list into public/assets, change the data directory to a new empty path, or discard existing records. Use separate preview settings/storage if using a preview.
- Check build and runtime logs for errors, check the preview, and publish the updated code to the existing domain once the settings are correct.

## HTTP diagnostic checks (Windows PowerShell)

    curl.exe -i https://campaign.land-star.us/healthz
    curl.exe -i https://campaign.land-star.us/
    curl.exe -i https://campaign.land-star.us/campaign-builder.html

Expected health response: HTTP 200 with {"status":"ok","service":"landstar-campaign"}.
Expected homepage and builder: HTTP 200 with Content-Type text/html. Internal GET/HEAD requests to / or /healthz return 200 with readiness only. The readiness routes return 503 if the built pages are missing.

If the public homepage returns readiness JSON instead of HTML or a protected route returns 403 with "Request host is not authorized.", check runtime logs for "Campaign root health probe (noncanonical host)" or "Campaign host rejected". The log includes the expected and received Host headers (no tokens or query strings). Confirm that GoDaddy's reverse proxy forwards Host: campaign.land-star.us and the configured origin matches. Do not disable host checking or blindly trust X-Forwarded-Host.
If health itself returns a hosting-branded 403/404/503 or is unavailable, check app publication status, dashboard domain binding, and build/runtime logs; this may be an upstream routing/startup problem.
A direct /unsubscribe request without its valid recipient-specific signed tokens must return 403.

## Local full-stack test

    npm ci --omit=dev
    npm run build
    npm test
    npm start

Open http://localhost:4173/ with production-only environment variables unset for local preview. Microsoft authentication and live sending require the team's actual registered HTTPS redirect URI and authorized account, so they are not verified by this test. The Vite-only npm run dev does not serve the campaign API and must not be used for production.

## GoDaddy Airo preview and deployment settings

- Public hostname: campaign.land-star.us (no scheme or path in the hostname field).
- Application root URL path: / (if the field controls the URL mount; not the same as the health-check path).
- Dedicated health-check path, if configurable: /healthz. The server also accepts /Healthz for compatibility.
- Build: NODE_ENV=production npm run build
- Start: NODE_ENV=production npm start
- Let GoDaddy inject PORT; do not hardcode 20011.
- Published CAMPAIGN_PUBLIC_ORIGIN: https://campaign.land-star.us
- Preview CAMPAIGN_PUBLIC_ORIGIN: the exact HTTPS preview origin, only in separate preview settings. Use separate private preview data and do not send live campaigns there. Microsoft's registered production redirect URI remains unchanged.
- To test preview health, put /healthz before the query string containing any Airo share token. Never share the token.

If previous publication rolled back, ensure GoDaddy publishes the new commit rather than the old rollback version. The runtime logs alone do not prove the exact failing probe; obtain its HTTP method, path (without query data), host header, and status if publication still fails.

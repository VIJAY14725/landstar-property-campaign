# LAND-STAR property campaign — Outlook setup

## What the reference shows

The 17-second supplied recording shows a commercial property email from Republic Commercial Land & Brokerage. The reusable LAND-STAR template follows its centered, approximately 600 px single-column layout: a pale blue-gray top link bar; a dark blue logo band; a large aerial photo with a red parcel outline; centered full property address, acreage and optional price; one property highlight; a wide white **View Property** button; a dark blue agent band and contact card; two white directory/property buttons; and a dark blue contact/compliance footer.

The recording's sample listing reads **4715 FM 1327, Creedmoor, Travis County, TX; 12± Acres | Contact for Price**. Its three reference bullets state that the site is on the southwest corner of FM 1327 and FM 1625, just north of SH-45 and about four miles east of IH-35; jurisdiction is the City of Creedmoor, Travis County; frontage is about 650 feet along FM 1327. The builder uses one highlight field, so combine any needed verified listing facts into that field. Treat the recording's facts as reference copy only and verify before reuse.

The video displays Republic Commercial's star logo and its own agent/company contact details. The Campaign Builder uses the supplied LAND-STAR `Logo.svg` as its default logo, converts it to a PNG inline image for Outlook, and places it beside the **LAND-STAR Real Estate LLC** name in a compact header. The team can choose another logo if needed. Do not use the reference company's logo. The exact LAND-STAR brand colors, contact information, social links, unsubscribe destination, and actual property photos could not be confirmed. The HTML's blue and blue-gray colors are visual approximations from the recording.

## Files

- `landstar-property-campaign.html` — Outlook-friendly email body with editable `{{TOKENS}}` and CID image references.
- `campaign-recipients.csv` — one row per intended recipient; replace all sample data, links, and compliance copy.
- `create-outlook-drafts.ps1` — creates one editable Outlook compose window per CSV row and attaches CID images. It does not send.
- `campaign-builder.html` — browser app for entering property details, previewing the email, and sending personalized messages through Microsoft 365 after explicit confirmation.
- `campaign-config.js` — public Entra application settings for the hosted browser app; contains no secrets.
- `campaign-auth.js`, `package.json`, and `vite.config.js` — MSAL authentication and the static-site build.

## Publish the URL-based Campaign Builder

The Campaign Builder and its API must run on the same origin through `server.cjs`; a static-only host is not sufficient. Photos and recipient data stay in the browser until the user confirms a send. The server stores the centralized suppression list, serves unsubscribe pages, checks every recipient before sending, verifies the Graph mailbox against the approved-sender list, and proxies each Graph send.

1. Have IT register a **single-tenant SPA** in Microsoft Entra ID. Add the exact hosted page URL (for example, `https://internal.example/campaign-builder.html`) as a **Single-page application** redirect URI. Grant the Microsoft Graph **delegated `Mail.Send` and `User.Read`** permissions and obtain any required admin consent. `User.Read` lets the server verify the token's mailbox through Microsoft Graph before authorizing a send.
2. IT enters the app's public **Application (client) ID**, **Directory (tenant) ID**, and approved sender addresses in `campaign-config.js`. The current approved senders are `assistant3@land-star.us`, `shabeer@land-star.us`, and `assistant4@land-star.us`; update this list when authorization changes. Keep `maxRecipientsPerRun` at 1000 or lower if mailbox policy requires it. Do not put a client secret, certificate, or password in this static app.
3. Build the site from this folder:

   ```powershell
   npm ci
   npm run build
   ```

   Deploy `server.cjs`, `campaign-config.js`, `preferences.html`, `package.json`, and the generated `site` folder to a private HTTPS host, then run `npm start` behind a TLS-terminating reverse proxy. The browser app, `/unsubscribe`, `/preferences.html`, and `/api/*` must share the same origin. The server fails to start if the sender allowlist is missing or invalid. Rebuild the site and restart the server after changing `campaign-config.js`; the hosted URL and Entra redirect URI must match.
4. Give `CAMPAIGN_DATA_DIR` a durable path for the suppression data (defaults to the app's `data` folder). Run one server instance with persistent storage; do not use ephemeral storage or independent per-instance suppression files. Back up and protect the entire data folder. The server initializes an empty suppression list only on first startup and refuses to start if an initialized list later goes missing, rather than silently treating all recipients as eligible. If the service is scaled across instances, replace the JSON file with a shared, durable store before doing so.
5. Before any live campaign, run a controlled end-to-end test on the deployed HTTPS host. The send-review action first checks that the actual preference and unsubscribe pages load and contain their working forms; it blocks review if either page fails. Separately, open a controlled test message's preferences link without signing in and save a choice, then open its unsubscribe link without signing in and submit **Unsubscribe**. Verify `GET /api/suppression?email=<test-address>` returns `{"email":"<test-address>","suppressed":true}` and that a subsequent test campaign marks the address **Suppressed** without sending. Do not start live campaigns until these checks pass. Unsubscribe is written to the server's suppression file before the success response; every not-yet-sent recipient is checked immediately before sending. This applies the request immediately, but a message already submitted to Microsoft Graph cannot be recalled. Confirm the organization meets the applicable legal timeframe and do not represent this as cancellation of an in-flight send.
6. Open the private URL and sign in with one of the approved mailboxes. The browser checks the tenant and allowlist during login and session restoration, then asks the server to verify the identity with Microsoft Graph. The server-side send endpoint independently checks the sender against the allowlist before each send and proxies the request to Graph; it rejects unapproved accounts even if they belong to the LAND-STAR tenant. Campaign history records the server-verified mailbox. It does not send as the agent/company address shown in the email unless that address is the verified sending mailbox. This allowlist gates sends through the Campaign Builder API; because the SPA receives a delegated `Mail.Send` token, tenant controls are still needed to prevent users from calling Microsoft Graph outside the application. For an organization-wide guarantee, use a confidential server-side authorization flow and appropriate Exchange/Entra controls.
7. Enter the property details in the form, upload the recipient CSV, select 2–5 photos, review the email preview, then choose **Review and send campaign**. Preview links open in a separate tab so external property sites that block iframe embedding can still be opened. The confirmation dialog shows the sending mailbox, recipient count, source-group count, and evidence-reference coverage; it requires review, documented-source verification, and authorization/link confirmations. Messages are sent individually and saved to Sent Items. Microsoft Graph `429` throttling responses are retried up to three times (four attempts total), honoring `Retry-After` and using bounded backoff when the header is absent; other HTTP errors stop the campaign. A successful `202 Accepted` response means Microsoft Graph accepted a message for processing, not that it was delivered. Check Sent Items and the mailbox's delivery/reporting tools.

The default per-run cap is 1,000 recipients. The app rejects duplicate addresses and obvious sample placeholders, requires HTTPS links, and limits combined inline images to 2.5 MB. The unsubscribe and preference fields must be the same-origin `https://<host>/unsubscribe` and `https://<host>/preferences.html` endpoints. Each message gets recipient-specific links. Opting out of marketing writes to the suppression list immediately; changing the preference back does not remove that suppression. The app removes unsupported Graph unsubscribe headers. Microsoft 365 throttling, mailbox limits, tenant policy, and marketing-mail requirements still apply; IT should approve campaign volume and mailbox use before launch. Campaign progress is stored in this browser, not on a server. A network failure, HTTP `408`, or `5xx` response is marked **Unknown outcome** and is never automatically retried; check Sent Items before manually retrying. When reopening a saved campaign, recipients already accepted by Graph, still marked `Sending`, or with an unknown outcome are skipped to avoid duplicate sends.

The slideshow loops through each selected photo for 1.5 seconds. Some Outlook versions do not animate GIFs and show only the first frame; choose a representative first photo and test the actual email clients your recipients use.

### Legacy Outlook-draft workflow

If direct sending is not configured, select **Download campaign files**. Put the downloaded template beside the PowerShell helper and the images in an `assets` folder, then run:

```powershell
.\create-outlook-drafts.ps1 -DataCsv .\campaign-recipients.csv -AssetsFolder .\assets -TemplatePath .\campaign-template.html
```

The helper opens editable, unsent drafts and never sends. It requires classic Outlook for Windows.

## Prepare the images

Create an `assets` folder next to these files and place:

1. `landstar-logo.png` — required official LAND-STAR logo (the Campaign Builder creates it from the default `Logo.svg`; displayed at 110 px wide).
2. `property-hero.gif` — required looping slideshow generated by the Campaign Builder from 2–5 listing photos. Keep the first photo useful as a standalone image for clients that do not animate GIFs. The helper also accepts the older `property-hero.jpg` asset.

The HTML uses `cid:landstar-logo` and `cid:property-hero`. The PowerShell helper attaches each image and sets the matching Outlook Content-ID. Images are carried with each individual message; no publicly hosted image URLs are used.

## Fill the campaign data

Edit `campaign-recipients.csv` in Excel or a text editor. Keep the first row as the exact column header list and create one recipient per row; the provided CSV contains headers only. Replace every `example.com`, `555` number, sample name, listing value, CTA link, company detail, and compliance sentence. Use `RecipientEmail`, `RecipientFirstName`, and `Preheader` for recipient personalization. Listing, agent, and company fields supply the rest of that person's email.

Property details use the required `PropertyAddress` field for the full property address. Enter the complete address in this field; separate city, county, state, and ZIP code fields are not used.

The builder pre-fills `COMPANY_WEBSITE_URL` with `https://www.land-star.us` and both `COMPANY_WEBSITE_DISPLAY` and `LEGAL_COMPANY_NAME` with `Land-Star Real Estate LLC`. A company mailing-address field and footer segment are not used.

The footer link using `COMPANY_WEBSITE_DISPLAY` opens the supplied IABS disclosure at `/iabs-information.jpg`. The builder fills `IABS_PAGE_URL` automatically; when preparing a manual CSV for Outlook drafts, set it to the deployed host's `/iabs-information.jpg` URL. The company name and logo in the header continue to link to `COMPANY_WEBSITE_URL`.

For a leads workbook, save a copy as **CSV UTF-8** before uploading it. The recipient importer recognizes `Email ID` as the recipient email, `Lead Name` as the recipient name, and source aliases such as `Lead Source` / `Recipient Source` as `RECIPIENT_SOURCE`. If a populated `Property Viewed` column represents a verified recipient activity, the importer uses `Property Viewed` as the source, retains its value as the source reference, and creates a recipient-specific reason from that value. Otherwise, include explicit `RECIPIENT_SOURCE` and `COMPLIANCE_REASON_TEXT` columns. Include `RECIPIENT_SOURCE_REFERENCE` with a CRM record ID, inquiry URL, or other evidence reference when available. Other CRM columns, including `Property Address`, are ignored for campaign details. Rows without an email are skipped, repeated email addresses are deduplicated, and the import status reports these counts. Invalid non-empty email addresses still need correction before import.

The template has one property highlight field. In the builder, press **Enter** for an unbulleted new line or **Shift+Enter** to start a bullet. Lines beginning with `- ` are also rendered as bullets, which is useful when pasting a hyphenated list. Each line is a separate table row so wrapped text aligns beneath its text, not beneath the bullet. The highlight section uses black text on white to keep the list clear. These line breaks and bullets are preserved when importing a multiline `HIGHLIGHT_1` CSV cell and when creating Outlook drafts. Supply a functioning HTTPS URL for the property. The builder pre-fills the preference and unsubscribe fields with the current host's `/preferences.html` and `/unsubscribe` endpoints (the production host is used in file preview); keep these URLs unless IT has configured different same-origin endpoints. The app verifies both actual pages at send review and adds the individual recipient address to each link. All-properties, directory, newsletter, and browser-view URLs are optional and their links are omitted when blank.

Each recipient CSV row must contain `RECIPIENT_SOURCE` naming its documented source (for example, Crexi Inquiry or Website Inquiry) and `COMPLIANCE_REASON_TEXT` describing the verified reason for receiving the message. Add `RECIPIENT_SOURCE_REFERENCE` with the actual CRM/evidence reference when available. The builder rejects missing sources/reasons and the former broad default text. Similar sources may be grouped for review, but the sender must verify each recipient against source records; the confirmation does not establish truth by itself. Do not use a fake unsubscribe URL or assume that a CRM entry proves consent or eligibility. Confirm the content and recipient list follow LAND-STAR policy and applicable requirements before sending.

Campaign history is saved in this browser profile's localStorage and retains up to the latest 100 campaigns until cleared. It stores campaign property/contact/link fields, sender mailbox, recipient email addresses, source/reason and evidence reference, and delivery status/attempt/timestamp/error details for reconciliation. It does not retain recipient names or the full HTML template. Anyone with access to the browser profile may be able to view this data. Open **View campaign history** and choose **Clear saved history** to remove it. Browser data clearing may also remove it sooner.

Choosing **Clear form** first preserves the current campaign record in history, then resets the active campaign identity so the next send starts a new campaign.

## Create individual Outlook drafts (classic Outlook for Windows)

1. Use a Windows computer with **classic Outlook for Windows** configured for the sending Microsoft 365 mailbox. The helper uses Outlook's Windows COM interface and is not for new Outlook, Outlook on the web, Mac, or Outlook mobile.
2. Add the logo and property images as listed above (the Campaign Builder supplies `landstar-logo.png` from the default `Logo.svg`); complete the CSV; confirm the first recipient is your own controlled test mailbox.
3. Open PowerShell in this folder and run:

   ```powershell
   .\create-outlook-drafts.ps1 -DataCsv .\campaign-recipients.csv -AssetsFolder .\assets
   ```

4. The helper opens one editable, unsent compose window per row. It never invokes `Send()` and does not save or send automatically. For the first pass, keep only one row in the CSV. Review and close/save the draft yourself.
5. Inspect the recipient, subject, property facts, every button/link, logo, hero image, footer text, and layout at desktop and narrow/mobile widths. Send any test message manually only to your own controlled test addresses, then check classic Outlook, Outlook on the web, and a mobile mail app. CID images are generally supported by Outlook but may appear differently in other clients or under security settings. Confirm each is displayed inline rather than missing or presented as an unexplained attachment.
6. After the test is approved, prepare the real CSV and run the helper to create recipient-specific drafts. Review each recipient and message, then send from Outlook yourself. This creates separate personalized messages rather than one shared CC/BCC blast.

## Direct template editing

You may replace every `{{TOKEN}}` in the HTML and use it as the `HTMLBody` of an Outlook compose item while attaching the referenced images with matching Content-IDs. Pasting the rendered HTML from a browser is less dependable for CID images because the paste does not automatically attach the corresponding files. The included helper handles that attachment step for classic Outlook.

## Before sending

- Use the supplied LAND-STAR `Logo.svg` default or another approved company logo; do not use the reference company's logo.
- Verify property facts, availability, price, photo/boundary, agent license/contact details, and all destination links.
- Confirm each recipient is authorized to receive the message, and make the unsubscribe/preferences links functional.
- Confirm each recipient source, evidence reference where available, and truthful reason for contact; ensure unsubscribe is clear and works.
- Keep a plain-text alternative if your sending process supports it. This HTML template is the formatted body only.

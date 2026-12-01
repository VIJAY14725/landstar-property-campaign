# LAND-STAR property campaign — Outlook setup

## What the reference shows

The 17-second supplied recording shows a commercial property email from Republic Commercial Land & Brokerage. The reusable LAND-STAR template follows its centered, approximately 600 px single-column layout: a pale blue-gray top link bar; a dark blue logo band; a large aerial photo with a red parcel outline; centered address, city/county, acreage and price; three property bullets; a wide white **View Property** button; a dark blue agent band and contact card; two white directory/property buttons; and a dark blue contact/compliance footer.

The recording's sample listing reads **4715 FM 1327, Creedmoor, Travis County, TX; 12± Acres | Contact for Price**. Its three bullets state that the site is on the southwest corner of FM 1327 and FM 1625, just north of SH-45 and about four miles east of IH-35; jurisdiction is the City of Creedmoor, Travis County; frontage is about 650 feet along FM 1327. Treat these as reference copy only and verify all listing facts before reuse.

The video displays Republic Commercial's star logo and its own agent/company contact details. The Campaign Builder uses the supplied LAND-STAR `Logo.svg` as its default logo, converts it to a PNG inline image for Outlook, and places it beside the **LAND-STAR Real Estate LLC** name in a compact header. The team can choose another logo if needed. Do not use the reference company's logo. The exact LAND-STAR brand colors, contact information, social links, unsubscribe destination, and actual property photos could not be confirmed. The HTML's blue and blue-gray colors are visual approximations from the recording.

## Files

- `landstar-property-campaign.html` — Outlook-friendly email body with editable `{{TOKENS}}` and CID image references.
- `campaign-recipients.csv` — one row per intended recipient; replace all sample data, links, and compliance copy.
- `create-outlook-drafts.ps1` — creates one editable Outlook compose window per CSV row and attaches CID images. It does not send.
- `campaign-builder.html` — browser app for entering property details, previewing the email, and sending personalized messages through Microsoft 365 after explicit confirmation.
- `campaign-config.js` — public Entra application settings for the hosted browser app; contains no secrets.
- `campaign-auth.js`, `package.json`, and `vite.config.js` — MSAL authentication and the static-site build.

## Publish the URL-based Campaign Builder

The page can be hosted as a static site on a private HTTPS web host. The app has no campaign-data server: photos and recipient data stay in the browser until the user confirms a send. Microsoft Graph then receives one personalized message at a time from the signed-in user's mailbox.

1. Have IT register a **single-tenant SPA** in Microsoft Entra ID. Add the exact hosted page URL (for example, `https://internal.example/campaign-builder.html`) as a **Single-page application** redirect URI. Grant the Microsoft Graph **delegated `Mail.Send`** permission and obtain any required admin consent.
2. IT enters the app's public **Application (client) ID** and **Directory (tenant) ID** in `campaign-config.js`. Keep `maxRecipientsPerRun` at 1000 or lower if mailbox policy requires it. Do not put a client secret, certificate, or password in this static app.
3. Build the site from this folder:

   ```powershell
   npm ci
   npm run build
   ```

   Publish the contents of the generated `site` folder to the private HTTPS host, preserving its files and subfolders. Rebuild after changing `campaign-config.js`. The hosted URL and Entra redirect URI must match.
4. Open the private URL, sign in with the Microsoft 365 mailbox that should send the campaign, and complete the form. The app sends as that signed-in mailbox; it does not send as the agent/company address shown in the email unless the signed-in mailbox is that address.
5. Upload the property details and recipient CSVs, select 2–5 photos, review the email preview, then choose **Review and send campaign**. The confirmation dialog shows the sending mailbox and recipient count and requires two review/compliance confirmations. Messages are sent individually, saved to Sent Items, and the app stops on the first error without automatic retries. A successful `202 Accepted` response means Microsoft Graph accepted a message for processing, not that it was delivered. Check Sent Items and the mailbox's delivery/reporting tools.

The default per-run cap is 1,000 recipients. The app rejects duplicate addresses and obvious sample placeholders, requires HTTPS links, and limits combined inline images to 2.5 MB. Microsoft 365 throttling, mailbox limits, tenant policy, and marketing-mail requirements still apply; IT should approve campaign volume and mailbox use before launch. The app does not persist progress on a server. If a connection fails during a send, the result may be uncertain; check Sent Items before attempting another send.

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
3. `agent-mark.png` — optional agent/team mark. If omitted, the helper removes its optional image row.

The HTML uses `cid:landstar-logo`, `cid:property-hero`, and optionally `cid:agent-mark`. The PowerShell helper attaches each image and sets the matching Outlook Content-ID. Images are carried with each individual message; no publicly hosted image URLs are used.

## Fill the campaign data

Edit `campaign-recipients.csv` in Excel or a text editor. Keep the first row as the exact column header list and create one recipient per row. The included row is dummy example data only. Replace every `example.com`, `555` number, sample name, listing value, CTA link, company detail, and compliance sentence. Use `RecipientEmail`, `RecipientFirstName`, and `Preheader` for recipient personalization. Listing, agent, and company fields supply the rest of that person's email.

The template has three property bullets to match the reference. Supply functioning HTTPS URLs for the property, all properties, directory, newsletter, browser view, preference center, and unsubscribe endpoint. Add a truthful compliance reason and LAND-STAR's complete postal address. Do not use a fake unsubscribe URL. Confirm the content and recipient list follow LAND-STAR policy and applicable requirements before sending.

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
- Confirm the mailing address and reason for contact in the footer; ensure unsubscribe is clear and works.
- Keep a plain-text alternative if your sending process supports it. This HTML template is the formatted body only.

# دست دو — Netlify version

Flat repo (no folders). On every deploy, `build.mjs` creates the Netlify layout:
- `dist/` static pages (index.html, app.js, privacy.html, terms.html, _headers)
- `netlify/server/index.mjs` (from server.mjs)  = Express API on Netlify Server (Early Access)
- `netlify/database/migrations/` is committed in the repo (Netlify Database, Postgres). Never edit an applied migration; add a new one for schema changes.
Photos are stored in Netlify Blobs.

## Environment variables (Netlify: Project configuration -> Environment variables)
- OTP_SECRET   (required, 32+ random chars)
- DEV_CODES=1  (test mode: login codes are printed in the Netlify server log; remove when real SMS/email is set up)
- ADMIN_TOKEN  (32+ chars, for /admin/*)
- SUPPORT_WHATSAPP (e.g. 93700000000)
- later: MAIL_PROVIDER=smtp, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM   |   SMS_PROVIDER=twilio, TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM

## Admin
    curl -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-SITE.netlify.app/admin/reports
    curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-SITE.netlify.app/admin/listings/12/feature/7   # featured 7 days; /0 removes
    curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-SITE.netlify.app/admin/listings/12/delete      # or hide | restore
    curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-SITE.netlify.app/admin/users/5/ban

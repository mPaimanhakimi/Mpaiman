# دست دو — Dast-e Do (backend + app)

## Run
    npm install
    cp .env.example .env   # fill in OTP_SECRET (openssl rand -hex 32) and SMS/SMTP settings
    npm start              # http://localhost:3000

Dev mode (NODE_ENV not "production", providers "console"): codes are printed in the server log.
In production, the server refuses to "send" unless a real SMS/email provider is configured.

## Security measures in this code
- 6-digit code from crypto.randomInt; stored only as HMAC-SHA256 (secret key in .env); single use; 5-minute expiry
- Max 3 wrong tries, then the number/email is locked 15 minutes; 60 s resend cooldown; 5 sends/hour per number/email
- IP rate limits on all auth endpoints (express-rate-limit)
- Session: random 256-bit token, only its SHA-256 stored in DB; cookie HttpOnly + Secure + SameSite=Strict; 30 days; logout deletes it
- CSRF: SameSite=Strict + required custom header on every write request
- Helmet headers + strict CSP (no inline scripts); all user text escaped on render
- Photos: only images, max 3 × 6 MB, re-encoded with sharp to JPEG (strips GPS/EXIF), random filenames
- Seller phone numbers hidden from anonymous visitors (anti-scraping); max 10 ads per user per day
- Responses never reveal whether an account already exists

## Before going public
1. Serve only over HTTPS (nginx/Caddy/Cloudflare) and set NODE_ENV=production.
2. SMS: Twilio is wired in; check that your provider delivers to Afghan (+93) numbers, or swap the sendCode() function for a local gateway.
3. Back up data.db and uploads/ regularly; keep .env out of git.
4. Consider adding: admin moderation/report button, 2FA for admin, and a privacy policy page.

## Moderation (admin)
Set ADMIN_TOKEN in .env (32+ chars). Then, for example:

    curl -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-DOMAIN.af/admin/reports
    curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-DOMAIN.af/admin/listings/12/delete   # or hide | restore
    curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-DOMAIN.af/admin/users/5/ban

Ads reported by 3 different users are hidden automatically until you review them. Check reports regularly (app stores expect you to act within ~24h).
Replace support@example.com in public/privacy.html and public/terms.html.

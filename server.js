"use strict";
require("dotenv").config();
const express = require("express"), helmet = require("helmet"), rateLimit = require("express-rate-limit");
const cookieParser = require("cookie-parser"), multer = require("multer"), sharp = require("sharp");
const Database = require("better-sqlite3"), nodemailer = require("nodemailer");
const crypto = require("crypto"), path = require("path"), fs = require("fs");

const PROD = process.env.NODE_ENV === "production";
const SECRET = process.env.OTP_SECRET || "";
if (SECRET.length < 32) { console.error("OTP_SECRET must be set (32+ chars)."); process.exit(1); }
const SMS = process.env.SMS_PROVIDER || "console", MAIL = process.env.MAIL_PROVIDER || "console";
const UP = process.env.UPLOAD_DIR || path.join(__dirname, "uploads"); fs.mkdirSync(UP, { recursive: true });

const db = new Database(process.env.DB_FILE || path.join(__dirname, "data.db"));
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, ident TEXT UNIQUE NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS otps(ident TEXT PRIMARY KEY, hash TEXT, exp INTEGER, tries INTEGER DEFAULT 0,
  last_sent INTEGER, sends INTEGER DEFAULT 0, window_start INTEGER, locked_until INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(th TEXT PRIMARY KEY, user_id INTEGER NOT NULL, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS listings(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, t TEXT, p INTEGER, c INTEGER,
  v INTEGER, s TEXT, d TEXT, ph TEXT, imgs TEXT, created INTEGER);
`);
db.exec(`CREATE TABLE IF NOT EXISTS reports(listing_id INTEGER, reporter_id INTEGER, reason TEXT, created INTEGER, PRIMARY KEY(listing_id,reporter_id));
CREATE TABLE IF NOT EXISTS blocks(user_id INTEGER, blocked_id INTEGER, PRIMARY KEY(user_id,blocked_id));`);
for (const q of ["ALTER TABLE listings ADD COLUMN hidden INTEGER DEFAULT 0", "ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0"]) { try { db.exec(q); } catch (e) { /* column exists */ } }
setInterval(() => { const n = Date.now(); db.prepare("DELETE FROM sessions WHERE exp<?").run(n); db.prepare("DELETE FROM otps WHERE exp<? AND locked_until<?").run(n - 36e5, n); }, 36e5).unref();

const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const hmac = (code, ident) => crypto.createHmac("sha256", SECRET).update(ident + "|" + code).digest("hex");

function norm(ch, raw) {
  raw = String(raw || "").trim();
  if (ch === "phone") { const d = raw.replace(/\D/g, "").replace(/^0/, ""); const n = d.length === 11 && d.startsWith("93") ? d.slice(2) : d; return /^7\d{8}$/.test(n) ? "+93" + n : null; }
  if (ch === "email") { const e = raw.toLowerCase(); return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null; }
  return null;
}

const mailer = MAIL === "smtp" ? nodemailer.createTransport({
  host: process.env.SMTP_HOST, port: +process.env.SMTP_PORT || 587, secure: process.env.SMTP_PORT === "465",
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } }) : null;

async function sendCode(ch, ident, code) {
  const msg = `کد ورود دست دو: ${code}\nاین کد تا ۵ دقیقه اعتبار دارد. آن را به هیچ‌کس نگویید.`;
  if (ch === "phone" && SMS === "twilio") {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_SID}/Messages.json`, {
      method: "POST",
      headers: { Authorization: "Basic " + Buffer.from(process.env.TWILIO_SID + ":" + process.env.TWILIO_TOKEN).toString("base64") },
      body: new URLSearchParams({ To: ident, From: process.env.TWILIO_FROM, Body: msg }) });
    if (!r.ok) throw new Error("twilio " + r.status);
    return;
  }
  if (ch === "email" && mailer) { await mailer.sendMail({ from: process.env.MAIL_FROM, to: ident, subject: "کد ورود دست دو", text: msg }); return; }
  if (!PROD) { console.log("[DEV] code for", ident, "=", code); return; }
  throw new Error("provider not configured for " + ch);
}

const app = express();
if (PROD) app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: { directives: {
  defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
  fontSrc: ["https://fonts.gstatic.com"], imgSrc: ["'self'"], connectSrc: ["'self'"], objectSrc: ["'none'"],
  frameAncestors: ["'none'"], upgradeInsecureRequests: PROD ? [] : null } } }));
app.use(express.json({ limit: "10kb" }));
app.use(cookieParser());
app.use("/api", rateLimit({ windowMs: 60e3, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: "too_many" } }));
const authLimiter = rateLimit({ windowMs: 15 * 60e3, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: "too_many" } });
// CSRF: cookies are SameSite=Strict, and every state-changing call must carry this custom header.
app.use("/api", (req, res, next) => (req.method !== "GET" && req.get("X-Requested-With") !== "dastdo") ? res.status(403).json({ error: "csrf" }) : next());
app.use((req, res, next) => {
  req.user = null; const t = req.cookies.sid;
  if (typeof t === "string" && t.length === 64) { const s = db.prepare("SELECT user_id, exp FROM sessions WHERE th=?").get(sha(t)); if (s && s.exp > Date.now()) req.user = { id: s.user_id }; }
  next();
});
const needAuth = (req, res, next) => req.user ? next() : res.status(401).json({ error: "auth" });

app.post("/api/auth/request", authLimiter, (req, res) => {
  const ch = req.body.channel, ident = norm(ch, req.body.id);
  if (!ident) return res.status(400).json({ error: "invalid" });
  const now = Date.now(), o = db.prepare("SELECT * FROM otps WHERE ident=?").get(ident) || {};
  if (o.locked_until > now) return res.status(429).json({ error: "locked" });
  if (o.last_sent && now - o.last_sent < 60e3) return res.status(429).json({ error: "cooldown" });
  const inWin = o.window_start && now - o.window_start < 36e5, ws = inWin ? o.window_start : now, sends = inWin ? (o.sends || 0) : 0;
  if (sends >= 5) return res.status(429).json({ error: "too_many" });
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  db.prepare(`INSERT INTO otps(ident,hash,exp,tries,last_sent,sends,window_start,locked_until) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(ident) DO UPDATE SET hash=excluded.hash,exp=excluded.exp,tries=0,last_sent=excluded.last_sent,sends=excluded.sends,window_start=excluded.window_start`)
    .run(ident, hmac(code, ident), now + 300e3, 0, now, sends + 1, ws, o.locked_until || 0);
  sendCode(ch, ident, code).then(() => res.json({ ok: true }))
    .catch(e => { console.error("send failed:", e.message); res.status(502).json({ error: "send_failed" }); });
});

app.post("/api/auth/verify", authLimiter, (req, res) => {
  const ch = req.body.channel, ident = norm(ch, req.body.id), code = String(req.body.code || "").replace(/\D/g, ""), now = Date.now();
  const o = ident && db.prepare("SELECT * FROM otps WHERE ident=?").get(ident);
  if (o && o.locked_until > now) return res.status(429).json({ error: "locked" });
  if (!o || !o.hash || o.exp < now) return res.status(400).json({ error: "expired" });
  const tries = o.tries + 1;
  const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(hmac(code, ident)), Buffer.from(o.hash));
  if (!ok) {
    if (tries >= 3) db.prepare("UPDATE otps SET hash=NULL,tries=0,locked_until=? WHERE ident=?").run(now + 15 * 60e3, ident);
    else db.prepare("UPDATE otps SET tries=? WHERE ident=?").run(tries, ident);
    return res.status(400).json({ error: tries >= 3 ? "locked" : "bad_code", left: Math.max(0, 3 - tries) });
  }
  db.prepare("UPDATE otps SET hash=NULL,tries=0 WHERE ident=?").run(ident); // one-time use
  let u = db.prepare("SELECT id, banned FROM users WHERE ident=?").get(ident);
  if (u && u.banned) return res.status(403).json({ error: "banned" });
  if (!u) u = { id: db.prepare("INSERT INTO users(ident,created) VALUES(?,?)").run(ident, now).lastInsertRowid };
  const tok = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(sha(tok), u.id, now + 30 * 864e5);
  res.cookie("sid", tok, { httpOnly: true, secure: PROD, sameSite: "strict", maxAge: 30 * 864e5, path: "/" });
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  if (!req.user) return res.json({ user: null });
  res.json({ user: { ident: db.prepare("SELECT ident FROM users WHERE id=?").get(req.user.id).ident } });
});
app.post("/api/auth/logout", (req, res) => {
  const t = req.cookies.sid; if (typeof t === "string") db.prepare("DELETE FROM sessions WHERE th=?").run(sha(t));
  res.clearCookie("sid", { path: "/" }); res.json({ ok: true });
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 3, fields: 12 },
  fileFilter: (q, f, cb) => cb(null, /^image\//.test(f.mimetype)) });
const CONDS = ["نو", "مثل نو", "خوب", "قابل استفاده"];

app.get("/api/listings", (req, res) => {
  const uid = req.user ? req.user.id : 0;
  const rows = db.prepare("SELECT * FROM listings WHERE (hidden=0 OR user_id=?) AND user_id NOT IN (SELECT blocked_id FROM blocks WHERE user_id=?) ORDER BY id DESC LIMIT 200").all(uid, uid);
  res.json(rows.map(r => ({ id: r.id, t: r.t, p: r.p, c: r.c, v: r.v, s: r.s, d: r.d, img: JSON.parse(r.imgs || "[]"),
    ph: req.user ? r.ph : null, mine: !!req.user && req.user.id === r.user_id }))); // phone numbers are hidden from anonymous visitors
});

app.post("/api/listings", needAuth, upload.array("images", 3), async (req, res) => {
  const b = req.body, p = parseInt(b.p, 10), c = parseInt(b.c, 10), v = parseInt(b.v, 10), t = String(b.t || "").trim(), d = String(b.d || "").trim().slice(0, 300), ph = norm("phone", b.ph);
  if (!t || t.length > 60 || !(p >= 0 && p <= 1e9) || !(c >= 0 && c < 8) || !(v >= 0 && v < 10) || !CONDS.includes(b.s) || !ph) return res.status(400).json({ error: "invalid" });
  if (db.prepare("SELECT COUNT(*) n FROM listings WHERE user_id=? AND created>?").get(req.user.id, Date.now() - 864e5).n >= 10) return res.status(429).json({ error: "limit" });
  const saved = [];
  try {
    for (const f of req.files || []) {
      const name = crypto.randomBytes(16).toString("hex") + ".jpg"; // re-encoded: strips EXIF/GPS and any embedded payload
      await sharp(f.buffer).rotate().resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 75 }).toFile(path.join(UP, name));
      saved.push("/uploads/" + name);
    }
  } catch (e) { saved.forEach(s => fs.unlink(path.join(UP, path.basename(s)), () => {})); return res.status(400).json({ error: "invalid" }); }
  const r = db.prepare("INSERT INTO listings(user_id,t,p,c,v,s,d,ph,imgs,created) VALUES(?,?,?,?,?,?,?,?,?,?)").run(req.user.id, t, p, c, v, b.s, d, ph, JSON.stringify(saved), Date.now());
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.delete("/api/listings/:id", needAuth, (req, res) => {
  const r = db.prepare("SELECT * FROM listings WHERE id=? AND user_id=?").get(+req.params.id, req.user.id);
  if (!r) return res.status(404).json({ error: "not_found" });
  JSON.parse(r.imgs || "[]").forEach(s => fs.unlink(path.join(UP, path.basename(s)), () => {}));
  db.prepare("DELETE FROM listings WHERE id=?").run(r.id); res.json({ ok: true });
});

/* ---- safety: reports, blocking, account deletion, admin ---- */
const REASONS = ["scam", "illegal", "abuse", "other"];
app.post("/api/listings/:id/report", needAuth, (req, res) => {
  const l = db.prepare("SELECT id,user_id FROM listings WHERE id=?").get(+req.params.id);
  if (!l) return res.status(404).json({ error: "not_found" });
  if (l.user_id === req.user.id) return res.status(400).json({ error: "self" });
  const now = Date.now(), reason = REASONS.includes(req.body.reason) ? req.body.reason : "other";
  if (db.prepare("SELECT COUNT(*) n FROM reports WHERE reporter_id=? AND created>?").get(req.user.id, now - 864e5).n >= 20) return res.status(429).json({ error: "too_many" });
  db.prepare("INSERT OR IGNORE INTO reports VALUES(?,?,?,?)").run(l.id, req.user.id, reason, now);
  // 3 different reporters hide the ad automatically until an admin reviews it
  if (db.prepare("SELECT COUNT(*) n FROM reports WHERE listing_id=?").get(l.id).n >= 3) db.prepare("UPDATE listings SET hidden=1 WHERE id=?").run(l.id);
  res.json({ ok: true });
});
app.post("/api/listings/:id/block-seller", needAuth, (req, res) => {
  const l = db.prepare("SELECT user_id FROM listings WHERE id=?").get(+req.params.id);
  if (!l) return res.status(404).json({ error: "not_found" });
  if (l.user_id === req.user.id) return res.status(400).json({ error: "self" });
  db.prepare("INSERT OR IGNORE INTO blocks VALUES(?,?)").run(req.user.id, l.user_id);
  res.json({ ok: true });
});
function eraseUser(uid) {
  db.transaction(() => {
    db.prepare("SELECT imgs FROM listings WHERE user_id=?").all(uid).forEach(r => JSON.parse(r.imgs || "[]").forEach(s => fs.unlink(path.join(UP, path.basename(s)), () => {})));
    const u = db.prepare("SELECT ident, banned FROM users WHERE id=?").get(uid);
    db.prepare("DELETE FROM listings WHERE user_id=?").run(uid);
    db.prepare("DELETE FROM sessions WHERE user_id=?").run(uid);
    db.prepare("DELETE FROM reports WHERE reporter_id=?").run(uid);
    db.prepare("DELETE FROM blocks WHERE user_id=? OR blocked_id=?").run(uid, uid);
    if (u && !u.banned) { db.prepare("DELETE FROM otps WHERE ident=?").run(u.ident); db.prepare("DELETE FROM users WHERE id=?").run(uid); } // banned users keep their row so a ban cannot be dodged by deleting
  })();
}
app.post("/api/account/delete", needAuth, (req, res) => {
  if (req.body.confirm !== true) return res.status(400).json({ error: "invalid" });
  eraseUser(req.user.id); res.clearCookie("sid", { path: "/" }); res.json({ ok: true });
});
const ADMIN = process.env.ADMIN_TOKEN || "";
const adminOnly = (req, res, next) => {
  const t = (req.get("Authorization") || "").replace(/^Bearer /, "");
  if (ADMIN.length < 32 || !crypto.timingSafeEqual(Buffer.from(sha(t)), Buffer.from(sha(ADMIN)))) return res.status(404).end();
  next();
};
app.use("/admin", authLimiter);
app.get("/admin/reports", adminOnly, (req, res) => res.json(db.prepare(
  "SELECT l.id, l.user_id, l.t, l.d, l.hidden, COUNT(r.reporter_id) reports, GROUP_CONCAT(DISTINCT r.reason) reasons FROM listings l JOIN reports r ON r.listing_id=l.id GROUP BY l.id ORDER BY reports DESC LIMIT 100").all()));
app.post("/admin/listings/:id/:action", adminOnly, (req, res) => {
  const id = +req.params.id, a = req.params.action;
  if (a === "hide" || a === "restore") db.prepare("UPDATE listings SET hidden=? WHERE id=?").run(a === "hide" ? 1 : 0, id);
  else if (a === "delete") { const r = db.prepare("SELECT imgs FROM listings WHERE id=?").get(id); if (r) JSON.parse(r.imgs || "[]").forEach(s => fs.unlink(path.join(UP, path.basename(s)), () => {})); db.prepare("DELETE FROM listings WHERE id=?").run(id); }
  else return res.status(400).json({ error: "invalid" });
  res.json({ ok: true });
});
app.post("/admin/users/:id/ban", adminOnly, (req, res) => {
  const id = +req.params.id; db.prepare("UPDATE users SET banned=1 WHERE id=?").run(id); eraseUser(id); res.json({ ok: true });
});

app.use("/uploads", express.static(UP, { index: false, maxAge: "7d" }));
// Flat layout: only these exact files are served (never the whole folder, so server.js/.env/data.db stay private)
const PAGES = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/privacy.html": "privacy.html", "/terms.html": "terms.html" };
app.get(Object.keys(PAGES), (req, res) => res.sendFile(path.join(__dirname, PAGES[req.path])));
app.listen(+process.env.PORT || 3000, () => console.log("Dast-e Do running on :" + (process.env.PORT || 3000)));

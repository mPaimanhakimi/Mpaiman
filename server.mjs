import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import cookieParser from "cookie-parser";
import multer from "multer";
import pg from "pg";
import nodemailer from "nodemailer";
import crypto from "node:crypto";
import { getConnectionString } from "@netlify/database";
import { getStore } from "@netlify/blobs";

pg.types.setTypeParser(20, (v) => parseInt(v, 10)); // BIGINT / COUNT(*) -> JS number

const SECRET = process.env.OTP_SECRET || "";
const DEV = process.env.DEV_CODES === "1";            // 1 = print login codes in the server log instead of sending them
const SMS = process.env.SMS_PROVIDER || "console", MAIL = process.env.MAIL_PROVIDER || "console";
const ADMIN = process.env.ADMIN_TOKEN || "";

let _store; const store = () => (_store ??= getStore("uploads")); // Netlify Blobs: listing photos (created on first use)
let _pool;
const getPool = () => {
  if (!_pool) { _pool = new pg.Pool({ connectionString: getConnectionString(), max: 5, idleTimeoutMillis: 20000 }); _pool.on("error", (e) => console.error("pg pool error:", e.message)); }
  return _pool;
};
const q = (text, params = []) => getPool().query(text, params);
const one = async (text, params = []) => (await q(text, params)).rows[0];

const SCHEMA = /*SCHEMA-START*/ `
CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, ident TEXT UNIQUE NOT NULL, created BIGINT NOT NULL, banned INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS otps(ident TEXT PRIMARY KEY, hash TEXT, exp BIGINT, tries INTEGER NOT NULL DEFAULT 0, last_sent BIGINT, sends INTEGER NOT NULL DEFAULT 0, window_start BIGINT, locked_until BIGINT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(th TEXT PRIMARY KEY, user_id INTEGER NOT NULL, exp BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS listings(id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, t TEXT, p BIGINT, c INTEGER, v INTEGER, s TEXT, d TEXT, ph TEXT, imgs TEXT, created BIGINT, hidden INTEGER NOT NULL DEFAULT 0, featured_until BIGINT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS reports(listing_id INTEGER, reporter_id INTEGER, reason TEXT, created BIGINT, PRIMARY KEY(listing_id, reporter_id));
CREATE TABLE IF NOT EXISTS blocks(user_id INTEGER, blocked_id INTEGER, PRIMARY KEY(user_id, blocked_id));
` /*SCHEMA-END*/;
let _ready;
const ready = () => (_ready ??= q(SCHEMA).catch((e) => { console.error("schema check failed:", e.message); _ready = null; })); // no-op when the migration already created the tables

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const hmac = (code, ident) => { if (SECRET.length < 32) throw new Error("OTP_SECRET is missing or shorter than 32 characters"); return crypto.createHmac("sha256", SECRET).update(ident + "|" + code).digest("hex"); };
let sharpMod; // loaded only when a photo is uploaded, so a native-module problem can never stop the server from starting
const getSharp = async () => (sharpMod ??= (await import("sharp")).default);
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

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
  if (DEV) { console.log("[DEV] code for", ident, "=", code); return; }
  throw new Error("provider not configured for " + ch);
}

const app = express();
app.set("trust proxy", true);
app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false })); // page CSP comes from dist/_headers
app.use(express.json({ limit: "10kb" }));
app.use(cookieParser());
const clean = (e) => String((e && e.message) || e).replace(/postgres(ql)?:\/\/\S+/gi, "[url]").slice(0, 200);
app.get("/api/health", ah(async (req, res) => {
  const out = { node: process.version, otpSecretOk: SECRET.length >= 32, devCodes: DEV, db: "?", blobs: "?" };
  try { await getPool().query("SELECT 1"); out.db = "ok"; } catch (e) { out.db = clean(e); }
  try { await store().get("health-check"); out.blobs = "ok"; } catch (e) { out.blobs = clean(e); }
  res.json(out);
}));
const ipKey = (req) => req.get("x-nf-client-connection-ip") || (req.get("x-forwarded-for") || "").split(",")[0].trim() || req.ip || "unknown";
const limiter = (windowMs, limit) => rateLimit({ windowMs, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: ipKey, validate: false, message: { error: "too_many" } });
app.use("/api", limiter(60e3, 120));
const authLimiter = limiter(15 * 60e3, 20);
// CSRF: SameSite=Strict cookie + required custom header on every write request
app.use("/api", (req, res, next) => (req.method !== "GET" && req.get("X-Requested-With") !== "dastdo") ? res.status(403).json({ error: "csrf" }) : next());
app.use(ah(async (req, res, next) => { await ready(); next(); }));
app.use(ah(async (req, res, next) => {
  req.user = null; const t = req.cookies.sid;
  if (typeof t === "string" && t.length === 64) {
    const s = await one("SELECT user_id, exp FROM sessions WHERE th=$1", [sha(t)]);
    if (s && s.exp > Date.now()) req.user = { id: s.user_id };
  }
  next();
}));
const needAuth = (req, res, next) => req.user ? next() : res.status(401).json({ error: "auth" });

app.post("/api/auth/request", authLimiter, ah(async (req, res) => {
  const ch = req.body.channel, ident = norm(ch, req.body.id);
  if (!ident) return res.status(400).json({ error: "invalid" });
  const now = Date.now(), o = (await one("SELECT * FROM otps WHERE ident=$1", [ident])) || {};
  if (o.locked_until > now) return res.status(429).json({ error: "locked" });
  if (o.last_sent && now - o.last_sent < 60e3) return res.status(429).json({ error: "cooldown" });
  const inWin = o.window_start && now - o.window_start < 36e5, ws = inWin ? o.window_start : now, sends = inWin ? (o.sends || 0) : 0;
  if (sends >= 5) return res.status(429).json({ error: "too_many" });
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  await q(`INSERT INTO otps(ident,hash,exp,tries,last_sent,sends,window_start,locked_until) VALUES($1,$2,$3,0,$4,$5,$6,$7)
    ON CONFLICT(ident) DO UPDATE SET hash=EXCLUDED.hash, exp=EXCLUDED.exp, tries=0, last_sent=EXCLUDED.last_sent, sends=EXCLUDED.sends, window_start=EXCLUDED.window_start`,
    [ident, hmac(code, ident), now + 300e3, now, sends + 1, ws, o.locked_until || 0]);
  q("DELETE FROM sessions WHERE exp<$1", [now]).catch(() => {});
  try { await sendCode(ch, ident, code); res.json({ ok: true }); }
  catch (e) { console.error("send failed:", e.message); res.status(502).json({ error: "send_failed" }); }
}));

app.post("/api/auth/verify", authLimiter, ah(async (req, res) => {
  const ch = req.body.channel, ident = norm(ch, req.body.id), code = String(req.body.code || "").replace(/\D/g, ""), now = Date.now();
  const o = ident && await one("SELECT * FROM otps WHERE ident=$1", [ident]);
  if (o && o.locked_until > now) return res.status(429).json({ error: "locked" });
  if (!o || !o.hash || o.exp < now) return res.status(400).json({ error: "expired" });
  const tries = o.tries + 1;
  const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(hmac(code, ident)), Buffer.from(o.hash));
  if (!ok) {
    if (tries >= 3) await q("UPDATE otps SET hash=NULL, tries=0, locked_until=$1 WHERE ident=$2", [now + 15 * 60e3, ident]);
    else await q("UPDATE otps SET tries=$1 WHERE ident=$2", [tries, ident]);
    return res.status(400).json({ error: tries >= 3 ? "locked" : "bad_code", left: Math.max(0, 3 - tries) });
  }
  await q("UPDATE otps SET hash=NULL, tries=0 WHERE ident=$1", [ident]); // one-time use
  let u = await one("SELECT id, banned FROM users WHERE ident=$1", [ident]);
  if (u && u.banned) return res.status(403).json({ error: "banned" });
  if (!u) u = await one("INSERT INTO users(ident,created) VALUES($1,$2) RETURNING id", [ident, now]);
  const tok = crypto.randomBytes(32).toString("hex");
  await q("INSERT INTO sessions(th,user_id,exp) VALUES($1,$2,$3)", [sha(tok), u.id, now + 30 * 864e5]);
  res.cookie("sid", tok, { httpOnly: true, secure: req.secure, sameSite: "strict", maxAge: 30 * 864e5, path: "/" });
  res.json({ ok: true });
}));

app.get("/api/me", ah(async (req, res) => {
  if (!req.user) return res.json({ user: null });
  res.json({ user: { ident: (await one("SELECT ident FROM users WHERE id=$1", [req.user.id])).ident } });
}));
app.post("/api/auth/logout", ah(async (req, res) => {
  const t = req.cookies.sid; if (typeof t === "string") await q("DELETE FROM sessions WHERE th=$1", [sha(t)]);
  res.clearCookie("sid", { path: "/" }); res.json({ ok: true });
}));
app.get("/api/config", (req, res) => res.json({ support: (process.env.SUPPORT_WHATSAPP || "").replace(/\D/g, "") }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 3, fields: 12 },
  fileFilter: (q2, f, cb) => cb(null, /^image\//.test(f.mimetype)) });
const CONDS = ["نو", "مثل نو", "خوب", "قابل استفاده"];
const delPhotos = (imgsJson) => JSON.parse(imgsJson || "[]").forEach((s) => store().delete(String(s).split("/").pop()).catch(() => {}));

app.get("/api/listings", ah(async (req, res) => {
  const uid = req.user ? req.user.id : 0;
  const rows = (await q(`SELECT * FROM listings WHERE (hidden=0 OR user_id=$1) AND user_id NOT IN (SELECT blocked_id FROM blocks WHERE user_id=$2)
    ORDER BY (featured_until > $3) DESC, id DESC LIMIT 200`, [uid, uid, Date.now()])).rows;
  res.json(rows.map((r) => ({ id: r.id, t: r.t, p: r.p, c: r.c, v: r.v, s: r.s, d: r.d, img: JSON.parse(r.imgs || "[]"),
    ph: req.user ? r.ph : null, mine: !!req.user && req.user.id === r.user_id, vip: r.featured_until > Date.now() }))); // phone hidden from anonymous visitors
}));

app.post("/api/listings", needAuth, upload.array("images", 3), ah(async (req, res) => {
  const b = req.body, p = parseInt(b.p, 10), c = parseInt(b.c, 10), v = parseInt(b.v, 10), t = String(b.t || "").trim(), d = String(b.d || "").trim().slice(0, 300), ph = norm("phone", b.ph);
  if (!t || t.length > 60 || !(p >= 0 && p <= 1e9) || !(c >= 0 && c < 8) || !(v >= 0 && v < 10) || !CONDS.includes(b.s) || !ph) return res.status(400).json({ error: "invalid" });
  if ((await one("SELECT COUNT(*) n FROM listings WHERE user_id=$1 AND created>$2", [req.user.id, Date.now() - 864e5])).n >= 10) return res.status(429).json({ error: "limit" });
  const saved = [];
  try {
    const sharp = (req.files || []).length ? await getSharp() : null;
    for (const f of req.files || []) {
      const name = crypto.randomBytes(16).toString("hex") + ".jpg"; // re-encoded: strips EXIF/GPS and any embedded payload
      const out = await sharp(f.buffer).rotate().resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
      await store().set(name, toAB(out));
      saved.push("/uploads/" + name);
    }
  } catch (e) { saved.forEach((s) => store().delete(s.split("/").pop()).catch(() => {})); return res.status(400).json({ error: "invalid" }); }
  const r = await one("INSERT INTO listings(user_id,t,p,c,v,s,d,ph,imgs,created) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
    [req.user.id, t, p, c, v, b.s, d, ph, JSON.stringify(saved), Date.now()]);
  res.json({ ok: true, id: r.id, photos: saved.length });
}));

app.delete("/api/listings/:id", needAuth, ah(async (req, res) => {
  const r = await one("SELECT * FROM listings WHERE id=$1 AND user_id=$2", [+req.params.id || 0, req.user.id]);
  if (!r) return res.status(404).json({ error: "not_found" });
  delPhotos(r.imgs); await q("DELETE FROM listings WHERE id=$1", [r.id]); res.json({ ok: true });
}));

/* ---- safety: reports, blocking, account deletion ---- */
const REASONS = ["scam", "illegal", "abuse", "other"];
app.post("/api/listings/:id/report", needAuth, ah(async (req, res) => {
  const l = await one("SELECT id, user_id FROM listings WHERE id=$1", [+req.params.id || 0]);
  if (!l) return res.status(404).json({ error: "not_found" });
  if (l.user_id === req.user.id) return res.status(400).json({ error: "self" });
  const now = Date.now(), reason = REASONS.includes(req.body.reason) ? req.body.reason : "other";
  if ((await one("SELECT COUNT(*) n FROM reports WHERE reporter_id=$1 AND created>$2", [req.user.id, now - 864e5])).n >= 20) return res.status(429).json({ error: "too_many" });
  await q("INSERT INTO reports(listing_id,reporter_id,reason,created) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [l.id, req.user.id, reason, now]);
  // 3 different reporters hide the ad automatically until an admin reviews it
  if ((await one("SELECT COUNT(*) n FROM reports WHERE listing_id=$1", [l.id])).n >= 3) await q("UPDATE listings SET hidden=1 WHERE id=$1", [l.id]);
  res.json({ ok: true });
}));
app.post("/api/listings/:id/block-seller", needAuth, ah(async (req, res) => {
  const l = await one("SELECT user_id FROM listings WHERE id=$1", [+req.params.id || 0]);
  if (!l) return res.status(404).json({ error: "not_found" });
  if (l.user_id === req.user.id) return res.status(400).json({ error: "self" });
  await q("INSERT INTO blocks(user_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [req.user.id, l.user_id]);
  res.json({ ok: true });
}));

async function eraseUser(uid) {
  const imgs = (await q("SELECT imgs FROM listings WHERE user_id=$1", [uid])).rows;
  const u = await one("SELECT ident, banned FROM users WHERE id=$1", [uid]);
  const c = await getPool().connect();
  try {
    await c.query("BEGIN");
    await c.query("DELETE FROM listings WHERE user_id=$1", [uid]);
    await c.query("DELETE FROM sessions WHERE user_id=$1", [uid]);
    await c.query("DELETE FROM reports WHERE reporter_id=$1", [uid]);
    await c.query("DELETE FROM blocks WHERE user_id=$1 OR blocked_id=$1", [uid]);
    if (u && !u.banned) { await c.query("DELETE FROM otps WHERE ident=$1", [u.ident]); await c.query("DELETE FROM users WHERE id=$1", [uid]); } // banned users keep their row so a ban cannot be dodged
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  imgs.forEach((r) => delPhotos(r.imgs));
}
app.post("/api/account/delete", needAuth, ah(async (req, res) => {
  if (req.body.confirm !== true) return res.status(400).json({ error: "invalid" });
  await eraseUser(req.user.id); res.clearCookie("sid", { path: "/" }); res.json({ ok: true });
}));

/* ---- admin (Bearer token) ---- */
const adminOnly = (req, res, next) => {
  const t = (req.get("Authorization") || "").replace(/^Bearer /, "");
  if (ADMIN.length < 32 || !crypto.timingSafeEqual(Buffer.from(sha(t)), Buffer.from(sha(ADMIN)))) return res.status(404).end();
  next();
};
app.use("/admin", authLimiter);
app.get("/admin/reports", adminOnly, ah(async (req, res) => res.json((await q(
  "SELECT l.id, l.user_id, l.t, l.d, l.hidden, COUNT(r.reporter_id) reports, STRING_AGG(DISTINCT r.reason, ',') reasons FROM listings l JOIN reports r ON r.listing_id=l.id GROUP BY l.id ORDER BY reports DESC LIMIT 100")).rows)));
app.post("/admin/listings/:id/feature/:days", adminOnly, ah(async (req, res) => {
  const id = +req.params.id || 0, days = Math.min(Math.max(parseInt(req.params.days, 10) || 0, 0), 365), now = Date.now();
  const r = await one("SELECT featured_until FROM listings WHERE id=$1", [id]);
  if (!r) return res.status(404).json({ error: "not_found" });
  const until = days === 0 ? 0 : Math.max(now, r.featured_until || 0) + days * 864e5; // days=0 removes the feature
  await q("UPDATE listings SET featured_until=$1 WHERE id=$2", [until, id]);
  res.json({ ok: true, until });
}));
app.post("/admin/listings/:id/:action", adminOnly, ah(async (req, res) => {
  const id = +req.params.id || 0, a = req.params.action;
  if (a === "hide" || a === "restore") await q("UPDATE listings SET hidden=$1 WHERE id=$2", [a === "hide" ? 1 : 0, id]);
  else if (a === "delete") { const r = await one("SELECT imgs FROM listings WHERE id=$1", [id]); if (r) delPhotos(r.imgs); await q("DELETE FROM listings WHERE id=$1", [id]); }
  else return res.status(400).json({ error: "invalid" });
  res.json({ ok: true });
}));
app.post("/admin/users/:id/ban", adminOnly, ah(async (req, res) => {
  const id = +req.params.id || 0; await q("UPDATE users SET banned=1 WHERE id=$1", [id]); await eraseUser(id); res.json({ ok: true });
}));

/* ---- listing photos (stored in Netlify Blobs) ---- */
app.get("/uploads/:name", ah(async (req, res) => {
  if (!/^[a-f0-9]{32}\.jpg$/.test(req.params.name)) return res.status(404).end();
  const ab = await store().get(req.params.name, { type: "arrayBuffer" });
  if (!ab) return res.status(404).end();
  res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800, immutable" });
  res.send(Buffer.from(ab));
}));

app.use((err, req, res, next) => {
  console.error("error:", err && err.message);
  res.status(err && err.code === "LIMIT_FILE_SIZE" ? 413 : 500).json({ error: "invalid" });
});
app.listen(process.env.PORT);

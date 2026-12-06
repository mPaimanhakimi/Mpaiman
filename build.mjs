// Flat repo -> Netlify layout (so everything can be uploaded to GitHub from a phone, without folders).
import fs from "node:fs";
import path from "node:path";

const put = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };

// 1) static site
for (const f of ["index.html", "app.js", "privacy.html", "terms.html"]) {
  fs.mkdirSync("dist", { recursive: true });
  fs.copyFileSync(f, path.join("dist", f));
}
put("dist/_headers", `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: same-origin
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'
`);

// 2) server entry file
fs.mkdirSync("netlify/server", { recursive: true });
fs.copyFileSync("server.mjs", "netlify/server/index.mjs");

// 3) database migrations live in the repo at netlify/database/migrations/<version>_<name>/migration.sql.
// Applied migrations must never be edited, renamed or regenerated; add new ones for schema changes.
if (!fs.existsSync("netlify/database/migrations/20261207000000_init/migration.sql"))
  throw new Error("missing applied migration netlify/database/migrations/20261207000000_init/migration.sql");
console.log("build ok: dist/, netlify/server/index.mjs, netlify/database/migrations/");

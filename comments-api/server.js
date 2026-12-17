// Comment service for danielpbarron.com. No dependencies: Node's built-in
// http server and SQLite. Data lives in $DATA_DIR/comments.db (a Railway volume).
"use strict";
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, "data");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "https://danielpbarron.com,https://www.danielpbarron.com")
  .split(",").map(s => s.trim()).filter(Boolean);
const SALT = process.env.IP_SALT || ADMIN_PASSWORD || "dev-salt";
const MIN_FILL_MS = 3000;            // faster than this is a bot
const RATE_MAX = 5;                  // comments per IP ...
const RATE_WINDOW_MS = 10 * 60e3;    // ... per 10 minutes
const LIMITS = { name: 60, website: 200, body: 5000, post: 300 };

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "comments.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post TEXT NOT NULL,
    name TEXT,
    website TEXT,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'published',  -- published | pending | hidden
    ip_hash TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
  );
  CREATE INDEX IF NOT EXISTS comments_post ON comments(post, status, created_at);
`);
const q = {
  list: db.prepare("SELECT id, name, website, body, created_at FROM comments WHERE post = ? AND status = 'published' ORDER BY created_at, id"),
  insert: db.prepare("INSERT INTO comments (post, name, website, body, status, ip_hash) VALUES (?, ?, ?, ?, ?, ?)"),
  recentByIp: db.prepare("SELECT COUNT(*) AS n FROM comments WHERE ip_hash = ? AND created_at > ?"),
  dupe: db.prepare("SELECT id FROM comments WHERE post = ? AND body = ? AND created_at > ?"),
  all: db.prepare("SELECT * FROM comments ORDER BY (status = 'pending') DESC, created_at DESC, id DESC LIMIT 500"),
  setStatus: db.prepare("UPDATE comments SET status = ? WHERE id = ?"),
  del: db.prepare("DELETE FROM comments WHERE id = ?"),
};

const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const ipOf = req => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
const hashIp = ip => crypto.createHash("sha256").update(SALT + "|" + ip).digest("hex").slice(0, 32);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n").trim().slice(0, max);
const LINK_RE = /(https?:\/\/|www\.|\[url|<a\s)/i;

function normalizeWebsite(raw) {
  let s = clean(raw, LIMITS.website);
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) return null;
    return u.href;
  } catch { return null; }
}

function corsHeaders(req) {
  const o = req.headers.origin;
  if (o && ALLOWED_ORIGINS.includes(o)) return { "Access-Control-Allow-Origin": o, "Vary": "Origin", "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" };
  return { "Vary": "Origin" };
}
function send(res, status, body, headers = {}) {
  const isStr = typeof body === "string";
  res.writeHead(status, { "Content-Type": isStr ? "text/html; charset=utf-8" : "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}
function readBody(req, max = 20000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", c => { data += c; if (data.length > max) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function createComment(req, res, cors) {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return send(res, 403, { error: "Comments can only be posted from the blog." }, cors);
  let f;
  try { f = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: "Bad request." }, cors); }
  if (!f || typeof f !== "object") return send(res, 400, { error: "Bad request." }, cors);

  // Bots: honeypot field filled in, or the form sent too fast. Pretend it worked.
  const elapsed = Date.now() - Number(f.started || 0);
  if (f.homepage || !(elapsed >= MIN_FILL_MS)) return send(res, 200, { ok: true, status: "pending" }, cors);

  const post = clean(f.post, LIMITS.post);
  const name = clean(f.name, LIMITS.name).replace(/\s+/g, " ");
  const body = clean(f.body, LIMITS.body);
  const website = name ? normalizeWebsite(f.website) : "";
  if (!/^\/[\w\-./%]*$/.test(post)) return send(res, 400, { error: "Unknown post." }, cors);
  if (body.length < 2) return send(res, 400, { error: "Please write a comment." }, cors);
  if (website === null) return send(res, 400, { error: "That website address doesn't look right." }, cors);

  const ipHash = hashIp(ipOf(req));
  if (q.recentByIp.get(ipHash, iso(Date.now() - RATE_WINDOW_MS)).n >= RATE_MAX)
    return send(res, 429, { error: "You've posted several comments in a short time. Please wait a few minutes." }, cors);
  if (q.dupe.get(post, body, iso(Date.now() - 24 * 3600e3)))
    return send(res, 409, { error: "That comment is already posted." }, cors);

  // Links inside the comment text wait for Daniel's approval.
  const status = LINK_RE.test(body) || LINK_RE.test(name) ? "pending" : "published";
  const r = q.insert.run(post, name || null, website || null, body, status, ipHash);
  const comment = { id: Number(r.lastInsertRowid), name: name || null, website: website || null, body, created_at: iso(Date.now()) };
  return send(res, 201, { ok: true, status, comment: status === "published" ? comment : undefined }, cors);
}

// ---- Moderation page (password protected, HTTP Basic auth) ----
function authed(req) {
  if (!ADMIN_PASSWORD) return false;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || "");
  if (!m) return false;
  const pass = Buffer.from(m[1], "base64").toString().split(":").slice(1).join(":");
  const a = Buffer.from(pass), b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function adminPage(flash) {
  const rows = q.all.all().map(c => `
    <tr class="${c.status}">
      <td><b>${esc(c.name || "Anonymous")}</b>${c.website ? `<br><a href="${esc(c.website)}" rel="nofollow ugc noopener" target="_blank">${esc(c.website)}</a>` : ""}
        <div class="meta">${esc(c.created_at.replace("T", " ").replace("Z", " UTC"))}<br><a href="https://danielpbarron.com${esc(c.post)}#comments" target="_blank">${esc(c.post)}</a></div></td>
      <td><div class="body">${esc(c.body)}</div></td>
      <td><span class="st">${c.status}</span>
        <form method="post">
          <input type="hidden" name="id" value="${c.id}">
          ${c.status !== "published" ? `<button name="action" value="publish">Publish</button>` : ""}
          ${c.status !== "hidden" ? `<button name="action" value="hide">Hide</button>` : ""}
          <button name="action" value="delete" class="danger">Delete</button>
        </form></td>
    </tr>`).join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Comments · moderation</title><style>
:root{--bg:#f4f2fc;--text:#1b1b1f;--muted:#64646e;--rule:#dfdbf1;--accent:#5a4fcf;--soft:#e9e6f8}
@media (prefers-color-scheme:dark){:root{--bg:#17162a;--text:#e8e8f0;--muted:#9a9ca5;--rule:#2f2c4a;--accent:#b3aef5;--soft:#232140}}
body{margin:0;border-top:5px solid var(--accent);background:var(--bg);color:var(--text);font:15px/1.5 Inter,-apple-system,system-ui,sans-serif}
main{max-width:70rem;margin:0 auto;padding:1.5rem 1rem}h1{font-size:1.3rem}a{color:var(--accent)}
table{width:100%;border-collapse:collapse}td{vertical-align:top;padding:.75rem .5rem;border-top:1px solid var(--rule)}
td:first-child{width:14rem;word-break:break-all}td:last-child{width:9rem}.body{white-space:pre-wrap}.meta{color:var(--muted);font-size:.8rem;margin-top:.3rem}
tr.pending{background:var(--soft)}tr.hidden{opacity:.5}.st{font-size:.75rem;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
button{font:inherit;font-size:.8rem;margin:.25rem .25rem 0 0;padding:.3rem .6rem;border:1px solid var(--accent);background:none;color:var(--accent);border-radius:4px;cursor:pointer}
button.danger{border-color:#c0392b;color:#c0392b}.flash{background:var(--soft);padding:.5rem .75rem;border-radius:4px}
@media (max-width:40rem){td{display:block;width:auto!important;border:0}tr{display:block;border-top:1px solid var(--rule)}}
</style></head><body><main><h1>Comments on danielpbarron.com</h1>
<p>Comments that contain links wait here as <b>pending</b> until you publish them. Everything else appears on the blog right away; hide or delete anything you don't want.</p>
${flash ? `<p class="flash">${esc(flash)}</p>` : ""}
<table>${rows || "<tr><td colspan=3>No comments yet.</td></tr>"}</table></main></body></html>`;
}
async function admin(req, res) {
  if (!authed(req)) return send(res, 401, "Password required.", { "WWW-Authenticate": 'Basic realm="Comment moderation", charset="UTF-8"' });
  const sec = { "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" };
  if (req.method === "POST") {
    const host = req.headers.host;
    const o = req.headers.origin;
    if (o && o !== "null" && new URL(o).host !== host) return send(res, 403, "Bad origin.");
    const p = new URLSearchParams(await readBody(req));
    const id = Number(p.get("id")), action = p.get("action");
    if (action === "delete") q.del.run(id);
    else if (action === "publish") q.setStatus.run("published", id);
    else if (action === "hide") q.setStatus.run("hidden", id);
    res.writeHead(303, { Location: "/admin" }); return res.end();
  }
  return send(res, 200, adminPage(), sec);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const cors = corsHeaders(req);
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    if (url.pathname === "/api/comments") {
      if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
      if (req.method === "GET") {
        const post = clean(url.searchParams.get("post"), LIMITS.post);
        return send(res, 200, { comments: q.list.all(post) }, { ...cors, "Cache-Control": "no-store" });
      }
      if (req.method === "POST") return await createComment(req, res, cors);
    }
    if (url.pathname === "/admin") return await admin(req, res);
    if (url.pathname === "/") return send(res, 200, "Comment service for <a href=\"https://danielpbarron.com\">danielpbarron.com</a>.");
    return send(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: "Something went wrong." });
  }
});
server.listen(PORT, () => console.log(`comments listening on ${PORT}, data in ${DATA_DIR}`));

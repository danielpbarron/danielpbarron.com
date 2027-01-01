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
// Added later: links from other sites (webmention / pingback / trackback).
for (const [col, type] of [["kind", "TEXT NOT NULL DEFAULT 'comment'"], ["source_url", "TEXT"], ["source_title", "TEXT"]]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('comments') WHERE name = ?").get(col)) db.exec(`ALTER TABLE comments ADD COLUMN ${col} ${type}`);
}
db.exec("CREATE INDEX IF NOT EXISTS comments_source ON comments(post, source_url)");
// Watch list progress (danielpbarron.com/watch-list/), one record, kept apart from comments.
db.exec(`CREATE TABLE IF NOT EXISTS watch_state (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
)`);
const q = {
  list: db.prepare("SELECT id, kind, name, website, body, source_url, source_title, created_at FROM comments WHERE post = ? AND status = 'published' ORDER BY created_at, id"),
  // Unlisted drafts (/preview/...) stay out of the public feed.
  feed: db.prepare("SELECT id, post, kind, name, website, body, source_url, source_title, created_at FROM comments WHERE status = 'published' AND post NOT LIKE '/preview/%' ORDER BY created_at DESC, id DESC LIMIT 50"),
  insert: db.prepare("INSERT INTO comments (post, name, website, body, status, ip_hash) VALUES (?, ?, ?, ?, ?, ?)"),
  recentByIp: db.prepare("SELECT COUNT(*) AS n FROM comments WHERE ip_hash = ? AND created_at > ?"),
  dupe: db.prepare("SELECT id FROM comments WHERE post = ? AND body = ? AND created_at > ?"),
  insertMention: db.prepare("INSERT INTO comments (post, kind, name, website, body, source_url, source_title, status, ip_hash) VALUES (?, 'mention', ?, ?, ?, ?, ?, 'pending', ?)"),
  findMention: db.prepare("SELECT id, status FROM comments WHERE post = ? AND source_url = ?"),
  updateMention: db.prepare("UPDATE comments SET name = ?, website = ?, body = ?, source_title = ? WHERE id = ?"),
  byId: db.prepare("SELECT * FROM comments WHERE id = ?"),
  all: db.prepare("SELECT * FROM comments ORDER BY (status = 'pending') DESC, created_at DESC, id DESC LIMIT 500"),
  setStatus: db.prepare("UPDATE comments SET status = ? WHERE id = ?"),
  del: db.prepare("DELETE FROM comments WHERE id = ?"),
  watchGet: db.prepare("SELECT data, rev, updated_at FROM watch_state WHERE id = 'main'"),
  watchPut: db.prepare("INSERT INTO watch_state (id, data, rev) VALUES ('main', ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, rev = excluded.rev, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')"),
};

const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const ipOf = req => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
const hashIp = ip => crypto.createHash("sha256").update(SALT + "|" + ip).digest("hex").slice(0, 32);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n").trim().slice(0, max);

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

  // Every comment waits for Daniel's approval.
  const r = q.insert.run(post, name || null, website || null, body, "pending", ipHash);
  notify(Number(r.lastInsertRowid));
  return send(res, 201, { ok: true, status: "pending" }, cors);
}

// ---- Moderation page (password protected, HTTP Basic auth) ----
// Daniel's owner password (set from the watch list) unlocks this page. Until he sets it, the
// old ADMIN_PASSWORD still works. Wrong tries count toward the same lockout as the watch list.
// Signing in on the dashboard also opens this page: the dashboard posts its session to
// /admin/session, which keeps it in a private cookie. A password change signs it out too.
const ADMIN_COOKIE = "wl_admin";
function cookieTok(req) {
  const m = new RegExp("(?:^|;\\s*)" + ADMIN_COOKIE + "=([0-9a-f]{64})").exec(req.headers.cookie || "");
  return m ? m[1] : null;
}
async function adminSession(req, res) {
  if (req.method !== "POST") { res.writeHead(303, { Location: "/admin" }); return res.end(); }
  const o = req.headers.origin;
  if (!o || !ALLOWED_ORIGINS.includes(o)) return send(res, 403, "Bad origin.");
  const t = new URLSearchParams(await readBody(req)).get("token");
  const h = { Location: "/admin", "Cache-Control": "no-store" };
  if (sessionOk(t)) h["Set-Cookie"] = `${ADMIN_COOKIE}=${t}; Path=/admin; Max-Age=${60 * 60 * 24 * 90}; HttpOnly; Secure; SameSite=Lax`;
  res.writeHead(303, h); return res.end();
}
function authed(req) {
  if (sessionOk(cookieTok(req))) return { ok: true };
  const m = /^Basic (.+)$/.exec(req.headers.authorization || "");
  if (!m) return { ok: false };
  const pass = Buffer.from(m[1], "base64").toString().split(":").slice(1).join(":");
  return checkPw(pass, "admin");
}
function adminPage(flash) {
  const rows = q.all.all().map(c => `
    <tr class="${c.status}">
      <td>${c.kind === "mention" ? `<b>Link from another site</b><br><a href="${esc(c.source_url)}" rel="nofollow ugc noopener" target="_blank">${esc(c.source_title || c.source_url)}</a>${c.name ? `<br>${esc(c.name)}` : ""}` : `<b>${esc(c.name || "Anonymous")}</b>${c.website ? `<br><a href="${esc(c.website)}" rel="nofollow ugc noopener" target="_blank">${esc(c.website)}</a>` : ""}`}
        <div class="meta">${esc(c.created_at.replace("T", " ").replace("Z", " UTC"))}<br><a href="https://danielpbarron.com${esc(c.post)}#comments" target="_blank">${esc(c.post)}</a></div></td>
      <td><div class="body">${esc(c.body)}</div></td>
      <td><span class="st">${c.status}</span>
        <form method="post">
          <input type="hidden" name="id" value="${c.id}">
          ${c.status !== "published" ? `<button name="action" value="publish">Approve</button>` : ""}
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
<p>New comments, and links to your posts from other sites, wait here as <b>pending</b> until you approve them. Hidden ones stay off the blog.</p>
${flash ? `<p class="flash">${esc(flash)}</p>` : ""}
<table>${rows || "<tr><td colspan=3>No comments yet.</td></tr>"}</table></main></body></html>`;
}
async function admin(req, res) {
  const au = authed(req);
  if (au.locked) return send(res, 429, "Too many wrong tries. Try again in " + Math.ceil((au.locked - Date.now()) / 60e3) + " minutes.", { "Retry-After": String(Math.ceil((au.locked - Date.now()) / 1e3)) });
  if (!au.ok) return send(res, 401, "Password required.", { "WWW-Authenticate": 'Basic realm="Comment moderation", charset="UTF-8"' });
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

// ---- Notifications (ntfy push) and one-tap moderation links ----
const PUBLIC_URL = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : `http://localhost:${PORT}`)).replace(/\/$/, "");
const SITE_URL = (process.env.SITE_URL || "https://danielpbarron.com").replace(/\/$/, "");
const NTFY_SERVER = (process.env.NTFY_SERVER || "https://ntfy.sh").replace(/\/$/, "");
const NTFY_TOPIC = process.env.NTFY_TOPIC || "";
const SIGN_KEY = crypto.createHash("sha256").update("moderate|" + (ADMIN_PASSWORD || "dev")).digest();
const sign = (id, action) => crypto.createHmac("sha256", SIGN_KEY).update(`${id}:${action}`).digest("base64url").slice(0, 32);
const modUrl = (id, action) => `${PUBLIC_URL}/moderate?id=${id}&action=${action}&sig=${sign(id, action)}`;
const ascii = s => String(s).replace(/[^\x20-\x7e]/g, "?");

async function notify(id) {
  const c = q.byId.get(id);
  if (!c || !NTFY_TOPIC) return;
  const who = c.kind === "mention" ? `Link from ${c.source_title || c.source_url}` : (c.name || "Anonymous");
  const text = c.kind === "mention" ? `${c.source_url}\n\n${c.body}` : c.body + (c.website ? `\n\n(${c.website})` : "");
  try {
    const r = await fetch(`${NTFY_SERVER}/${encodeURIComponent(NTFY_TOPIC)}`, {
      method: "POST",
      headers: {
        "Title": ascii(`New ${c.kind === "mention" ? "link" : "comment"} on ${c.post}`).slice(0, 200),
        "Tags": c.kind === "mention" ? "link" : "speech_balloon",
        "Click": `${PUBLIC_URL}/admin`,
        "Actions": `http, Approve, ${modUrl(id, "publish")}, method=POST, clear=true; http, Reject, ${modUrl(id, "hide")}, method=POST, clear=true; view, Open post, ${SITE_URL}${c.post}`,
      },
      body: `${who}:\n${text}`.slice(0, 3500),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) console.error("ntfy failed", r.status, await r.text());
  } catch (e) { console.error("ntfy error", e.message); }
}

async function moderate(req, res, url) {
  const id = Number(url.searchParams.get("id")), action = url.searchParams.get("action"), sig = url.searchParams.get("sig") || "";
  const good = ["publish", "hide"].includes(action) && Number.isInteger(id) && sig.length === 32 &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(id, action)));
  if (!good) return send(res, 403, "This link isn't valid.");
  const c = q.byId.get(id);
  if (!c) return send(res, 404, "That comment was deleted.");
  const label = action === "publish" ? "Approve" : "Reject";
  const page = msg => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${label} comment</title>
<style>body{font:17px/1.5 -apple-system,system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;background:#f4f2fc;color:#1b1b1f;border-top:5px solid #5a4fcf}@media (prefers-color-scheme:dark){body{background:#17162a;color:#e8e8f0}}
blockquote{white-space:pre-wrap;margin:1rem 0;padding:.75rem 1rem;background:rgba(90,79,207,.1);border-left:3px solid #5a4fcf}button{font:inherit;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#5a4fcf;color:#fff}a{color:#7a70e0}</style></head><body>
${msg}<blockquote>${esc(c.kind === "mention" ? `Link from ${c.source_title || c.source_url}\n${c.source_url}` : (c.name || "Anonymous") + ":\n" + c.body)}</blockquote>
<p><a href="${esc(SITE_URL + c.post)}">Open the post</a> · <a href="/admin">All comments</a></p></body></html>`;
  if (req.method === "POST") {
    q.setStatus.run(action === "publish" ? "published" : "hidden", id);
    return send(res, 200, page(`<p><b>${action === "publish" ? "Approved. It's on the blog now." : "Rejected. It won't appear on the blog."}</b></p>`), { "Cache-Control": "no-store" });
  }
  return send(res, 200, page(`<form method="post"><p>${label} this ${c.kind === "mention" ? "link" : "comment"}? It's currently <b>${c.status}</b>.</p><button>${label}</button></form>`), { "Cache-Control": "no-store" });
}

// ---- Links from other sites: Webmention, Pingback and Trackback ----
const dns = require("node:dns").promises;
const net = require("node:net");
const SITE_HOSTS = ALLOWED_ORIGINS.map(o => { try { return new URL(o).host; } catch { return ""; } }).filter(Boolean);

function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::1" || v === "::" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith("ff");
}
async function safeFetch(raw) {
  let u = new URL(raw);
  for (let hop = 0; hop < 4; hop++) {
    if (!/^https?:$/.test(u.protocol)) throw new Error("bad protocol");
    const addrs = await dns.lookup(u.hostname, { all: true });
    if (!addrs.length || (!process.env.ALLOW_PRIVATE_FETCH && addrs.some(a => privateIp(a.address)))) throw new Error("private address");
    const r = await fetch(u, { redirect: "manual", headers: { "User-Agent": "danielpbarron.com link checker", "Accept": "text/html,*/*;q=0.5" }, signal: AbortSignal.timeout(10000) });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { u = new URL(r.headers.get("location"), u); continue; }
    if (!r.ok) throw new Error("source returned " + r.status);
    const reader = r.body.getReader(); let size = 0; const chunks = [];
    for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; chunks.push(value); if (size > 1_500_000) { reader.cancel(); break; } }
    return { url: u.href, html: Buffer.concat(chunks).toString("utf8") };
  }
  throw new Error("too many redirects");
}
const decode = s => String(s).replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|#39|nbsp);/gi, (m, e) => {
  const k = e.toLowerCase();
  if (k[0] === "#") { const n = k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return Number.isFinite(n) && n < 0x110000 ? String.fromCodePoint(n) : m; }
  return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }[k] || m;
});
const textOf = html => decode(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const meta = (html, re) => { const m = re.exec(html); return m ? decode(m[1]).replace(/\s+/g, " ").trim() : ""; };

// Returns the blog path a target URL points at, or "" if it isn't one of our posts.
function targetPath(target) {
  try {
    const u = new URL(target);
    if (!SITE_HOSTS.includes(u.host) || !/^\/[\w\-./%]*$/.test(u.pathname) || u.pathname === "/") return "";
    return u.pathname.endsWith("/") || /\.\w+$/.test(u.pathname) ? u.pathname : u.pathname + "/";
  } catch { return ""; }
}

const pendingChecks = new Set();
async function receiveMention({ source, target, title, excerpt, blogName, ip }) {
  const post = targetPath(target);
  if (!post) return { ok: false, error: "Target is not a post on this site." };
  let src;
  try { src = new URL(source); } catch { return { ok: false, error: "Source is not a valid URL." }; }
  if (!/^https?:$/.test(src.protocol) || SITE_HOSTS.includes(src.host)) return { ok: false, error: "Source is not allowed." };
  const ipHash = hashIp(ip);
  if (q.recentByIp.get(ipHash, iso(Date.now() - RATE_WINDOW_MS)).n >= RATE_MAX * 2) return { ok: false, error: "Too many requests." };
  const key = post + " " + src.href;
  if (pendingChecks.has(key)) return { ok: true };
  pendingChecks.add(key);
  // Verify in the background: the source page must really link to the post.
  (async () => {
    try {
      const { html } = await safeFetch(src.href);
      const hrefs = [...html.matchAll(/href\s*=\s*["']?([^"'\s>]+)/gi)].map(m => decode(m[1]));
      const linked = hrefs.some(h => { try { return targetPath(new URL(h, src.href).href) === post; } catch { return false; } });
      const existing = q.findMention.get(post, src.href);
      if (!linked) { if (existing) q.setStatus.run("hidden", existing.id); return; }
      const pageTitle = clean(title || meta(html, /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)/i) || meta(html, /<title[^>]*>([\s\S]*?)<\/title>/i) || src.hostname, 200);
      const siteName = clean(blogName || meta(html, /<meta[^>]+property=["']og:site_name["'][^>]*content=["']([^"']*)/i) || src.hostname.replace(/^www\./, ""), 100);
      let snippet = clean(excerpt, 500);
      if (!snippet) {
        // Text around the link to the post.
        const esc2 = post.replace(/\/$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const i = html.search(new RegExp(`href\\s*=\\s*["']?[^"'\\s>]*${esc2}/?["'\\s>#?]`, "i"));
        if (i >= 0) {
          let before = html.slice(Math.max(0, i - 2000), i).replace(/[\s\S]*<body[^>]*>/i, "").replace(/^[^<]*>/, "").replace(/<[^>]*$/, "");
          const b = textOf(before), a = textOf("<a " + html.slice(i, i + 2000));
          const bs = b.length > 160 ? "…" + b.slice(-160).replace(/^\S*\s/, "") : b;
          const as = a.length > 160 ? a.slice(0, 160).replace(/\s\S*$/, "") + "…" : a;
          snippet = (bs + " " + as).trim();
        }
      }
      const site = src.origin + "/";
      if (existing) { q.updateMention.run(siteName, site, snippet || "", pageTitle, existing.id); return; }
      const r = q.insertMention.run(post, siteName, site, snippet || "", src.href, pageTitle, ipHash);
      notify(Number(r.lastInsertRowid));
    } catch (e) { console.error("mention check failed", src.href, e.message); }
    finally { pendingChecks.delete(key); }
  })();
  return { ok: true };
}

async function webmention(req, res) {
  const p = new URLSearchParams(await readBody(req));
  const r = await receiveMention({ source: p.get("source"), target: p.get("target"), ip: ipOf(req) });
  if (!r.ok) return send(res, 400, r.error, { "Content-Type": "text/plain; charset=utf-8" });
  return send(res, 202, "Accepted. The link will be checked and shown after approval.", { "Content-Type": "text/plain; charset=utf-8" });
}

async function pingback(req, res) {
  const xml = await readBody(req);
  const vals = [...xml.matchAll(/<value>\s*(?:<string>)?([\s\S]*?)(?:<\/string>)?\s*<\/value>/gi)].map(m => decode(m[1].trim()));
  const fault = (code, msg) => send(res, 200, `<?xml version="1.0"?><methodResponse><fault><value><struct><member><name>faultCode</name><value><int>${code}</int></value></member><member><name>faultString</name><value><string>${esc(msg)}</string></value></member></struct></value></fault></methodResponse>`, { "Content-Type": "text/xml; charset=utf-8" });
  if (!/<methodName>\s*pingback\.ping\s*<\/methodName>/.test(xml) || vals.length < 2) return fault(0, "Unsupported method.");
  const r = await receiveMention({ source: vals[0], target: vals[1], ip: ipOf(req) });
  if (!r.ok) return fault(33, r.error);
  return send(res, 200, `<?xml version="1.0"?><methodResponse><params><param><value><string>Thanks, the link will be checked.</string></value></param></params></methodResponse>`, { "Content-Type": "text/xml; charset=utf-8" });
}

async function trackback(req, res, url) {
  const p = new URLSearchParams(await readBody(req));
  const post = "/" + url.pathname.replace(/^\/trackback\/?/, "").replace(/^\/+/, "");
  const reply = (err, msg) => send(res, 200, `<?xml version="1.0" encoding="utf-8"?>\n<response><error>${err}</error>${msg ? `<message>${esc(msg)}</message>` : ""}</response>`, { "Content-Type": "text/xml; charset=utf-8" });
  const r = await receiveMention({ source: p.get("url"), target: SITE_URL + post, title: p.get("title"), excerpt: p.get("excerpt"), blogName: p.get("blog_name"), ip: ipOf(req) });
  return r.ok ? reply(0) : reply(1, r.error);
}

// ---- Comments feed (Atom), served on the blog as /comments.xml ----
// Comments only store the post's path, so its title is read from the page and kept for an hour.
const titles = new Map();
async function postTitle(post) {
  const hit = titles.get(post);
  if (hit && hit.until > Date.now()) return hit.title;
  let title = hit ? hit.title : "", ttl = 5 * 60e3;
  try {
    const r = await fetch(SITE_URL + post, { signal: AbortSignal.timeout(4000) });
    const t = r.ok ? meta(await r.text(), /<meta[^>]+property="og:title"[^>]*content="([^"]*)/i) : "";
    if (t) { title = t; ttl = 3600e3; }
  } catch (e) { console.error("title lookup failed", post, e.message); }
  title = title || post;
  titles.set(post, { title, until: Date.now() + ttl });
  return title;
}
const xml = s => esc(String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, ""));
async function commentsFeed(req, res) {
  const rows = q.feed.all();
  const posts = [...new Set(rows.map(c => c.post))];
  const names = new Map(await Promise.all(posts.map(async p => [p, await postTitle(p)])));
  const entries = rows.map(c => {
    const who = c.name || (c.kind === "mention" ? c.source_title || c.source_url : "Anonymous");
    const link = `${SITE_URL}${c.post}#comment-${c.id}`;
    const paras = (c.body || "").split(/\n{2,}/).filter(Boolean).map(p => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
    const html = (c.kind === "mention" ? `<p>Linked from <a href="${esc(c.source_url)}" rel="nofollow ugc">${esc(c.source_title || c.source_url)}</a></p>` : "") + paras;
    return `  <entry>
    <title>${xml(`${who} on “${names.get(c.post)}”`)}</title>
    <link rel="alternate" type="text/html" href="${xml(link)}"/>
    <id>tag:danielpbarron.com,2026:comment-${c.id}</id>
    <published>${c.created_at}</published>
    <updated>${c.created_at}</updated>
    <author><name>${xml(who)}</name>${c.website ? `<uri>${xml(c.website)}</uri>` : ""}</author>
    <content type="html">${xml(html)}</content>
  </entry>
`;
  }).join("");
  return send(res, 200, `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Comments on Daniel P. Barron</title>
  <subtitle>Reader comments on danielpbarron.com</subtitle>
  <link rel="self" type="application/atom+xml" href="${SITE_URL}/comments.xml"/>
  <link rel="alternate" type="text/html" href="${SITE_URL}/"/>
  <id>${SITE_URL}/comments.xml</id>
  <updated>${rows.length ? rows[0].created_at : "2026-12-17T00:00:00Z"}</updated>
${entries}</feed>
`, { "Content-Type": "application/atom+xml; charset=utf-8", "Cache-Control": "public, max-age=300" });
}

// Owner sign-in for the watch list and the moderation page. The password is checked here, never in the page. Until Daniel picks his
// own password, the old one is checked against WATCH_KEY_SHA256 (a Railway variable) so the
// page he already uses keeps working; after that only an scrypt hash in this database is used.
const WATCH_KEY_SHA256 = (process.env.WATCH_KEY_SHA256 || "").trim().toLowerCase();
const LOCK_MS = Number(process.env.WATCH_LOCK_MINUTES || 15) * 60e3;   // first lockout
const LOCK_MAX_MS = 24 * 60 * 60e3;
const MAX_TRIES = 5;
db.exec(`
  CREATE TABLE IF NOT EXISTS watch_auth (id TEXT PRIMARY KEY, pw TEXT, gen INTEGER NOT NULL DEFAULT 1, fails INTEGER NOT NULL DEFAULT 0, lockouts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0);
  INSERT OR IGNORE INTO watch_auth (id) VALUES ('main');
  CREATE TABLE IF NOT EXISTS watch_sessions (token TEXT PRIMARY KEY, gen INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')));
`);
const wa = {
  get: db.prepare("SELECT * FROM watch_auth WHERE id = 'main'"),
  fail: db.prepare("UPDATE watch_auth SET fails = ?, lockouts = ?, locked_until = ? WHERE id = 'main'"),
  setPw: db.prepare("UPDATE watch_auth SET pw = ?, gen = gen + 1, fails = 0, lockouts = 0, locked_until = 0 WHERE id = 'main'"),
  addSession: db.prepare("INSERT INTO watch_sessions (token, gen) VALUES (?, ?)"),
  session: db.prepare("SELECT gen FROM watch_sessions WHERE token = ?"),
  dropOld: db.prepare("DELETE FROM watch_sessions WHERE gen < ?"),
};
const sha = v => crypto.createHash("sha256").update(v).digest("hex");
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const scryptHash = pw => { const salt = crypto.randomBytes(16).toString("hex"); return "scrypt$" + salt + "$" + crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex"); };
function pwMatches(a, pw) {
  if (a.pw) { const [, salt, h] = a.pw.split("$"); return same(crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex"), h); }
  // Old password, until a new one is set: same normalising and key the old page used.
  if (!/^[0-9a-f]{64}$/.test(WATCH_KEY_SHA256)) return false;
  return same(sha(sha("watch-list-key|" + pw.toLowerCase().replace(/\s+/g, ""))), WATCH_KEY_SHA256);
}
// Checks a password, counting wrong tries; 5 wrong in a row locks sign-in, longer each time.
function checkPw(pw, mode) {
  const a = wa.get.get(), now = Date.now();
  if (a.locked_until > now) return { locked: a.locked_until };
  const match = mode === "admin" && !a.pw ? p => !!ADMIN_PASSWORD && same(sha(p), sha(ADMIN_PASSWORD)) : p => pwMatches(a, p);
  if (typeof pw === "string" && pw.length <= 200 && match(pw)) { if (a.fails) wa.fail.run(0, 0, 0); return { ok: true, a: wa.get.get() }; }
  const fails = a.fails + 1;
  if (fails >= MAX_TRIES) { const until = now + Math.min(LOCK_MS * 2 ** a.lockouts, LOCK_MAX_MS); wa.fail.run(0, a.lockouts + 1, until); return { locked: until }; }
  wa.fail.run(fails, a.lockouts, 0);
  return { left: MAX_TRIES - fails };
}
function newSession(gen) { const t = crypto.randomBytes(32).toString("hex"); wa.addSession.run(sha(t), gen); return t; }
function sessionOk(t) { if (typeof t !== "string" || !/^[0-9a-f]{64}$/.test(t)) return false; const r = wa.session.get(sha(t)); return !!r && r.gen === wa.get.get().gen; }
const lockedMsg = until => ({ error: "Too many wrong tries. Try again in " + Math.ceil((until - Date.now()) / 60e3) + " minutes.", locked_until: until });

async function watch(req, res, cors, action) {
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  if (req.method !== "POST") return send(res, 405, { error: "Use POST." }, cors);
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return send(res, 403, { error: "Only the watch list page can use this." }, cors);
  let f;
  try { f = JSON.parse(await readBody(req, 2_000_000)); } catch { return send(res, 400, { error: "Bad request." }, cors); }
  if (!f || typeof f !== "object") return send(res, 400, { error: "Bad request." }, cors);
  if (action === "login") {
    const r = checkPw(f.password);
    if (r.locked) return send(res, 429, lockedMsg(r.locked), cors);
    if (!r.ok) return send(res, 401, { error: "That's not it.", tries_left: r.left }, cors);
    return send(res, 200, { token: newSession(r.a.gen), must_change: !r.a.pw }, { ...cors, "Cache-Control": "no-store" });
  }
  if (action === "password") {
    const next = typeof f.next === "string" ? f.next.trim() : "";
    if (next.length < 4 || next.length > 200) return send(res, 400, { error: "Pick a password of at least 4 characters." }, cors);
    const r = checkPw(f.current);
    if (r.locked) return send(res, 429, lockedMsg(r.locked), cors);
    if (!r.ok) return send(res, 401, { error: "Your current password isn't right.", tries_left: r.left }, cors);
    wa.setPw.run(scryptHash(next));
    const gen = wa.get.get().gen; wa.dropOld.run(gen);                  // signs out every other device
    return send(res, 200, { token: newSession(gen) }, { ...cors, "Cache-Control": "no-store" });
  }
  if (!sessionOk(f.token)) return send(res, 401, { error: "Please sign in again." }, cors);
  if (action === "check") return send(res, 200, { ok: true }, { ...cors, "Cache-Control": "no-store" });
  const cur = q.watchGet.get();
  const out = r => ({ data: r ? JSON.parse(r.data) : null, rev: r ? r.rev : 0, updated_at: r ? r.updated_at : null });
  if (action === "get") return send(res, 200, out(cur), { ...cors, "Cache-Control": "no-store" });
  if (!f.data || typeof f.data !== "object") return send(res, 400, { error: "No data." }, cors);
  const base = Number(f.rev) || 0, have = cur ? cur.rev : 0;
  if (base !== have) return send(res, 409, out(cur), cors);   // another device saved in between: merge and retry
  q.watchPut.run(JSON.stringify(f.data), have + 1);
  return send(res, 200, { ok: true, rev: have + 1 }, cors);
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
    if (url.pathname === "/api/watch/get") return await watch(req, res, cors, "get");
    if (url.pathname === "/api/watch/save") return await watch(req, res, cors, "save");
    if (url.pathname === "/api/watch/login") return await watch(req, res, cors, "login");
    if (url.pathname === "/api/watch/check") return await watch(req, res, cors, "check");
    if (url.pathname === "/api/watch/password") return await watch(req, res, cors, "password");
    if (url.pathname === "/admin") return await admin(req, res);
    if (url.pathname === "/admin/session") return await adminSession(req, res);
    if (url.pathname === "/moderate") return await moderate(req, res, url);
    if (url.pathname === "/comments.xml" && (req.method === "GET" || req.method === "HEAD")) return await commentsFeed(req, res);
    if (url.pathname === "/webmention" && req.method === "POST") return await webmention(req, res);
    if (url.pathname === "/xmlrpc" && req.method === "POST") return await pingback(req, res);
    if (url.pathname.startsWith("/trackback/") && req.method === "POST") return await trackback(req, res, url);
    if (url.pathname === "/") return send(res, 200, "Comment service for <a href=\"https://danielpbarron.com\">danielpbarron.com</a>.");
    return send(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: "Something went wrong." });
  }
});
server.listen(PORT, () => console.log(`comments listening on ${PORT}, data in ${DATA_DIR}`));

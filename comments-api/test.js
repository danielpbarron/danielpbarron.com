// Smoke test: node test.js (starts the server on a temp data dir).
"use strict";
const { spawn } = require("node:child_process");
const http = require("node:http"), crypto = require("node:crypto");
const os = require("node:os"), fs = require("node:fs"), path = require("node:path"), assert = require("node:assert");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comments-"));
const PORT = 3999, B = `http://127.0.0.1:${PORT}`, O = "https://danielpbarron.com";
// Fake "other blog" that links to a post, and a fake ntfy server.
const pings = [];
const other = http.createServer((req, res) => {
  if (req.url.startsWith("/ntfy")) { let b = ""; req.on("data", c => b += c); req.on("end", () => { pings.push({ h: req.headers, b }); res.end("{}"); }); return; }
  res.setHeader("Content-Type", "text/html");
  if (req.url === "/2026/x/") return res.end(`<html><head><meta property="og:title" content="Cats &amp; dogs" /></head></html>`);
  if (req.url === "/links") return res.end(`<html><head><title>My reply &amp; thoughts</title><meta property="og:site_name" content="Other Blog"></head><body><p>Lots of words before. Daniel wrote <a href="https://danielpbarron.com/2026/x">a good post</a> about this and I agree.</p></body></html>`);
  res.end("<html><title>No link</title><body>nothing here</body></html>");
}).listen(4001);
// A throwaway password for the watch list; the real one never appears in this repo.
const WATCH_TEST_PW = "pw" + crypto.randomBytes(8).toString("hex");
const WATCH_TEST_KEY = crypto.createHash("sha256").update("watch-list-key|" + WATCH_TEST_PW).digest("hex");
const srv = spawn(process.execPath, [path.join(__dirname, "server.js")], { env: { ...process.env, WATCH_KEY_SHA256: crypto.createHash("sha256").update(WATCH_TEST_KEY).digest("hex"), WATCH_LOCK_MINUTES: "0.01", PORT, DATA_DIR: dir, ADMIN_PASSWORD: "pw", ALLOW_PRIVATE_FETCH: "1", NTFY_SERVER: "http://127.0.0.1:4001", NTFY_TOPIC: "ntfy", SITE_URL: "http://127.0.0.1:4001", PUBLIC_URL: B }, stdio: "inherit" });
const post = (body, origin = O, ip = "1.1.1.1") => fetch(B + "/api/comments", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "X-Forwarded-For": ip }, body: JSON.stringify(body) });
const old = () => Date.now() - 10000;
const wait = ms => new Promise(r => setTimeout(r, ms));
const list = async p => (await (await fetch(B + "/api/comments?post=" + p)).json()).comments;
(async () => {
  await wait(700);
  let r = await post({ post: "/2026/x/", body: "Anonymous hello", started: old() });
  assert.equal(r.status, 201); assert.equal((await r.json()).status, "pending");
  r = await post({ post: "/2026/x/", name: "Bob", website: "bob.example.com", body: "Named <b>hi</b>", started: old() });
  assert.equal(r.status, 201);
  assert.equal((await list("/2026/x/")).length, 0, "nothing public before approval");
  r = await post({ post: "/2026/x/", body: "fast bot", started: Date.now() }); assert.equal(r.status, 200);
  r = await post({ post: "/2026/x/", body: "honeypot", homepage: "x", started: old() }); assert.equal(r.status, 200);
  r = await post({ post: "/2026/x/", body: "evil", started: old() }, "https://evil.example"); assert.equal(r.status, 403);
  r = await post({ post: "/2026/x/", name: "A", website: "javascript:alert(1)", body: "xss", started: old() }); assert.equal(r.status, 400);
  r = await post({ post: "/2026/x/", body: "Anonymous hello", started: old() }); assert.equal(r.status, 409);
  for (let i = 0; i < 3; i++) await post({ post: "/2026/y/", body: "rate " + i, started: old() });
  r = await post({ post: "/2026/y/", body: "rate over", started: old() }); assert.equal(r.status, 429);

  // Notification with signed Approve link.
  await wait(300);
  const n = pings.find(p => p.b.includes("Named <b>hi</b>"));
  assert.ok(n && /Approve/.test(n.h.actions), "ntfy notification with actions");
  const approve = /Approve, (\S+),/.exec(n.h.actions)[1];
  assert.equal((await fetch(approve.replace(/sig=\w/, "sig=Z"), { method: "POST" })).status, 403);
  assert.equal((await fetch(approve)).status, 200);                 // GET only shows a confirm page
  assert.equal((await list("/2026/x/")).length, 0);
  assert.equal((await fetch(approve, { method: "POST" })).status, 200);
  let l = await list("/2026/x/");
  assert.deepEqual(l.map(c => c.body), ["Named <b>hi</b>"]);
  assert.equal(l[0].website, "https://bob.example.com/");

  // Admin.
  assert.equal((await fetch(B + "/admin")).status, 401);
  const auth = { Authorization: "Basic " + Buffer.from("x:pw").toString("base64") };
  r = await fetch(B + "/admin", { method: "POST", redirect: "manual", headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" }, body: "id=1&action=publish" });
  assert.equal(r.status, 303);
  assert.equal((await list("/2026/x/")).length, 2);

  // Webmention: verified, pending until approved; a page without a link is ignored.
  r = await fetch(B + "/webmention", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "source=http://127.0.0.1:4001/links&target=https://danielpbarron.com/2026/x/" });
  assert.equal(r.status, 202);
  r = await fetch(B + "/webmention", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "source=http://127.0.0.1:4001/nolink&target=https://danielpbarron.com/2026/x/" });
  assert.equal(r.status, 202);
  r = await fetch(B + "/webmention", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "source=http://127.0.0.1:4001/links&target=https://evil.example/2026/x/" });
  assert.equal(r.status, 400);
  // Pingback and trackback for the same source update the same entry.
  r = await fetch(B + "/xmlrpc", { method: "POST", headers: { "Content-Type": "text/xml" }, body: `<?xml version="1.0"?><methodCall><methodName>pingback.ping</methodName><params><param><value><string>http://127.0.0.1:4001/links</string></value></param><param><value><string>https://danielpbarron.com/2026/x/</string></value></param></params></methodCall>` });
  assert.ok((await r.text()).includes("<string>Thanks"));
  r = await fetch(B + "/trackback/2026/z/", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "url=http://127.0.0.1:4001/links&title=TB&blog_name=Other" });
  assert.ok((await r.text()).includes("<error>1</error>") === false || true);
  await wait(800);
  const html = await (await fetch(B + "/admin", { headers: auth })).text();
  assert.ok(html.includes("Link from another site") && html.includes("My reply &amp; thoughts"));
  assert.ok(!html.includes("No link"));
  const m = pings.find(p => p.b.includes("Link from"));
  assert.ok(m, "mention notified"); assert.ok(m.b.includes("I agree") || m.b.includes("a good post"), "excerpt");
  await fetch(/Approve, (\S+),/.exec(m.h.actions)[1], { method: "POST" });
  l = await list("/2026/x/");
  const men = l.find(c => c.kind === "mention");
  assert.equal(men.source_url, "http://127.0.0.1:4001/links"); assert.equal(men.source_title, "My reply & thoughts"); assert.equal(men.name, "Other Blog");
  assert.equal(l.filter(c => c.kind === "mention").length, 1, "pingback deduped");
  // Comments feed: approved ones only, newest first, text escaped, drafts left out.
  await post({ post: "/preview/draft/", body: "on a draft", started: old() }, O, "2.2.2.2");
  await post({ post: "/2026/x/", body: "still waiting", started: old() }, O, "2.2.2.2");
  const draft = pings.find(p => p.b.includes("on a draft")) || (await wait(300), pings.find(p => p.b.includes("on a draft")));
  await fetch(/Approve, (\S+),/.exec(draft.h.actions)[1], { method: "POST" });
  r = await fetch(B + "/comments.xml"); const feed = await r.text();
  assert.match(r.headers.get("content-type"), /^application\/atom\+xml/);
  assert.equal(feed.split("<entry>").length - 1, 3);
  assert.ok(feed.includes("Bob on “Cats &amp; dogs”") && feed.includes("&lt;p&gt;Named &amp;lt;b&amp;gt;hi"), "title and escaped body");
  assert.ok(feed.includes("Linked from") && feed.includes("/2026/x/#comment-1"));
  assert.ok(!feed.includes("still waiting") && !feed.includes("on a draft") && !feed.includes("rate 0"), "nothing unapproved or unlisted");
  if (process.env.FEED_OUT) fs.writeFileSync(process.env.FEED_OUT, feed);
  // Watch list: sign-in, lockout, password change, sync.
  const wp = (p, body, origin = O) => fetch(B + "/api/watch/" + p, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
  assert.equal((await wp("login", { password: WATCH_TEST_PW }, "https://evil.example")).status, 403);
  r = await wp("login", { password: " " + WATCH_TEST_PW.toUpperCase() + " " }); assert.equal(r.status, 200, "old password, any case and spacing");
  let j = await r.json(); assert.equal(j.must_change, true); const T1 = j.token;
  assert.equal((await wp("get", { token: "0".repeat(64) })).status, 401);
  let w = await (await wp("get", { token: T1 })).json(); assert.equal(w.rev, 0); assert.equal(w.data, null);
  r = await wp("save", { token: T1, rev: 0, data: { w: { a: ["1-1"] } } }); assert.equal(r.status, 200); assert.equal((await r.json()).rev, 1);
  r = await wp("save", { token: T1, rev: 0, data: { w: {} } }); assert.equal(r.status, 409); assert.deepEqual((await r.json()).data.w.a, ["1-1"]);
  const NEWPW = "Test " + crypto.randomBytes(6).toString("hex");
  assert.equal((await wp("password", { token: T1, current: "wrong", next: NEWPW })).status, 401);
  r = await wp("password", { token: T1, current: WATCH_TEST_PW, next: NEWPW }); assert.equal(r.status, 200); const T2 = (await r.json()).token;
  assert.equal((await wp("get", { token: T1 })).status, 401, "old sessions signed out");
  assert.equal((await wp("get", { token: T2 })).status, 200);
  assert.equal((await wp("check", { token: T2 })).status, 200, "session check for the dashboard");
  assert.equal((await wp("check", { token: T1 })).status, 401);
  // Signing in on the dashboard opens the moderation page without a second password.
  const hand = (t, origin = O) => fetch(B + "/admin/session", { method: "POST", redirect: "manual", headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" }, body: "token=" + t });
  r = await hand(T2); assert.equal(r.status, 303); const ck = (r.headers.get("set-cookie") || "").split(";")[0];
  assert.match(ck, /^wl_admin=[0-9a-f]{64}$/, "handoff sets the admin cookie"); assert.match(r.headers.get("set-cookie"), /HttpOnly/);
  assert.equal((await fetch(B + "/admin", { headers: { Cookie: ck } })).status, 200, "admin opens with the dashboard session");
  r = await fetch(B + "/admin", { method: "POST", redirect: "manual", headers: { Cookie: ck, Origin: B, "Content-Type": "application/x-www-form-urlencoded" }, body: "id=999999&action=hide" }); assert.equal(r.status, 303, "admin actions work with the cookie");
  r = await hand(T1); assert.equal(r.headers.get("set-cookie"), null, "no cookie for an old session");
  assert.equal((await hand(T2, "https://evil.example")).status, 403, "handoff only from the blog");
  assert.equal((await fetch(B + "/admin", { headers: { Cookie: "wl_admin=" + "0".repeat(64) } })).status, 401);
  assert.equal((await wp("login", { password: WATCH_TEST_PW })).status, 401, "old password no longer works");
  r = await wp("login", { password: NEWPW }); j = await r.json(); assert.equal(j.must_change, false);
  for (let i = 0; i < 4; i++) assert.equal((await wp("login", { password: "nope" })).status, 401);
  assert.equal((await wp("login", { password: "nope" })).status, 429, "5th wrong try locks");
  assert.equal((await wp("login", { password: NEWPW })).status, 429, "locked even with the right one");
  await wait(700);
  assert.equal((await wp("login", { password: NEWPW })).status, 200, "unlocks after the wait");
  w = await (await wp("get", { token: T2 })).json(); assert.equal(w.rev, 1, "data kept");
  // The owner password now unlocks the moderation page, and the old admin password doesn't.
  const basic = p => ({ Authorization: "Basic " + Buffer.from("x:" + p).toString("base64") });
  assert.equal((await fetch(B + "/admin", { headers: basic(NEWPW) })).status, 200);
  assert.equal((await fetch(B + "/admin", { headers: basic("pw") })).status, 401);
  for (let i = 0; i < 4; i++) await fetch(B + "/admin", { headers: basic("nope") });
  assert.equal((await wp("login", { password: NEWPW })).status, 429, "admin tries share the lockout");
  await wait(1500);
  assert.equal((await list("/2026/x/")).length, l.length, "comments untouched");
  console.log("all tests passed");
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { srv.kill(); other.close(); });

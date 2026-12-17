// Reader comments: loads and posts comments to the comment service.
(function () {
  var box = document.getElementById("comments");
  if (!box) return;
  var api = box.getAttribute("data-api"), post = box.getAttribute("data-post");
  var list = box.querySelector(".comment-list"), count = box.querySelector(".comments-count");
  var form = box.querySelector(".comment-form"), status = form.querySelector(".comment-status");
  var started = Date.now();

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function fmtDate(iso) {
    var d = new Date(iso);
    return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }) + " at " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
  function render(c) {
    var li = el("li", "comment"); li.id = "comment-" + c.id;
    var head = el("p", "comment-meta"), who;
    if (c.kind === "mention") {
      li.className = "comment mention";
      who = el("span", "comment-author");
      var src = el("a", null, c.source_title || c.source_url); src.href = c.source_url; src.rel = "nofollow ugc noopener"; src.target = "_blank";
      who.appendChild(document.createTextNode("Linked from "));
      who.appendChild(src);
      if (c.name) who.appendChild(document.createTextNode(" (" + c.name + ")"));
    } else if (c.name && c.website) {
      who = el("a", "comment-author", c.name); who.href = c.website; who.rel = "nofollow ugc noopener"; who.target = "_blank";
    } else who = el("span", "comment-author" + (c.name ? "" : " anon"), c.name || "Anonymous");
    var t = el("a", "comment-date"); t.href = "#comment-" + c.id;
    var time = el("time", null, fmtDate(c.created_at)); time.dateTime = c.created_at; t.appendChild(time);
    head.appendChild(who); head.appendChild(document.createTextNode(" · ")); head.appendChild(t);
    li.appendChild(head);
    var body = el("div", "comment-body");
    (c.body || "").split(/\n{2,}/).forEach(function (para) {
      var p = el("p"); para.split("\n").forEach(function (line, i) { if (i) p.appendChild(el("br")); p.appendChild(document.createTextNode(line)); });
      body.appendChild(p);
    });
    li.appendChild(body);
    return li;
  }
  function setCount(n) { count.textContent = n ? "(" + n + ")" : ""; }
  function showEmpty() { list.innerHTML = ""; list.appendChild(el("li", "comment-empty", "No comments yet. Be the first.")); }

  fetch(api + "/api/comments?post=" + encodeURIComponent(post))
    .then(function (r) { return r.json(); })
    .then(function (d) {
      var cs = d.comments || [];
      setCount(cs.length);
      if (!cs.length) return showEmpty();
      list.innerHTML = "";
      cs.forEach(function (c) { list.appendChild(render(c)); });
      if (/^#comment-\d+$/.test(location.hash)) { var target = document.querySelector(location.hash); if (target) target.scrollIntoView(); }
    })
    .catch(function () { list.innerHTML = ""; list.appendChild(el("li", "comment-empty", "Comments couldn't be loaded right now.")); });

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var f = form.elements, btn = form.querySelector("button");
    if (f.body.value.trim().length < 2) { status.textContent = "Please write a comment first."; f.body.focus(); return; }
    btn.disabled = true; status.textContent = "Posting…"; status.className = "comment-status";
    fetch(api + "/api/comments", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ post: post, name: f.name.value, website: f.website.value, body: f.body.value, homepage: f.homepage.value, started: started })
    }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.d.error || "Something went wrong.");
        f.body.value = "";
        status.textContent = "Thanks. Your comment will appear once Daniel approves it.";
        status.className = "comment-status ok";
      })
      .catch(function (err) { status.textContent = err.message || "Couldn't post your comment. Please try again."; status.className = "comment-status err"; })
      .then(function () { btn.disabled = false; });
  });
})();

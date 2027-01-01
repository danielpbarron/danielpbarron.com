# Comment service

Stores and serves reader comments for danielpbarron.com. Runs on Railway
(project "mellow-vision", service "blog-comments") with a volume at /data.
No dependencies: Node 22's built-in HTTP server and SQLite.

- `GET  /api/comments?post=/2026/slug/` published comments for a post
- `POST /api/comments` new comment (JSON: post, name?, website?, body, started, homepage=honeypot)
- `GET  /comments.xml` Atom feed of the 50 newest approved comments, all posts
  (the blog's Caddyfile serves it at https://danielpbarron.com/comments.xml)
- `/admin` moderation page, password in the Railway variable `ADMIN_PASSWORD`
- `/moderate?id&action&sig` signed one-tap Approve/Reject links (used in notifications)
- `POST /webmention`, `POST /xmlrpc` (pingback), `POST /trackback/<post path>`:
  links from other sites. The source page is fetched and must link to the post;
  it then waits for approval like any comment.

Every comment and link waits as "pending" until Daniel approves it. New ones
are pushed to the ntfy topic in `NTFY_TOPIC` (ntfy.sh) with Approve/Reject buttons.

Spam guards: honeypot field, minimum fill time, 5 comments per IP per 10
minutes, duplicate check, posting only from the blog's origin.

Test locally: `node test.js`.

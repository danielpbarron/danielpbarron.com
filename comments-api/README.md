# Comment service

Stores and serves reader comments for danielpbarron.com. Runs on Railway
(project "mellow-vision", service "blog-comments") with a volume at /data.
No dependencies: Node 22's built-in HTTP server and SQLite.

- `GET  /api/comments?post=/2026/slug/` published comments for a post
- `POST /api/comments` new comment (JSON: post, name?, website?, body, started, homepage=honeypot)
- `/admin` moderation page, password in the Railway variable `ADMIN_PASSWORD`

Spam guards: honeypot field, minimum fill time, 5 comments per IP per 10
minutes, duplicate check, posting only from the blog's origin. Comments
with links in the text wait as "pending" until approved on /admin.

Test locally: `node test.js`.

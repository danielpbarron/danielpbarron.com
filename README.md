# danielpbarron.com

Source for the danielpbarron.com blog. It is a plain [Jekyll](https://jekyllrb.com) site that GitHub Pages builds by itself: no build step or Actions workflow is needed.

## Writing a post

Add a Markdown file to `_posts/` named `YYYY-MM-DD-short-title.md`:

```markdown
---
layout: post
title: My post title
tags: [optional, tags]
---
Post text in Markdown.
```

Commit it (the GitHub web editor works fine) and the site rebuilds within a minute or two.

## Unlisted previews

A post in `_previews/` (same front matter, plus `permalink: /preview/short-title/`) is published at that address but left off the home page, archive, feed and sitemap, and asks search engines not to index it. Once it's approved, move it to `_posts/` and delete the `permalink` line.

## Link preview images

Every public page has its own link preview (the card that shows when the link is shared in a chat): the top of the page as a sheet of paper on a light desk. After publishing a post or changing a page, redraw them and commit the result along with the change:

```sh
bundle exec jekyll build
node tools/link-previews/make.js
```

Footnotes are left out of the picture and of the card's text (`_includes/plain-excerpt.html`). Redrawing gives a picture a new name and deletes the old file. The old address keeps working, because the web server answers it with the page's current picture (see `Caddyfile`), so cards already posted in chats don't lose theirs. Only new and changed pages are drawn (a new post also changes the home, archive and topics pages). A page with no image still works, but its link shows without a picture. Unlisted previews and the hidden owner pages are skipped, and `/library/` has its own image set by hand in `library/index.html`.

## Turning on GitHub Pages

Settings → Pages → Source: "Deploy from a branch", branch `main`, folder `/ (root)`.
GitHub Pages on a private repository needs a paid GitHub plan; on a free plan, make the repository public first.

## Pointing danielpbarron.com here (ZoneEdit)

1. In Settings → Pages → Custom domain, enter `danielpbarron.com` and save (this adds a `CNAME` file).
2. In ZoneEdit, add these records for `danielpbarron.com`:
   - `A` records for the bare domain: `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`
   - `CNAME` for `www` → `danielpbarron.github.io`
3. Once the certificate is issued, tick "Enforce HTTPS".

## Previewing locally

```sh
bundle install
bundle exec jekyll serve
```

Then open http://localhost:4000.

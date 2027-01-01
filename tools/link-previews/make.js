#!/usr/bin/env node
// Makes the link preview image (og:image) for every public page of the built
// site: the top of the page as a sheet of paper on a light desk.
//
//   bundle exec jekyll build && node tools/link-previews/make.js
//
// Images go in assets/images/previews/, and _data/link_previews.json maps each
// page's address to its image, which _layouts/default.html turns into tags.
// Only new or changed pages are drawn. The file name changes with the page,
// because chat apps cache preview images by address.
//
//   --site DIR   built site (default _site)
//   --check      draw nothing; exit 1 if any image is missing or out of date
//
// Needs Playwright with Chromium, and network access for the web fonts.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.resolve(__dirname, '../..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const site = path.resolve(args.includes('--site') ? args[args.indexOf('--site') + 1] : path.join(root, '_site'));
const imageDir = path.join(root, 'assets/images/previews');
const dataFile = path.join(root, '_data/link_previews.json');

const LOOK = 1; // raise this after changing the frame or the sizes below, to redraw everything
const PAGE_WIDTH = 760; // the page is laid out this wide...
const SHOT_WIDTH = 940; // ...and drawn this wide on the sheet
const SHOT_HEIGHT = 564;

function pages() {
  const css = fs.readFileSync(path.join(site, 'assets/css/style.css'), 'utf8');
  const found = [];
  for (const file of fs.readdirSync(site, { recursive: true })) {
    if (!file.endsWith('.html') || file === '404.html') continue;
    const html = fs.readFileSync(path.join(site, file), 'utf8');
    // Only pages that use the site's own layout. That leaves out redirects and
    // the hidden owner pages, and noindex leaves out unlisted drafts.
    if (!html.includes('<main id="content">')) continue;
    if (/<meta name="robots" content="[^"]*noindex/.test(html)) continue;
    const url = '/' + file.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '');
    const legacy = html.includes('class="post legacy"');
    // Archived posts don't get redrawn over small style changes or a new footer
    // (its year changes every January): there are hundreds.
    const body = html.slice(html.indexOf('<body')).replace(/\?v=\d+/g, '');
    const top = (legacy ? body.split('<footer class="site-footer">')[0] : body).slice(0, 5000);
    // The extra text redraws the posts first drawn with footnote markers showing.
    const noMarkers = !legacy && top.includes('id="fnref:') ? 'no footnote markers' : '';
    const hash = crypto.createHash('sha256').update(LOOK + top + (legacy ? '' : css) + noMarkers).digest('hex').slice(0, 8);
    const slug = url.replace(/^\/|\/$/g, '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'home';
    found.push({ url, file, image: `${slug}-${hash}.jpg` });
  }
  return found.sort((a, b) => (a.url < b.url ? -1 : 1));
}

async function draw(todo) {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const pageContext = await browser.newContext({
    viewport: { width: PAGE_WIDTH, height: Math.ceil((SHOT_HEIGHT * PAGE_WIDTH) / SHOT_WIDTH) },
    deviceScaleFactor: SHOT_WIDTH / PAGE_WIDTH,
    colorScheme: 'light',
  });
  const types = { '.css': 'text/css', '.js': 'text/javascript', '.jpg': 'image/jpeg', '.png': 'image/png', '.html': 'text/html' };
  await pageContext.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (/^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) return route.continue();
    if (url.hostname !== 'site.test') return route.abort();
    const file = path.join(site, decodeURIComponent(url.pathname));
    if (!file.startsWith(site + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ body: fs.readFileSync(file), contentType: types[path.extname(file)] || 'application/octet-stream' });
  });
  const frameContext = await browser.newContext({ viewport: { width: 1200, height: 630 } });
  const frameHtml = fs.readFileSync(path.join(__dirname, 'frame.html'), 'utf8');

  const queue = [...todo];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    const page = await pageContext.newPage();
    const frame = await frameContext.newPage();
    await frame.setContent(frameHtml);
    for (let item; (item = queue.shift()); ) {
      await page.goto('http://site.test/' + item.file.split(path.sep).map(encodeURIComponent).join('/'));
      const fontsReady = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some((f) => f.family.includes('Source Serif 4') && f.status === 'loaded');
      });
      if (!fontsReady) throw new Error(`The web fonts did not load for ${item.url}`);
      await page.addStyleTag({ content: 'sup[id^="fnref"], a.footnote-link { display: none !important; }' });
      const shot = await page.screenshot({ type: 'png' });
      await frame.evaluate((src) => {
        const img = document.querySelector('img');
        img.src = src;
        return img.decode();
      }, 'data:image/png;base64,' + shot.toString('base64'));
      await frame.screenshot({ path: path.join(imageDir, item.image), type: 'jpeg', quality: 85 });
      console.log(`drew ${item.url}`);
    }
  }));
  await browser.close();
}

(async () => {
  const all = pages();
  if (!all.length) throw new Error(`No pages found in ${site}. Build the site first.`);
  fs.mkdirSync(imageDir, { recursive: true });
  const todo = all.filter((p) => !fs.existsSync(path.join(imageDir, p.image)));
  const data = JSON.stringify(Object.fromEntries(all.map((p) => [p.url, p.image])), null, 1) + '\n';
  const current = fs.existsSync(dataFile) ? fs.readFileSync(dataFile, 'utf8') : '';
  if (check) {
    if (!todo.length && data === current) return console.log(`All ${all.length} link previews are up to date.`);
    todo.forEach((p) => console.log(`needs drawing: ${p.url}`));
    console.log('Link previews are out of date. Run: node tools/link-previews/make.js');
    process.exit(1);
  }
  if (todo.length) await draw(todo);
  fs.writeFileSync(dataFile, data);
  const keep = new Set(all.map((p) => p.image));
  for (const f of fs.readdirSync(imageDir)) if (!keep.has(f)) fs.unlinkSync(path.join(imageDir, f));
  console.log(`${all.length} pages, ${todo.length} drawn.`);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

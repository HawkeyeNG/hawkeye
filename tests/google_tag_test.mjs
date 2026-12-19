/**
 * GOOGLE'S TAG: ON TWO PAGES, WITH NO COOKIES, AND NOWHERE ELSE.
 *
 * app/google-tag.js exists so Google Ads can see a tag on the pages our ads
 * open. The privacy page promises exactly what it may do; this holds it to that.
 *
 * Every scenario loads the REAL page from app/ in headless Chromium as
 * https://hawkeye.com.ng (mapped to a local server, throwaway certificate: a
 * service worker needs a secure origin), with the private backend's real CSP header when it is
 * checked out, and Google's REAL script from the network — a stub would only
 * prove what we think the tag does. The message the tag then sends is read and
 * answered here, so no test visit reaches Google.
 *
 *   landing      / and /stay.html, signed out   → one script, one message
 *   message      consent denied, no personalisation, no query string, no cookies
 *   sw           page controlled by sw.js       → still loads (worker steps aside)
 *   off          signed in / installed / Capacitor / Telegram / another host
 *   elsewhere    no other page includes it, and the CSP would refuse it there
 *   control      the same page under the strict CSP → blocked, so a pass above
 *                is not just a browser that ignores the header
 *
 *   node tests/google_tag_test.mjs
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = createRequire(`${ROOT}/tests/ui/`)('playwright-core');
const APP = `${ROOT}/app`;
const SECURITY = `${ROOT}/backend/src/services/security.js`;
const cspFor = fs.existsSync(SECURITY) ? (await import(SECURITY)).cspFor : null;

let fail = 0;
const check = (label, got, want) => {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n      got ${JSON.stringify(got)}`}`);
};

const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', json: 'application/json', png: 'image/png', woff2: 'font/woff2', webmanifest: 'application/manifest+json' };
let forceCsp = null; // path whose policy every page is served under (controls)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-tag-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=hawkeye.com.ng',
  '-keyout', `${tmp}/k.pem`, '-out', `${tmp}/c.pem`], { stdio: 'ignore' });
const tls = { key: fs.readFileSync(`${tmp}/k.pem`), cert: fs.readFileSync(`${tmp}/c.pem`) };
fs.rmSync(tmp, { recursive: true });
const server = https.createServer(tls, (req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]);
  if (cspFor) res.setHeader('Content-Security-Policy', cspFor(forceCsp || p));
  if (p.startsWith('/api/')) { res.setHeader('Content-Type', 'application/json'); return res.end('{}'); }
  const f = path.join(APP, p === '/' ? 'index.html' : p);
  if (!f.startsWith(APP) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; return res.end(); }
  res.setHeader('Content-Type', TYPES[f.split('.').pop()] || 'application/octet-stream');
  return res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await chromium.launch({
  args: [
    `--host-resolver-rules=MAP hawkeye.com.ng:443 127.0.0.1:${port}, MAP other.example:443 127.0.0.1:${port}`,
    '--ignore-certificate-errors',
  ],
});

async function visit(url, { init, sw = false, settle = 7000, act } = {}) {
  const ctx = await browser.newContext({ serviceWorkers: sw ? 'allow' : 'block', ignoreHTTPSErrors: true });
  if (init) await ctx.addInitScript(init);
  const google = [];
  const blocked = [];
  // Links out of the site (app stores, WhatsApp) answer 204, so a click stays on the page.
  await ctx.route((u) => !/^(hawkeye\.com\.ng|other\.example)$/.test(u.hostname) && !/google|doubleclick/.test(u.hostname), (route) => route.fulfill({ status: 204, body: '' }));
  await ctx.route(/googletagmanager|google\.com|doubleclick|googlesyndication|googleadservices|google-analytics/, async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === 'play.google.com') return route.fulfill({ status: 204, body: '' }); // a store link, not the tag
    google.push(u);
    if (u.hostname === 'www.googletagmanager.com') return route.continue();
    return route.fulfill({ status: 204, body: '' });
  });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text()) && /google/i.test(m.text())) blocked.push(m.text().slice(0, 160)); });
  await page.goto(url, { waitUntil: 'load' });
  if (sw) {
    await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 60000 });
    google.length = 0;
    await page.reload({ waitUntil: 'load' });
  }
  if (act) {
    await page.waitForFunction(() => window.google_tag_manager, null, { timeout: 30000 });
    await page.waitForTimeout(2000);
    await act(page);
  }
  await page.waitForTimeout(settle);
  const out = {
    scripts: google.filter((u) => u.hostname === 'www.googletagmanager.com'),
    messages: google.filter((u) => u.hostname !== 'www.googletagmanager.com'),
    blocked,
    cookies: (await ctx.cookies()).map((c) => c.name),
    storage: await page.evaluate(() => Object.keys(localStorage).concat(Object.keys(sessionStorage)).filter((k) => /^_?g(cl|a|tag|oogle)/i.test(k))),
    controlled: await page.evaluate(() => !!navigator.serviceWorker?.controller),
  };
  await ctx.close();
  return out;
}

const B = 'https://hawkeye.com.ng';
if (!cspFor) console.log('NOTE  private backend not checked out: running without the real CSP header');

for (const [p, want] of [['/?ref=SECRETREF&utm_source=x', B], ['/stay.html?ref=SECRETREF', `${B}/stay.html`]]) {
  const r = await visit(B + p);
  check(`${p}: Google's script loads once`, r.scripts.length, 1);
  check(`${p}: exactly one message is sent`, r.messages.map((u) => u.hostname), ['pagead2.googlesyndication.com']);
  const q = r.messages[0]?.searchParams;
  check(`${p}: it names our tag`, q?.get('tid'), 'AW-18568686099');
  check(`${p}: every consent type reads denied`, q?.get('gcs'), 'G100');
  check(`${p}: personalisation is off`, q?.get('npa'), '1');
  check(`${p}: the page address has no query string`, (q?.get('dl') || '').replace(/\/$/, ''), want);
  check(`${p}: the referral code is nowhere in it`, r.messages.concat(r.scripts).some((u) => /SECRETREF/.test(u.href)), false);
  check(`${p}: no cookies, nothing stored`, [r.cookies, r.storage], [[], []]);
  check(`${p}: nothing of Google's was blocked`, r.blocked, []);
}

{
  const r = await visit(`${B}/`, { sw: true });
  check('returning visitor: the service worker controls the page', r.controlled, true);
  check('returning visitor: the tag still loads and reports', [r.scripts.length, r.messages.length], [1, 1]);
}

// The privacy page says the tag tells Google the page was OPENED. Google's tag
// settings can switch on automatic events (scrolling, clicks on links out,
// forms, in-page navigation), each a further message. Use the page like a
// visitor would: still exactly one message.
async function useThePage(page) {
  await page.evaluate(async () => {
    for (let y = 0; y <= document.body.scrollHeight; y += 400) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); }
    window.scrollTo(0, document.body.scrollHeight);
  });
  await page.waitForTimeout(1500);
  const did = await page.evaluate(() => {
    const out = [];
    const field = [...document.querySelectorAll('input:not([type=hidden]), textarea')].find((e) => e.offsetParent);
    if (field) { field.focus(); field.value = 'test'; field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('change', { bubbles: true })); out.push('field'); }
    const form = field && field.form;
    if (form) { form.addEventListener('submit', (e) => e.preventDefault()); form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); out.push('form'); }
    history.pushState({}, '', location.pathname + '?tab=SECRETTAB');
    window.dispatchEvent(new PopStateEvent('popstate'));
    out.push('history');
    const link = [...document.querySelectorAll('a[href^="http"]')].find((a) => !/hawkeye\.com\.ng/.test(a.href));
    if (link) { link.setAttribute('data-hk-out', '1'); out.push('link'); }
    return out;
  });
  if (did.includes('link')) await page.click('a[data-hk-out]', { force: true, noWaitAfter: true }).then(() => did.push('clicked'), () => {});
  return did;
}
for (const p of ['/', '/stay.html']) {
  let did = [];
  const r = await visit(B + p, { act: async (page) => { did = await useThePage(page); }, settle: 6000 });
  check(`${p}: the visit really scrolled, navigated in-page and clicked a link out`, ['history', 'clicked'].every((x) => did.includes(x)), true);
  check(`${p}: scrolled, clicked out${did.includes('field') ? ', typed' : ''}: still exactly one message`, r.messages.map((u) => `${u.hostname}${u.pathname}`), ['pagead2.googlesyndication.com/ccm/collect']);
  check(`${p}: and none of it carries the in-page address`, r.messages.some((u) => /SECRETTAB/.test(u.href)), false);
}

const OFF = {
  'signed in': () => localStorage.setItem('hawkeye_token', 'x'),
  'installed to a home screen': () => { const m = window.matchMedia.bind(window); window.matchMedia = (s) => (/standalone/.test(s) ? { matches: true, media: s, addListener() {}, addEventListener() {} } : m(s)); },
  'inside the Capacitor app': () => { window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} }; },
};
for (const [label, init] of Object.entries(OFF)) {
  const r = await visit(`${B}/stay.html`, { init, settle: 6000 });
  check(`off when ${label}`, [r.scripts.length, r.messages.length], [0, 0]);
}
{
  const r = await visit(`${B}/stay.html#tgWebAppData=x`, { settle: 6000 });
  check('off inside Telegram', [r.scripts.length, r.messages.length], [0, 0]);
  const o = await visit('https://other.example/stay.html', { settle: 6000 });
  check('off on any other host (staging, localhost)', [o.scripts.length, o.messages.length], [0, 0]);
}

const including = fs.readdirSync(APP, { recursive: true }).map(String)
  .filter((f) => /\.(html|js)$/.test(f) && !/^(vendor|opencv)/.test(f))
  .filter((f) => /google-tag\.js\?v=|googletagmanager\.com\/(gtag|gtm)/.test(fs.readFileSync(path.join(APP, f), 'utf8')))
  .sort();
check('only the home page and stay.html include it', including, ['google-tag.js', 'index.html', 'stay.html']);

if (cspFor) {
  const pages = fs.readdirSync(APP).filter((f) => f.endsWith('.html')).map((f) => `/${f}`).concat('/', '/api/x', '/sw.js');
  check('the server allows Google on those two pages only', pages.filter((p) => /google/.test(cspFor(p))).sort(), ['/', '/index.html', '/stay.html']);
  forceCsp = '/observe.html';
  const r = await visit(`${B}/stay.html`);
  forceCsp = null;
  check('CONTROL: under any other page\'s policy the browser refuses it', [r.messages.length, r.blocked.length > 0], [0, true]);
}

await browser.close();
server.close();
console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);

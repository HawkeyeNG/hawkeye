/**
 * A REFUSED NUMBER SAYS WHY, WHERE THE READER IS LOOKING (2026-12-23).
 *
 * A guest whose foreign number was mistyped by one digit was told "Enter a
 * Nigerian mobile number", and in the app that line was the last on the form,
 * below "Try a practice run": they saw nothing and waited for a code.
 *
 *  1. looksForeign() gives the same answer in the web and the native code.
 *  2. Web, driven in Chromium: the line sits right under the number box, names
 *     the right problem for a Nigerian typo, a foreign number, a foreign number
 *     on the Call route and one with an organisation code, in en/ha/ig/yo.
 *  3. Native: the form's error is rendered under the number box (sign-up) and
 *     under the password (sign-in), and no longer at the foot of the form.
 *     Read from the source; also driven for real when NATIVE_DIR points at an
 *     `expo export --platform web` build. CONTROL: the old source fails.
 *
 *   node tests/signup_number_error_test.mjs
 *   NATIVE_DIR=/tmp/hk-signin-web SHOTS=/tmp/shots node tests/signup_number_error_test.mjs
 *
 * Every API answer is a fixture here; nothing leaves this machine.
 */
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = '/home/elrio/hawkeye';
const APP = `${ROOT}/app`;
const LANGS = ['en', 'ha', 'ig', 'yo'];
const { chromium } = createRequire(`${ROOT}/tests/ui/`)('playwright-core');
const J = (p) => JSON.parse(fs.readFileSync(`${ROOT}/${p}`, 'utf8'));
let fail = 0;
const check = (label, got, want) => {
  const ok = typeof want === 'function' ? want(got) : JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n        got  ${JSON.stringify(got)}`}`);
};

/* ---------- 1. one rule, two clients ---------- */
const appJs = fs.readFileSync(`${APP}/app.js`, 'utf8');
const webFn = new Function(`${appJs.match(/function looksForeign\(raw\) \{[\s\S]*?\n\}/)[0]}; return looksForeign;`)();
const nativeTs = fs.readFileSync(`${ROOT}/native/src/lib/foreign-number.ts`, 'utf8');
const nativeFn = new Function(`${stripTypeScriptTypes(nativeTs).replace('export function', 'function')}; return looksForeign;`)();
const CASES = [
  ['+1 202 555 0123', true], ['+12025550123', true], ['12025550123', true], ['2025550123', true],
  ['001 202 555 0123', true], ['+44 (0)20 7946 0123', true], ['+1-202-555-0123', true],
  ['0803 123 4567', false], ['+234 803 123 4567', false], ['234 803 123 4567', false], ['00234 803 123 4567', false],
  ['803 123 4567', false], ['0803', false], ['0123 456 7890', false], ['', false], ['1234', false],
];
check('web looksForeign', CASES.map(([n]) => webFn(n)), CASES.map(([, w]) => w));
check('native looksForeign answers the same', CASES.map(([n]) => nativeFn(n)), CASES.map(([n]) => webFn(n)));

/* ---------- 3a. native source ---------- */
const placed = (s) => {
  const req = s.slice(s.indexOf("step === 'request' ? (\n            <>"));
  const input = req.indexOf('onChangeText={typePhone}');
  const err = req.indexOf('{errorLine}');
  const chips = req.indexOf('No channel with an organisation code');
  const foot = s.match(/\{step !== 'otp'[^?]*&& line \? \(/);
  return {
    underNumber: input > 0 && err > input && err < chips,
    signIn: /onSubmitEditing=\{onPasswordLogin\}[\s\S]{0,160}<\/View>\s*\{errorLine\}/.test(s),
    footLeavesForms: !!foot && /step !== 'request'/.test(foot[0]) && /step !== 'password'/.test(foot[0]),
  };
};
const src = fs.readFileSync(`${ROOT}/native/src/app/sign-in.tsx`, 'utf8');
check('native: error under the number and the password, not at the foot', placed(src), { underNumber: true, signIn: true, footLeavesForms: true });
const old = execFileSync('git', ['-C', ROOT, 'show', 'c96c92474:native/src/app/sign-in.tsx'], { encoding: 'utf8' });
check('CONTROL: the old source fails all three', placed(old), { underNumber: false, signIn: false, footLeavesForms: false });

/* ---------- browser ---------- */
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const serve = (dir) => new Promise((ok) => {
  const s = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    let f = path.join(dir, url);
    if (fs.existsSync(`${f}.html`)) f += '.html';
    else if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  s.listen(0, '127.0.0.1', () => ok(s));
});
const HEALTH = { ok: true, waInbound: true, waPaidOtp: false, smsOtp: false, callVerify: true, passkeys: false };
const cors = (r) => ({ 'access-control-allow-origin': r.headers().origin || '*', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' });
async function guard(ctx, base) {
  await ctx.route('**/*', (route) => {
    const r = route.request();
    const u = new URL(r.url());
    if (r.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors(r) });
    const json = (status, o) => route.fulfill({ status, headers: { ...cors(r), 'content-type': 'application/json' }, body: JSON.stringify(o) });
    if (u.pathname === '/api/health') return json(200, HEALTH);
    if (/^\/api\/observers\/(register|wa-start|call-start|org-signup|login)$/.test(u.pathname)) return json(400, { error: 'invalid_phone', hint: 'Nigerian mobile, e.g. 08031234567' });
    if (u.pathname.startsWith('/api/')) return json(200, {});
    return u.origin === base ? route.continue() : route.abort();
  });
}
const browser = await chromium.launch({ executablePath: '/home/elrio/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome' });
const SHOTS = process.env.SHOTS;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const FOREIGN = '+1 202 555 0123';

async function web(base, lang) {
  const B = J(`app/i18n/${lang}.json`);
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await guard(ctx, base);
  await ctx.addInitScript((l) => { localStorage.setItem('hawkeye_onboarded', '1'); localStorage.setItem('hawkeye_tour_done', '1'); localStorage.setItem('hawkeye_lang_prompted', '1'); localStorage.setItem('hawkeye_lang', l); }, lang);
  const pg = await ctx.newPage();
  await pg.goto(`${base}/observe.html?intent=observe`);
  await pg.waitForFunction((l) => l === 'en' || (window.HawkeyeI18n && window.HawkeyeI18n.current === l), lang);
  await pg.waitForFunction(() => CALL_VERIFY === true && !document.getElementById('otp-call-opt').hidden);
  check(`web ${lang}: the box is labelled "${B['observe.mobile-number']}"`, (await pg.textContent('#auth-input-label')).trim(), B['observe.mobile-number']);
  const tries = [
    ['Nigerian typo, Telegram', '0803 123 456', 'telegram', '', 'auth.err.invalid-phone'],
    ['foreign, WhatsApp', FOREIGN, 'whatsapp', '', 'auth.err.foreign-phone'],
    ['foreign, Telegram', FOREIGN, 'telegram', '', 'auth.err.foreign-phone'],
    ['foreign, Call', FOREIGN, 'call', '', 'auth.err.foreign-call'],
    ['foreign, organisation code', FOREIGN, 'telegram', 'ORG-ABCD-EFGH-JKMN', 'auth.err.invalid-phone'],
  ];
  for (const [name, number, channel, code, key] of tries) {
    if (channel && !code) await pg.check(`input[name="otp-channel"][value="${channel}"]`);
    await pg.fill('#auth-input', number);
    await pg.fill('#ref-input', code);
    await pg.click('#btn-auth');
    if (code) await pg.click('[data-hk-dialog] button:last-of-type').catch(() => {});
    await pg.waitForFunction(() => !document.getElementById('auth-err').hidden, null, { timeout: 6000 }).catch(() => {});
    const g = await pg.evaluate(() => {
      const e = document.getElementById('auth-err');
      const r = e.getBoundingClientRect();
      return { text: e.hidden ? '' : e.textContent, under: e.previousElementSibling?.id, fits: r.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth };
    });
    check(`web ${lang}: ${name}`, g, { text: B[key], under: 'auth-input', fits: true });
    if (SHOTS && name === 'foreign, WhatsApp') await pg.screenshot({ path: `${SHOTS}/web-${lang}.png` });
  }
  await ctx.close();
}

async function native(base, lang) {
  const B = J(`native/src/lib/i18n/${lang}.json`);
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await guard(ctx, base);
  await ctx.addInitScript((l) => { localStorage.setItem('hawkeye_lang', l); localStorage.setItem('hawkeye.theme.pref', 'dark'); localStorage.setItem('hawkeye_tour_seen', '1'); }, lang);
  const pg = await ctx.newPage();
  await pg.goto(`${base}/sign-in?intent=signup`);
  const has = (t) => pg.getByText(t, { exact: true }).filter({ visible: true });
  await has(B['auth.signup-lede']).first().waitFor({ timeout: 20000 });
  check(`native ${lang}: the form no longer promises a code`, await has(B['auth.signup-lede']).count(), 1);
  const place = async (key) => {
    const line = has(B[key]).first();
    await line.waitFor({ timeout: 8000 }).catch(() => {});
    await pg.waitForTimeout(400);
    const box = await pg.locator('input[inputmode="tel"], input[type="tel"]').filter({ visible: true }).first().boundingBox();
    const l = await line.boundingBox().catch(() => null);
    return !l || !box ? { shown: !!l } : { shown: true, gap: Math.round(l.y - (box.y + box.height)), onScreen: l.y >= 0 && l.y + l.height <= pg.viewportSize().height, fits: l.x + l.width <= 360 };
  };
  const near = (g) => g.shown && g.gap >= 0 && g.gap <= 16 && g.onScreen && g.fits;
  for (const [name, number, chip, key] of [
    ['Nigerian typo, Telegram', '0123 456 7890', 'Telegram', 'n.auth.wa-invalid-phone'],
    ['foreign, WhatsApp', FOREIGN, 'WhatsApp', 'auth.err.foreign-phone'],
    ['foreign, Call', FOREIGN, B['auth.call-chip'], 'auth.err.foreign-call'],
  ]) {
    const tel = pg.locator('input[inputmode="tel"], input[type="tel"]').filter({ visible: true }).first();
    await tel.fill(number);
    await has(chip).first().click();
    // The keyboard up: only the top of the form shows, scrolled to Send code.
    await pg.setViewportSize({ width: 360, height: 380 });
    await has(B['n.app.profile.send-code']).first().scrollIntoViewIfNeeded();
    await has(B['n.app.profile.send-code']).first().click();
    check(`native ${lang}: ${name}, keyboard up, right under the number and in sight`, await place(key), near);
    if (SHOTS) await pg.screenshot({ path: `${SHOTS}/native-${lang}-${name.replace(/\W+/g, '-')}.png` });
    await pg.setViewportSize({ width: 360, height: 640 });
    await tel.fill(`${number}1`);
    await pg.waitForTimeout(150);
    check(`native ${lang}: typing clears it`, await has(B[key]).count(), 0);
  }
  await ctx.close();
}

const site = await serve(APP);
const siteBase = `http://127.0.0.1:${site.address().port}`;
const jobs = LANGS.map((l) => web(siteBase, l));
let nat = null;
if (process.env.NATIVE_DIR) {
  nat = await serve(process.env.NATIVE_DIR);
  jobs.push(...LANGS.map((l) => native(`http://127.0.0.1:${nat.address().port}`, l)));
} else console.log('NOT RUN  native in a browser (set NATIVE_DIR to an expo web export)');
for (const r of await Promise.allSettled(jobs)) if (r.status === 'rejected') { fail++; console.log('FAIL  a run stopped early:', String(r.reason).slice(0, 400)); }
await browser.close();
site.close(); nat?.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);

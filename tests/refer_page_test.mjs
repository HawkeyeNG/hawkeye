/**
 * The referral offer's rules page (app/refer.html, printed on the ad as /refer).
 *
 * It promises money, so what matters is that every language promises the SAME
 * thing: every number in the English must be in Hausa, Igbo and Yoruba too.
 * Then the page itself: the short address keeps an ad click's query string, the
 * table is people × ₦500, nothing scrolls sideways, and no key shows raw.
 *
 *   node tests/refer_page_test.mjs            # SHOTS=<dir> also saves pictures
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'backend/package.json'));
const express = require('express');
const { chromium } = createRequire(`${ROOT}/tests/ui/`)('playwright-core');
const CHROME = '/home/elrio/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome';

let failed = 0;
const check = (name, ok, got = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  → ${got}`}`); if (!ok) failed++; };

// ---- the numbers, language against language -------------------------------------------
const LANGS = ['en', 'ha', 'ig', 'yo'];
const dict = Object.fromEntries(LANGS.map((l) => [l, JSON.parse(fs.readFileSync(`${ROOT}/app/i18n/${l}.json`, 'utf8'))]));
const keys = Object.keys(dict.en).filter((k) => k.startsWith('refer.'));
const nums = (s) => (s.replace(/<[^>]*>/g, '').match(/₦?\d+(?:,\d{3})*/g) || []).sort().join(' ');
const drift = (d) => keys.flatMap((k) => ['ha', 'ig', 'yo'].filter((l) => nums(d[l][k] || '') !== nums(d.en[k])).map((l) => `${l} ${k}: [${nums(d[l][k] || '')}] vs [${nums(d.en[k])}]`));
check(`the ${keys.length} strings carry the same numbers in every language`, keys.length === 32 && !drift(dict).length, drift(dict).join('; '));
const broken = structuredClone(dict); broken.ig['refer.r4'] = broken.ig['refer.r4'].replace('3', '5');
check('CONTROL: a 3 turned into a 5 in Igbo is caught', drift(broken).length === 1, drift(broken).length);

// ---- the page --------------------------------------------------------------------------
const app = express();
app.use(express.static(`${ROOT}/app`));
const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const BASE = `http://127.0.0.1:${srv.address().port}`;
const browser = await chromium.launch({ executablePath: CHROME });
try {
  // the four languages side by side, in one browser
  await Promise.all(LANGS.map(async (lang) => { for (const [w, h, theme] of [[360, 740, 'light'], [390, 844, 'dark'], [1280, 900, 'light']]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, serviceWorkers: 'block' });
    await ctx.addInitScript(([l, t]) => { localStorage.setItem('hawkeye_lang', l); localStorage.setItem('hawkeye_theme', t); }, [lang, theme]);
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(`${BASE}/refer?utm_source=ig&gclid=test-click-0001`, { waitUntil: 'load' });
    await p.waitForURL(/refer\.html/);
    await p.waitForFunction((l) => document.documentElement.lang === l, lang, { timeout: 10000 });
    if (lang !== 'en') await p.waitForFunction((s) => document.querySelector('.rf-h1').textContent === s, dict[lang]['refer.title'], { timeout: 10000 });
    const g = await p.evaluate(() => {
      const main = document.querySelector('main.rf');
      const vw = document.documentElement.clientWidth;
      return {
        url: location.pathname + location.search,
        click: JSON.parse(localStorage.getItem('hawkeye_adclick') || '{}').id,
        head: (() => { const e = main.querySelector('.rf-hero .rf-h1'); const r = e.getBoundingClientRect(); return { text: e.textContent, w: r.width, h: r.height, size: parseFloat(getComputedStyle(e).fontSize) }; })(),
        bar: document.querySelector('.gov-header .brand-text').textContent,
        wide: document.documentElement.scrollWidth - vw,
        out: [...main.querySelectorAll('*')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > vw + 1 || r.left < -1); }).map((e) => e.className || e.tagName),
        raw: (main.textContent.match(/\b(refer|common|index)\.[a-z0-9-]+/g) || []).filter((s) => !/\.html/.test(s)),
        rules: main.querySelectorAll('.rf-rules > li').length,
        rows: [...main.querySelectorAll('.rf-pay tbody tr')].slice(1).map((tr) => [...tr.cells].map((c) => Number(c.textContent.replace(/[^\d]/g, '')))),
        cta: main.querySelector('.rf-btn').getAttribute('href'),
        gate: !!document.querySelector('script[src*="authgate"]'),
        texts: Object.fromEntries([...main.querySelectorAll('[data-i18n^="refer."],[data-i18n-html^="refer."]')].map((e) => [e.dataset.i18n || e.dataset.i18nHtml, e.dataset.i18n ? e.textContent : e.innerHTML])),
      };
    });
    const at = `${lang} ${w}px ${theme}`;
    // menu.js parks the ad's click code and takes it out of the address bar
    check(`${at}: /refer opens the page and the ad's click code is saved`, g.url === '/refer.html?utm_source=ig' && g.click === 'test-click-0001', `${g.url} ${g.click}`);
    // menu.js lifts the h1 into the header: without its own headline the offer vanished from the page
    check(`${at}: the headline shows in the green box, the short title in the header`, g.head.text === dict[lang]['refer.title'] && g.head.h > 20 && g.head.size >= 24 && g.bar.includes(dict[lang]['refer.kicker']), JSON.stringify([g.head, g.bar]));
    check(`${at}: nothing scrolls sideways`, g.wide <= 0 && !g.out.length, `${g.wide} ${g.out}`);
    const off = Object.entries(g.texts).filter(([k, v]) => v !== dict[lang][k]).map(([k]) => k);
    check(`${at}: every line is the ${lang} text, no raw key`, !off.length && !g.raw.length && Object.keys(g.texts).length === 31, `${off} ${g.raw} ${Object.keys(g.texts).length}`);
    check(`${at}: 12 rules, and each amount is people × ₦500 from 10 up`, g.rules === 12 && g.rows.length === 4 && g.rows.every(([n, pay]) => n >= 10 && pay === n * 500), JSON.stringify(g.rows));
    check(`${at}: signed-out readers stay on it; the button goes to My Profile`, !g.gate && g.cta === 'profile.html', g.cta);
    check(`${at}: no script error`, !errs.length, errs.join('; '));
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/refer-${lang}-${w}-${theme}.png`, fullPage: w < 900 });
    await ctx.close();
  } }));
} finally { await browser.close(); srv.close(); }
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);

// Minimal service worker: cache the app shell so the observer app opens instantly
// on flaky election-day networks. API calls always hit the network.
// Bump on any shell change — and on a LAZY data change too. LAZY is cache-first
// and never revalidates, so an installed client serves its stored copy forever;
// only a new CACHE name (activate drops the old caches) makes it re-fetch.
//
// political_data.json / members.json / party_changes.json USED to sit in LAZY
// and no longer do: a candidate list that cannot reach installed users is not
// published, and INEC amended its 2023 list seven times AFTER publication. They
// are network-first below, so they update on their own. Nothing else volatile
// belongs in LAZY either — if a file can change between deploys, it goes in the
// network-first branch, not here.
const CACHE = 'hawkeye-v604';
// The offline outbox, so a Background Sync can send queued reports with every
// tab closed (Chrome/Android) — see outbox.js. Optional: failing to load it
// must never cost the service worker itself.
try { importScripts('/outbox.js'); } catch { /* outbox unavailable in this worker */ }
// NOTE: vendor/tesseract (~6 MB per client) is deliberately NOT precached — it
// lazy-loads on first sheet capture and the browser's HTTP cache keeps it.
// PRECACHE ONLY THE REAL SHELL. This list is re-downloaded IN FULL by every
// installed client on every CACHE bump (i.e. every deploy), in the background,
// while people are using the app — so weight here is paid repeatedly on slow
// Nigerian mobile links and shows up as "the site hangs when I tap something".
// It was ~1.5 MB / 45 requests; the map data and Leaflet (~940 KB) are needed by
// only 5 of ~25 pages, so they moved to LAZY below. Keep this lean: HTML +
// core JS/CSS + fonts. Anything big and page-specific belongs in LAZY.
//
// 2026-10-29 audit: what is here is what an observer with no signal needs —
// the three filing pages (observe, incidents, collation) and everything they
// load, Home (where every flow exits to), Profile (designed to paint from the
// last /me offline), the fonts. Out, to LAZY: '/' (the same file as
// /index.html, downloaded twice — the fetch handler answers '/' from the
// /index.html entry), choose-unit.html and invite.html (saving a unit and
// accepting an invitation both need the server), map-label.js and webpush.js
// (no page in this list loads them).
//
// 2026-10-30: an entry is only offline if it is the EXACT URL the page asks
// for. The header logo is '/logo.svg?v=101' on every page, but the shell held
// the bare '/logo.svg', so no page had its logo offline (budget.spec.js now
// checks every reference). logos/manifest.json is in so the report page knows
// which emblem goes with which party; the emblems themselves are cached on
// first view (see /logos/ below).
//
// 2026-10-30, later: native.js?v=129 joined. Every precached page loads it
// first, and it holds the last /me this phone saw (lastMe): Profile and Home
// paint from it offline, and the report page offers the saved unit from it.
// Without it all three quietly found nothing. budget.spec.js now fails on any
// file a precached page loads that is neither here, in LAZY, nor exempt there.
const SHELL = ['/native.js?v=129', '/index.html', '/observe.html', '/profile.html', '/collation.html', '/incidents.html', '/app.js?v=218', '/scan.js?v=9', '/capture.js?v=6', '/sheet-parts.js?v=2', '/save-media.js?v=1', '/video-player.js?v=2', '/dialog.js?v=1', '/passkey.js?v=1', '/direct-upload.js?v=3', '/geo-msg.js?v=2', '/scan-worker.js?v=3', '/device.js', '/outbox.js', '/share.js?v=4', '/referral.js?v=2', '/invite-unit.js?v=2', '/receipt.js?v=4', '/shell.js?v=4', '/monitor.js?v=6', '/menu.js?v=207', '/practice-day.js?v=1', '/authgate.js?v=6', '/pu-code.js?v=3', '/sheet-counts.js?v=2', '/pu-search.js?v=10', '/register-store.js?v=6', '/reg/manifest.json', '/reg/manifest.sig', '/logos/manifest.json', '/tg.js?v=95', '/styles.css?v=202', '/manifest.webmanifest', '/logo.svg?v=101', '/i18n.js?v=10', '/lang.js?v=10', '/fonts/inter-400.woff2?v=1', '/fonts/inter-500.woff2?v=1', '/fonts/inter-600.woff2?v=1', '/fonts/inter-700.woff2?v=1', '/fonts/spline-600.woff2?v=1', '/fonts/spline-700.woff2?v=1'];

// Heavy, page-specific assets: NEVER precached (they'd tax every install for
// every user), cached on first successful fetch so revisits are instant.
// og-image.png is here too — only crawlers fetch it, and they don't use the SW.
const LAZY = ['/stay.html', '/stay/whatsapp.json', '/stay/flyer-en.pdf', '/stay/flyer-ha.pdf', '/stay/flyer-ig.pdf', '/stay/flyer-yo.pdf', '/press/Hawkeye-Data-Use.pdf', '/certificate.html', '/certificate.js', '/verify-cert.html', '/press.html', '/captain.html', '/captain-guide.html', '/coverage.html', '/practice-day.html', '/ready.html', '/opencv.js', '/nga_wards.geojson', '/states_geo.json', '/lga_geo.json', '/district_geo.json', '/constituency_geo.json', '/play-badge.png', '/app-store-badge.svg', '/seat_lgas.json', '/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css', '/vendor/protomaps-leaflet/protomaps-leaflet.js', '/basemap.js','/og-image.png', '/vendor/sentry/bundle.min.js', '/about.html', '/download.html', '/support.html', '/candidates.html', '/political.html', '/privacy.html', '/practice.html', '/practice.js', '/race.js', '/results.html', '/integrity.html', '/races.html', '/race.html', '/how.html', '/incident-reports.html', '/follow.js', '/guide.html', '/race.css', '/dashboard.html', '/faq.html', '/osun.html', '/choose-unit.html', '/invite.html', '/map-label.js', '/webpush.js'];

// Opened ONCE per worker lifetime. The global caches.match() searches every
// cache in the origin, and re-opening the cache on each request adds latency to
// the path that has to be fastest — the navigation a user just tapped.
const cacheP = caches.open(CACHE);
// Every lookup ignores Vary. GO54's Apache layer adds `Vary: User-Agent` to
// every response and the Cache API honours it: install stores each entry under
// a request with no User-Agent, a page's request carries one, so on production
// nothing ever matched and the shell never opened offline (found 30 Oct 2026;
// staging runs Caddy, sends no such Vary, and hid it). Nothing here varies by
// agent or encoding.
const ANY = { ignoreVary: true };

self.addEventListener('install', (e) => {
  // skipWaiting: without it a NEW worker sits waiting while the OLD one keeps
  // serving the previous cache until every tab/app instance is closed — on
  // Android that made shell updates (e.g. new app.js) invisible for days.
  self.skipWaiting();
  // Add entries individually: cache.addAll() is ATOMIC, so one 404 (a renamed
  // page, a stale ?v= pin) aborts the whole install and the client then caches
  // NOTHING — every navigation silently falls back to the network forever.
  // allSettled degrades to "one file missing" instead.
  // A failed entry is retried ONCE, 2 s later. A transient 5xx or a dropped
  // connection otherwise left that file out until the next CACHE bump: on
  // 30 Oct 2026 a fresh install held 40/45 while every missing URL answered 200.
  // Whatever still fails is filled on first use (the default branch below).
  const add = (c, u) => c.add(u).catch(() => new Promise((r) => { setTimeout(r, 2000); }).then(() => c.add(u)));
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(
    SHELL.map((u) => add(c, u).catch((err) => { console.warn('[sw] precache miss', u, err); throw err; })),
  )));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(Promise.all([
    // Drop old SHELL caches, but never anything holding the register. The packs
    // live in IndexedDB today so this sweep cannot reach them; the guard is here
    // so that stays true if a future change ever caches one. Evicting a
    // downloaded unit list during an election-eve deploy — on the phones least
    // able to re-fetch it — is not a mistake we can tell installed clients about.
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k !== CACHE && !/^hawkeye-reg/.test(k) && k !== PUSH_MARK).map((k) => caches.delete(k)),
    )),
    self.clients.claim(),
  ]));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/')) {
    return; // network only
  }
  // SUPPORT CHAT (app/chat.js): Intercom's requests go straight to the network.
  // A fetch made HERE is governed by this worker's own CSP (connect-src 'self'),
  // so routing them through the worker would block every one of them.
  if (/(^|\.)intercom(cdn|assets|usercontent|-messenger|-attachments-\d)?\.(io|com)$/.test(url.hostname)) {
    return;
  }
  // ERROR REPORTS (app/monitor.js → Sentry ingest): the same reason as above.
  if (/\.ingest\.de\.sentry\.io$/.test(url.hostname)) return;
  // GOOGLE'S TAG (app/google-tag.js, two pages only): the same CSP reason.
  if (url.hostname === 'www.googletagmanager.com' || url.hostname === 'pagead2.googlesyndication.com') return;
  // MAP TILES (app/basemap.js): our PMTiles host and the OpenFreeMap fallback.
  // Same CSP reason as above, and a second one: the basemap is a ~400 MB file
  // read in 16 KB+ ranges, which must never land in this cache (no precache, no
  // cache-first). The browser's HTTP cache bounds itself.
  if (url.hostname === 'tiles.hawkeye.com.ng' || url.hostname === 'tiles.openfreemap.org') return;
  /**
   * The register packs (docs/PU-SEARCH-2027.md).
   *
   * manifest.json AND manifest.sig are NETWORK-FIRST, and must stay a matched
   * pair. The manifest is how a client learns a new registerVersion exists, so
   * making it wait for a CACHE bump would pin a device to an old unit list. The
   * signature has to travel with it: a fresh manifest checked against a cached
   * signature does not read as stale, it reads as TAMPERED, and the client would
   * refuse its own register.
   *
   * The packs themselves are CACHE-FIRST and matched by PREFIX, not by an exact
   * list entry: their filenames carry a content hash, so a given URL is
   * immutable and a changed register is a different URL. (LAZY's exact-match
   * membership test would have missed them entirely.)
   */
  /**
   * The political data files, NETWORK-FIRST for exactly the reason the register
   * manifest above is: they were cache-first, and cache-first never revalidates,
   * so an installed client served its stored candidate list forever and only a
   * CACHE bump could dislodge it. A candidate list that cannot reach installed
   * users is not published. Cached on success, so offline still works.
   */
  /* TRANSLATIONS: network first, cache as the fallback.
     Reviewers will land corrections daily in the final week, and a corrected
     string has to reach installed clients WITHOUT a CACHE bump — cache-first
     would freeze a bad translation until the next deploy, which is the same
     failure the political_data.json note below describes. Offline still works:
     the cached copy answers when the network does not. */
  if (url.pathname.startsWith('/i18n/')) {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
          return res;
        })
        .catch(() => caches.match(e.request, ANY).then((hit) => hit || Response.error())),
    );
    return;
  }

  // logos/manifest.json too: it is precached (above) for offline, and a new
  // party's emblem must reach installed clients without waiting for a bump.
  if (url.pathname === '/political_data.json' || url.pathname === '/members.json'
      || url.pathname === '/party_changes.json' || url.pathname === '/ballots-2027.json'
      || url.pathname.startsWith('/candidates-2027/') || url.pathname === '/logos/manifest.json') {
    e.respondWith(
      fetch(e.request)
        .then((r) => { if (r.ok) cacheP.then((c) => c.put(e.request, r.clone())); return r; })
        .catch(() => caches.match(e.request, ANY).then((hit) => hit || Response.error())),
    );
    return;
  }
  if (url.pathname === '/reg/manifest.json' || url.pathname === '/reg/manifest.sig') {
    e.respondWith(
      fetch(e.request)
        .then((r) => { if (r.ok) cacheP.then((c) => c.put(e.request, r.clone())); return r; })
        .catch(() => caches.match(e.request, ANY).then((hit) => hit || Response.error())),
    );
    return;
  }
  // PARTY EMBLEMS (~390 KB for the ones the manifest names): too heavy for the
  // shell, so each is cached the first time a page shows it, matched by prefix
  // like the packs. The report page shows the party code when one is missing.
  if (url.pathname.startsWith('/reg/') || url.pathname.startsWith('/logos/')) {
    e.respondWith(cacheP.then(async (c) => {
      const hit = await c.match(e.request, ANY);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  if (LAZY.includes(url.pathname)) {
    // Opt-in heavies (opencv ~13 MB, ward polygons ~5 MB, map GeoJSON, Leaflet):
    // fetched only when a page actually asks for them, then cached so repeat
    // visits and toggles are instant.
    e.respondWith(cacheP.then(async (c) => {
      const hit = await c.match(e.request, ANY);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  // Navigations ignore the query string, so deep links (observe.html?intent=
  // incident, ?ref=…) hit the cached page instead of going to the network.
  // Documents ONLY — versioned assets must match exactly or a ?v= bump could be
  // served from the previous build.
  // The bare origin is Home: answered from the /index.html entry, so the shell
  // carries one copy of the page instead of two.
  const opts = e.request.mode === 'navigate' ? { ignoreSearch: true, ...ANY } : ANY;
  const key = e.request.mode === 'navigate' && url.pathname === '/' ? '/index.html' : e.request;
  // A SHELL entry the install missed is stored from the first ok answer, under
  // the same key install uses (the exact URL; a navigation's page; '/' as
  // /index.html). Without this the network answered every time and the file
  // stayed missing offline until the next CACHE bump.
  const entry = e.request.mode === 'navigate' ? (url.pathname === '/' ? '/index.html' : url.pathname) : url.pathname + url.search;
  const fill = url.origin === self.location.origin && SHELL.includes(entry);
  e.respondWith(cacheP.then(async (c) => {
    const hit = await c.match(key, opts);
    if (hit) return hit;
    const res = await fetch(e.request);
    if (fill && res.ok) e.waitUntil(c.put(entry, res.clone()));
    return res;
  }));
});

// --- Web Push (VAPID). Backend sends { title, body, data:{ url? } }. Independent
// of FCM; the native shell never installs this SW, so this only ever runs on the
// web and installed PWAs. ---
/* D6: a push means the signed-in reads the pages keep for 120 s are stale
   (native.js signedInReads). Open pages are told now; a page opened later — the
   one a tap opens — reads this mark. Its own cache, spared by activate above. */
const PUSH_MARK = 'hawkeye-push-mark';
async function markPushed() {
  const at = Date.now();
  try {
    const c = await caches.open(PUSH_MARK);
    await c.put('/__hawkeye/push-at', new Response(String(at)));
  } catch { /* the 120 s backstop still holds */ }
  try {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    wins.forEach((w) => w.postMessage({ type: 'hawkeye-push', at }));
  } catch { /* ditto */ }
}

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = {}; }
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || 'Hawkeye', {
      body: d.body || '',
      icon: '/apple-touch-icon.png',
      badge: '/apple-touch-icon.png',
      data: d.data || {},
    }),
    markPushed(),
  ]));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/notifications.html';
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) {
      if ('focus' in c) {
        await c.focus();
        if (c.navigate) await c.navigate(url).catch(() => {});
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});

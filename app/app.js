/* Hawkeye observer PWA — no framework, no build step.
 * Security-relevant invariants:
 *  - the private key is generated NON-EXTRACTABLE and never leaves this device
 *  - BOTH photos (EC8A sheet + polling-unit surroundings) come only from live
 *    camera captures (no <input type="file"> anywhere)
 *  - nearby list offers only geofenceable units (verified or crowd tier); register
 *    browse reaches the rest, whose reports stay badged location-unverified
 *  - canonicalPayload() must stay byte-identical to backend/src/services/signatures.js
 */
/**
 * i18n for text this file PAINTS. See scripts/i18n/key_js.mjs for why these
 * cannot be data-i18n attributes: every element below is one a script writes
 * into, and auto_key.mjs refuses to key those in markup precisely so the two
 * writers never fight.
 *
 * The English literal stays as the second argument, so this file still reads as
 * English source and still renders correctly with no bundle loaded at all.
 */
function T(key, english, params) {
  /* PLACEHOLDERS ARE INTERPOLATED HERE, not by i18n.js — its t() takes a key
     and a fallback and nothing else. situation-room.html has always done this
     substitution in its own wrapper; this file had no string that needed one
     until check-in, and would have rendered a literal "{unit}" to the reader.
     Done AFTER the lookup so it works on the translation, not only on the
     English. */
  let out = window.HawkeyeI18n ? window.HawkeyeI18n.t(key, english) : english;
  for (const [k, v] of Object.entries(params || {})) out = String(out).split('{' + k + '}').join(v);
  return out;
}

/**
 * Text written into an element that carries its own data-i18n (a badge, a
 * camera button): the KEY moves with it, because menu.js re-runs apply() on
 * every language change and would otherwise put the markup's first words back.
 * The ENGLISH is written and apply() translates it — apply() remembers the
 * first text it sees under a key as that key's English, so writing the
 * translation directly would make it the "English" a switch back restores.
 */
function keyedText(el, key, english) {
  if (!el) return;
  el.setAttribute('data-i18n', key);
  el.textContent = english;
  if (window.HawkeyeI18n && el.parentNode) window.HawkeyeI18n.apply(el.parentNode);
}


const $ = (id) => document.getElementById(id);
const API = ''; // same origin

/**
 * The language to tell the SERVER about.
 *
 * Sent with the code request because the observer row does not exist yet — the
 * code itself is the first thing Hawkeye sends anyone, and without this it
 * would be the one message that could not be in their language. The server
 * parks it on the OTP row and copies it across at /verify.
 *
 * Reads localStorage directly rather than going through HawkeyeI18n: this file
 * loads on pages that do not carry the i18n runtime, and a sign-up must not
 * depend on it being there. `undefined` drops the field from the JSON body,
 * which is what a client with no preference should send.
 */
function chosenLang() {
  try { return localStorage.getItem('hawkeye_lang') || undefined; } catch (e) { return undefined; }
}

// ---------- tiny IndexedDB key-value store (holds the CryptoKeyPair) ----------
function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('hawkeye', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function kvGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const rq = db.transaction('kv').objectStore('kv').get(key);
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => reject(rq.error);
  });
}
async function kvSet(key, val) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(val, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---------- observer identity ----------
// ONE key per install: two first calls racing on a fresh install each made and
// stored a key (last write wins), and a report signed with the losing key could
// never verify (review L8). The generation in flight is shared.
let keysInFlight = null;
async function ensureKeys() {
  const pair = await kvGet('keypair');
  if (pair) return pair;
  if (!keysInFlight) {
    keysInFlight = (async () => {
      const made = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        false, // non-extractable: the private key can sign but never be exported
        ['sign', 'verify'],
      );
      await kvSet('keypair', made);
      return made;
    })().finally(() => { keysInFlight = null; });
  }
  return keysInFlight;
}

async function signPayload(pair, payloadString) {
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    pair.privateKey,
    new TextEncoder().encode(payloadString),
  );
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function sha256Hex(arrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', arrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Mirror of backend/src/services/signatures.js — keep byte-identical.
function canonicalVotes(votes) {
  return votes
    .map((v) => ({ party: String(v.party), count: Number(v.count) }))
    .sort((a, b) => (a.party < b.party ? -1 : a.party > b.party ? 1 : 0));
}
function canonicalPayload({
  puCode, contest, votes, imageSha256, venueImageSha256, capturedAt, venueCapturedAt,
  lat, lng, sheetLat, sheetLng, venueLat, venueLng,
}) {
  return JSON.stringify({
    puCode,
    contest,
    votes: canonicalVotes(votes),
    imageSha256,
    venueImageSha256,
    capturedAt,
    venueCapturedAt,
    lat,
    lng,
    sheetLat,
    sheetLng,
    venueLat,
    venueLng,
  });
}

// ---------- helpers ----------
/**
 * PHONE OR COMPUTER — which of the account's two session slots this one takes
 * (backend services/sessions.js: one phone AND one computer per account).
 * The Lite shell and any mobile browser are phones. iPadOS Safari presents a
 * desktop Mac user agent, so the server cannot tell; a "Macintosh" with a touch
 * screen is an iPad (Macs report no touch points).
 */
function deviceClass() {
  try {
    if ((window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) || (window.HAWKEYE && window.HAWKEYE.native)) return 'phone';
    const ua = navigator.userAgent || '';
    if ((navigator.userAgentData && navigator.userAgentData.mobile) || /Mobi|Android|iPhone|iPad|iPod/i.test(ua)) return 'phone';
    if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 0) return 'phone';
  } catch { /* fall through */ }
  return 'computer';
}
async function api(path, opts = {}) {
  opts.headers = { ...(opts.headers || {}), 'x-device-id': await getDeviceId(), 'x-device-class': deviceClass() };
  const res = await fetch(API + path, opts);
  const body = await res.json().catch(() => ({}));
  // retryAfter: null cross-origin unless the server exposes the header; callers
  // fall back to body.retryAfterS.
  return { status: res.status, body, retryAfter: (res.headers && res.headers.get('retry-after')) || null };
}
/**
 * ONE RETRY, AND A REAL DEADLINE — the rule native/src/app/report/result.tsx
 * already applies, ported here rather than written a third time.
 *
 * A bare `await api()` has no timeout: /api/polling-units measures ~6.4 s from a
 * good link, close enough to a mobile socket timeout that a slow election-day
 * network can leave the promise pending forever. The rejection then escaped the
 * click handler entirely, so "Looking up nearby units…" stayed on screen for the
 * rest of the session with no error and no second chance.
 *
 * Never throws. Returns { status, body, error } — `error` set means the call did
 * not complete, and it NAMES the failure, because "lookup_failed" could not be
 * told apart from a timeout, a DNS failure or a 500.
 */
async function apiTry(path, { tries = 2, timeoutMs = 20000, ...opts } = {}) {
  let err = '';
  for (let i = 0; i < tries; i++) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await api(path, { ...opts, signal: ctl.signal });
    } catch (e) {
      err = e && e.name === 'AbortError'
        ? `timed out after ${Math.round(timeoutMs / 1000)}s`
        : (e && e.message) || String(e);
    } finally { clearTimeout(t); }
  }
  return { status: 0, body: {}, error: err || 'network unreachable' };
}
/**
 * A blocking refusal, shown as a dialog. Reuses menu.js's info modal so there is
 * one dialog implementation, and degrades to dialog.js's hkAlert if menu.js has
 * not loaded (the shell is cached separately, so that is a real possibility) — a
 * refusal must never fail silently, which is the whole reason it stopped being a
 * line of text under the submit button.
 */
function notifyBlocked(title, body) {
  if (window.HAWKEYE_MODAL) window.HAWKEYE_MODAL(title, body, '');
  else if (window.hkAlert) window.hkAlert(body, { title });
  const s = $('submit-status');
  if (s) s.textContent = body; // still recorded in place for screen readers
}
let autoLocateRan = false;
function show(screenId) {
  for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== screenId;
  window.scrollTo(0, 0); // each screen starts at the top, not the old scroll pos
  // GPS FIRST, EVERY FLOW, EVERY PLATFORM: arriving at "which unit?" IS the
  // request to find it, so the lookup runs itself rather than waiting on a
  // press. btn-locate's handler already ends every failure somewhere usable —
  // a message plus the register browser opened — so firing it unprompted cannot
  // strand anyone. It SUGGESTS only; selecting a unit is still a deliberate tap.
  // Once per session: a return trip to this screen (changing unit, a rejected
  // submit) must not re-trigger a lookup the observer did not ask for.
  // The unit picker now lives on the report screen (step 2), so that is where
  // the lookup arms. Once per session: a return trip — changing unit, a rejected
  // submit — must not re-trigger a search the observer did not ask for.
  if (screenId === 'screen-submit' && !autoLocateRan && $('btn-locate')) {
    autoLocateRan = true;
    // The button is NOT renamed here. It used to read "Search near me again"
    // before any search had run — offering to repeat something that had never
    // happened once. The handler renames it after a search actually completes.
    setTimeout(() => $('btn-locate').onclick(), 0); // after this screen paints
  }
  // Mark the auth step so the app can strip its chrome: nothing in the shell
  // should be reachable before sign-in, and a header/tab bar around a sign-in
  // form makes it look like a web page rather than an app screen. Scoped to the
  // register screen only — the report flow that follows still needs navigation.
  document.documentElement.classList.toggle('auth-screen', screenId === 'screen-register');
}
let lastFix = null; // most recent successful GPS fix
// maximumAge 30s, not 0: the keeper is already feeding lastFix, and demanding a
// brand-new satellite fix made the FIRST lookup race a cold GPS start and lose
// — the observer saw "failed", tapped the button, and won only because the
// first attempt had warmed the chip. A 30s-old fix is ample to shortlist units.
// On failure, fall back to whatever the keeper last saw before giving up.
function getPosition() {
  return new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        lastFix = pos;
        resolve(pos);
      },
      (err) => (lastFix ? resolve(lastFix) : reject(err)),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    ),
  );
}
// Capture-time fix: fast (accepts a <30 s old reading), falls back to the last
// known fix — each photo gets GPS-stamped the moment it is taken.
async function getCaptureFix() {
  // A FIX THE KEEPER TOOK MOMENTS AGO IS AS GOOD AS ONE TAKEN NOW — the observer
  // has not moved between the shutter and this line.
  //
  // This used to always ask for a fresh high-accuracy lock. Indoors that burns
  // the entire 8 s timeout and then falls back to `lastFix` ANYWAY — the same
  // value this returns immediately — so the shutter appeared dead for 5-7 s and
  // step 1 could not fold until it resolved. It really was faster by a window:
  // outdoors the lock returned quickly, indoors it always timed out.
  if (lastFix && Date.now() - lastFix.timestamp < 30000) return lastFix;
  try {
    return await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          lastFix = pos;
          resolve(pos);
        },
        reject,
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 },
      ),
    );
  } catch {
    return lastFix;
  }
}
/**
 * LATENT LOCATION KEEPER — keeps `lastFix` warm for as long as the app is in use.
 *
 * Every expensive moment in this product needs a fix: both photos are
 * GPS-stamped at the shutter, the submission carries its own fix, and the
 * near-me lookup cannot start without one. A cold `getCurrentPosition` on a
 * phone can take many seconds, and it was being paid at exactly the wrong times
 * — at the shutter, with a crowd forming, or on arriving at the unit step.
 *
 * watchPosition rather than a polling interval: the OS is already tracking
 * position for other apps and coalesces subscribers, so this rides along with
 * what the platform is doing anyway instead of forcing a fresh fix on a timer.
 *
 * Suspended whenever the page is hidden, so a backgrounded tab is never holding
 * the GPS open. Resumed on return, because a fix from before the observer
 * travelled is worse than no cached fix at all.
 */
let geoWatchId = null;
function startLocationKeeper() {
  keeperWanted = true;
  if (geoWatchId != null || !navigator.geolocation) return;
  geoWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      lastFix = pos;
      prefetchNearby(); // first fix arms the unit list before its turn comes
    },
    () => { /* denied/unavailable — every caller already has its own fallback */ },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 15000 },
  );
}
function stopLocationKeeper() {
  if (geoWatchId == null) return;
  navigator.geolocation.clearWatch(geoWatchId);
  geoWatchId = null;
}
let keeperWanted = false; // only true once the report flow has asked for it
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopLocationKeeper();
  // Resume ONLY if the flow had it running. Without this guard, backgrounding
  // and returning to the sign-in screen would start the keeper there — exactly
  // the context-free permission prompt moving it out of page load avoided.
  else if (keeperWanted) startLocationKeeper();
});

/**
 * NEAR-ME PREFETCH. The unit list is fetched as soon as a fix exists, not when
 * the observer reaches the unit step, so the step opens already populated
 * instead of spending its first seconds on a round trip.
 *
 * Cached against the position it was fetched from and re-fetched once the
 * observer has moved past the staleness bounds — a list from 500 m ago is the
 * wrong list, and silently showing it would be worse than a short wait.
 */
let nearbyCache = null; // { lat, lng, at, body }
const NEARBY_MAX_AGE_MS = 120000;
const NEARBY_MAX_MOVE_M = 150;
// Metres between two fixes. The server has its own haversine; this side had
// none, and the cache is only sound if it can tell that the observer moved.
function fixDistanceM(aLat, aLng, bLat, bLng) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLng = (bLng - aLng) * rad;
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
function nearbyCacheUsable() {
  if (!nearbyCache || !lastFix) return false;
  if (Date.now() - nearbyCache.at > NEARBY_MAX_AGE_MS) return false;
  return fixDistanceM(
    lastFix.coords.latitude, lastFix.coords.longitude,
    nearbyCache.lat, nearbyCache.lng,
  ) <= NEARBY_MAX_MOVE_M;
}
async function prefetchNearby() {
  if (!lastFix || nearbyCacheUsable()) return;
  const { latitude: lat, longitude: lng } = lastFix.coords;
  // A ROUNDED position on the wire, distances from the exact fix
  // (register-store.js nearQuery). No helper, no warm-up: btn-locate still runs.
  const store = window.registerStore;
  if (!store || !store.nearQuery) return;
  try {
    const { body } = await api(`/api/polling-units?${store.nearQuery(lat, lng)}`);
    nearbyCache = { lat, lng, at: Date.now(), body: store.nearExact(body, lat, lng) };
  } catch { /* best-effort warm-up; btn-locate still does the real fetch */ }
}

/* KEY BESIDE ENGLISH, RESOLVED WHEN SHOWN. These reach the reader through
   hkAlert, the refusal modal and the status line. A module-level constant is
   built once, before the language bundle has loaded, so a T() here would freeze
   every refusal in English — the key travels beside the English and
   errorText() resolves it at the moment the message is written. */
const ERRORS = {
  outside_geofence: ['observe.err.outside-geofence', 'You are too far from this polling unit to report it.'],
  too_far_from_unit: ['observe.err.too-far-from-unit', 'You are too far from this polling unit — report only while standing there.'],
  sms_send_failed: ['observe.err.sms-send-failed', 'Could not deliver your code just now — wait a minute and tap Resend code.'],
  otp_incorrect: ['observe.err.otp-incorrect', 'That code is not right — check it and try again.'],
  otp_expired: ['observe.err.otp-expired', 'That code has expired — tap "Resend code" to get a fresh one.'],
  too_many_attempts: ['observe.err.too-many-attempts', 'Too many wrong tries — tap "Resend code" and enter the fresh code.'],
  too_many_requests: ['observe.err.too-many-requests', 'Too many requests from your connection — wait a few minutes and try again.'],
  gps_accuracy_too_low: ['observe.err.gps-accuracy-too-low', 'GPS signal too weak — move to open sky and retry.'],
  photo_not_fresh: ['observe.err.photo-not-fresh', 'Photos too old — capture them again and submit immediately.'],
  photo_required: ['observe.err.photo-required', 'The result sheet photo is missing.'],
  venue_photo_required: ['observe.err.venue-photo-required', 'A distinct photo of the polling unit surroundings is required.'],
  duplicate_image: ['observe.err.duplicate-image', 'One of these exact photos was already submitted by someone.'],
  near_duplicate_image: ['observe.err.near-duplicate-image', 'A near-identical copy of one of these photos was already submitted.'],
  already_submitted: ['observe.err.already-submitted', 'You have already reported this election for this polling unit.'],
  unknown_contest: ['observe.select-which-election-you-are-reporting', 'Select which election you are reporting.'],
  contest_not_applicable: ['observe.err.contest-not-applicable', 'That election does not take place at this polling unit (the FCT has no governorship or state assembly).'],
  photo_location_mismatch: ['observe.err.photo-location-mismatch', 'Your photos were taken somewhere else — capture both here and submit immediately.'],
  bad_signature: ['observe.err.bad-signature', 'Signature check failed — refresh and try again.'],
  invalid_votes: ['observe.err.invalid-votes', 'Check the counts — whole numbers only.'],
  device_already_reported_race: ['observe.err.device-already-reported-race', 'This device has already reported this election — one report per race per device.'],
  device_too_fast: ['observe.err.device-too-fast', 'This device just submitted a report — wait a few minutes and try again.'],
  reporting_not_open: ['observe.err.reporting-not-open', 'Result reporting opens on election day, when polls open. Come back then.'],
};
/* SIGN-UP AND SIGN-IN REFUSALS, IN THE READER'S LANGUAGE (first-time
   walkthrough #2). The server's `hint` for most of these is a fixed English
   sentence — "Nigerian mobile, e.g. 08031234567" reached Hausa, Igbo and
   Yorùbá readers verbatim, because explain() put the hint first. Every code the
   auth routes return (backend routes/observers.js: /register, /verify,
   /wa-start, /wa-status, /login, /set-password, /passkeys/login, and the token
   check every authenticated call makes) is answered here instead, so the hint
   is never what a reader sees for these. The four the server already writes in
   the client's language (anonymous_number, channel_required, wa_paid_off,
   sms_off — t(hl, …) from the `lang` this page sends) are left to its hint.
   ORG_ERRORS below covers the organisation-code refusals. Same keys-beside-
   English shape as ERRORS: resolved when shown, never at import. */
const AUTH_ERRORS = {
  invalid_phone: ['auth.err.invalid-phone', 'Enter a Nigerian mobile number, e.g. 08031234567.'],
  not_a_nigerian_number: ['auth.err.foreign-phone', 'A number from outside Nigeria works only if it is on our list. If yours is, check every digit, including the country code (e.g. +1).'],
  account_exists: ['auth.err.account-exists', 'This number is already registered. Sign in with your password, or reset it.'],
  password_login_unavailable: ['auth.err.password-login-unavailable', 'Password sign-in is not available for this number. Sign in with a one-time code, then set a password on your profile. If you deleted your account, signing in this way restores it.'],
  wrong_password: ['auth.err.wrong-password', 'Wrong password. Forgot it? Sign in with a one-time code to reset it.'],
  password_too_short: ['auth.password-too-short', 'Your password must be at least 8 characters.'],
  password_too_long: ['auth.err.password-too-long', 'That password is too long (200 characters max).'],
  current_password_wrong: ['auth.err.current-password-wrong', 'Enter your current password — or sign in with a one-time code first to reset it.'],
  passkey_failed: ['passkey.failed', 'That passkey did not work here. Sign in another way.'],
  passkeys_unavailable: ['passkey.unavailable', 'Passkeys are not available here. Sign in another way.'],
  wa_inbound_unavailable: ['auth.wa-unavailable', 'WhatsApp sign-in is not available right now. Use Telegram instead.'],
  wa_code_expired: ['auth.wa-expired', 'This code has expired. Start again for a new one.'],
  invalid_public_key: ['auth.err.device-key', "This device's sign-in key did not work. Refresh the page and try again."],
  device_required: ['auth.err.device-key', "This device's sign-in key did not work. Refresh the page and try again."],
  signed_in_elsewhere: ['auth.signed-out-elsewhere', 'You were signed out because this account signed in on another device.'],
  missing_token: ['notifications.session-expired', 'Your session has expired.'],
  invalid_token: ['notifications.session-expired', 'Your session has expired.'],
  unknown_observer: ['notifications.session-expired', 'Your session has expired.'],
  device_mismatch: ['notifications.session-expired', 'Your session has expired.'],
};
const errorText = (code) => {
  const e = ERRORS[code] || AUTH_ERRORS[code];
  return e ? T(e[0], e[1]) : null;
};
/* A NUMBER FROM OUTSIDE NIGERIA was told to "Enter a Nigerian mobile number",
   even one the owner had added to the guest list and the reader had mistyped by
   a digit (2026-12-23). Told apart by its form only, so nothing here says
   whether a number is on that list. Twin of native lib/foreign-number.ts. */
function looksForeign(raw) {
  const s = String(raw == null ? '' : raw).replace(/[^\d+]/g, '');
  if (/^(\+|00)[1-9]/.test(s)) return !/^(\+|00)234/.test(s);
  return s.length >= 10 && !/^(0|234)/.test(s) && !/^[789]\d{9}$/.test(s);
}
/* `via`: 'call' and 'org' only ever take a Nigerian number (server nigerianPhone). */
function badNumberText(via) {
  const field = $('auth-input');
  const typed = (authMode === 'otp' ? '' : (field && field.value)) || pendingPhone;
  if (via !== 'org' && looksForeign(typed)) {
    return via === 'call'
      ? T('auth.err.foreign-call', 'Calls only work with a Nigerian number. Choose WhatsApp or Telegram instead.')
      : T('auth.err.foreign-phone', 'A number from outside Nigeria works only if it is on our list. If yours is, check every digit, including the country code (e.g. +1).');
  }
  return errorText('invalid_phone');
}
/* The client's own sentence first for every auth code. For the rest (the report
   refusals) the server's hint can carry detail — a distance, a limit — so it
   still leads in English; in any other language our translated sentence beats
   an English hint. */
const explain = (body, via) => {
  const code = body && body.error;
  if (code === 'invalid_phone') return badNumberText(via);
  if (AUTH_ERRORS[code]) return errorText(code);
  const own = errorText(code);
  const lang = (window.HawkeyeI18n && window.HawkeyeI18n.current) || chosenLang() || 'en';
  if (own && lang !== 'en') return own;
  // NEVER THE RAW CODE (ONB-07). A 500 printed "internal_error" under the
  // field in every language, and a proxy's HTML 502 a bare "Something went
  // wrong." with no next step. A code we have no sentence for, with no hint,
  // is the server's trouble: say so, in the reader's language, and what to do.
  return (body && body.hint) || own
    || T('observe.server-busy-try-again', 'Hawkeye is busy — try again in a minute.');
};
/* /login's too_many_attempts is about PASSWORDS — ten wrong ones in an hour —
   not the code-entry limit ERRORS describes ("tap Resend code"). */
const explainLogin = (body) => (body && body.error === 'too_many_attempts'
  ? T('auth.err.too-many-passwords', 'Too many wrong passwords. Wait an hour, or sign in with a one-time code instead.')
  : explain(body));

// Mirror of backend/src/services/scope.js — the polling unit determines the race.
// The FCT has an appointed minister: no governorship, no state assembly.
/* Keyed (flow walkthrough REP-LANG-01): a Hausa reader saw this whole scope
   line in English. Resolved when drawn, never at import. */
const stateLabel = (s) => (s === 'FCT' ? T('observe.the-fct', 'the FCT') : T('observe.state-label', '{state} State', { state: s }));
// `states` (optional) = a single-state election's allowlist (e.g. Osun 2026
// pilot); absent/empty ⇒ nationwide. Mirror of backend scope.js.
const contestApplies = (u, contest, states) =>
  !(u.state === 'FCT' && (contest === 'GOV' || contest === 'SHA'))
  && (!states || !states.length || states.includes(u.state));
function contestScope(u, contest) {
  switch (contest) {
    case 'SEN':
      return u.senatorial
        ? T('observe.scope-sen', '{district} Senatorial District, {state}', { district: u.senatorial, state: stateLabel(u.state) })
        : T('observe.scope-sen-missing', '{state} — senatorial district not on register', { state: stateLabel(u.state) });
    case 'REP':
      return u.federal_constituency
        ? T('observe.scope-rep', '{district} Federal Constituency, {state}', { district: u.federal_constituency, state: stateLabel(u.state) })
        : T('observe.scope-rep-missing', '{state} — federal constituency not on register', { state: stateLabel(u.state) });
    case 'GOV':
      return T('observe.scope-gov', '{state} State Governorship', { state: u.state });
    case 'SHA':
      return T('observe.scope-sha', '{state} State House of Assembly (constituency covering {lga} LGA)', { state: u.state, lga: u.lga });
    default:
      return T('observe.scope-pres', 'Presidential — national contest');
  }
}
// A scheduled election (server sends open:false + opensAt until poll-open on
// election day) cannot be reported early — submit stays disabled with a notice.
const selectedContestClosed = () => {
  const c = contests.find((x) => x.code === $('sel-contest').value);
  return Boolean(c && c.open === false);
};
function updateScopeNotice() {
  if (!selectedPu) return;
  const contest = $('sel-contest').value;
  const c = contests.find((x) => x.code === contest);
  const when = c?.date
    ? ` · ${new Date(c.date + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`
    : '';
  const notYet = c && c.open === false && c.opensAt
    ? ' ' + T('observe.reporting-opens-when-polls-open', 'Result reporting opens when polls open — {when}.', { when: new Date(c.opensAt).toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' }) })
    : '';
  $('contest-scope').textContent = contest
    ? (c?.election
      ? T('observe.you-are-reporting-election', 'You are reporting: {scope} — {election}{when}.', { scope: contestScope(selectedPu, contest), election: c.election, when })
      : T('observe.you-are-reporting', 'You are reporting: {scope}.', { scope: contestScope(selectedPu, contest) })) + notYet
    : !contests.length || [...$('sel-contest').options].some((o) => o.value && !o.disabled)
      ? T('observe.choose-election-before-continuing', 'Choose which election you are reporting before continuing.')
      // Every race here is closed (markClosedRaces): say so, rather than ask
      // for a choice that cannot be made.
      : T('observe.no-race-open-here', 'No election is open for reporting at this unit yet. Each race shows the day it opens.');
  updateSubmitState();
}

/* Keys, not words: a module-level map of T() results would freeze in English
   before the dictionary lands, so the label is resolved where it is drawn. */
const TIER_LABEL = {
  verified: ['common.tier-verified', '📍 location verified'],
  crowd: ['common.tier-crowd', '◌ crowd-confirmed location'],
  geocoded: ['common.tier-geocoded', '◌ located from map data (unconfirmed)'],
  unmapped: ['common.tier-unmapped', '⚠ location not yet verified'],
  unverified: ['common.tier-unverified', '⚠ location unverified — its map position could not be confirmed'],
};
const tierLabel = (tier) => T(...(TIER_LABEL[tier] || TIER_LABEL.unmapped));
/**
 * A pin more than 25 km from the unit's own envelope is not a position. The
 * INEC locator load numbered FCT 15 where the register numbers it 37, so every
 * state from Gombe to FCT carries its predecessor's pins — Kubwa units sit in
 * Zamfara, 436 km from an observer standing 20 km away. The server now withholds
 * such a pin (backend/src/services/pin-trust.js, same rule); this catches rows
 * from an older server or a cache. Mirrors native/src/lib/geofence.ts.
 */
const pinContradictsEnvelope = (u) => {
  if (u.lat == null || u.lng == null || u.approx_lat == null || u.approx_lng == null) return false;
  const rad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(rad(u.approx_lat - u.lat) / 2) ** 2
    + Math.cos(rad(u.lat)) * Math.cos(rad(u.approx_lat)) * Math.sin(rad(u.approx_lng - u.lng) / 2) ** 2;
  const m = 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
  return m > Math.max(25000, (Number(u.approx_radius_m) || 0) * 1.5 + 2000);
};
// `crowd_mapped` is graded FIRST, ahead of the server's own tier: /api/polling-units
// runs pollingUnits.js:tierOf(), which calls any row holding `lat` 'verified' — including
// a promoted crowd median (mapping.js writes the clustered median into `lat` alongside
// coords_source='crowd_mapped'). Matches native's rowTier (native/src/app/map-unit.tsx),
// so a crowd-confirmed location is never overstated as verified.
const tierOf = (u) =>
  u.pin_unverified || pinContradictsEnvelope(u)
    ? 'unverified'
    : u.coords_source === 'crowd_mapped'
      ? 'crowd'
      : u.locationTier || (u.lat != null ? 'verified' : u.crowd_lat != null ? 'crowd' : 'unmapped');

// ---------- state ----------
let selectedPu = null;
let parties = [];
/**
 * THE COUNTS STEP MUST NEVER BE EMPTY.
 *
 * If /api/parties yielded nothing — offline, a bad response, anything —
 * buildVoteRows() rendered an empty div, and step 4 became a card with a filter
 * box, a serial field and NOWHERE TO TYPE A SINGLE NUMBER. That shipped: an
 * observer reached the counts step with no count to enter, and "Verify counts"
 * then refused because it could find no inputs, which read as a broken button.
 *
 * INEC's register of parties changes rarely (it last grew in Feb–Mar 2026:
 * DLA, NDC, NDP), so a bundled copy is a safe floor. It must equal
 * backend/src/data/parties.json — tests/party_register_test.mjs holds them
 * together. The live list still wins whenever it arrives, and a good response
 * is cached so the next run starts from real data.
 */
const FALLBACK_PARTIES = [
  ['A', 'Accord'], ['AA', 'Action Alliance'], ['AAC', 'African Action Congress'],
  ['ADC', 'African Democratic Congress'], ['ADP', 'Action Democratic Party'],
  ['APC', 'All Progressives Congress'], ['APGA', 'All Progressives Grand Alliance'],
  ['APM', 'Allied Peoples Movement'], ['APP', 'Action Peoples Party'], ['BP', 'Boot Party'],
  ['DLA', 'Democratic Leadership Alliance'], ['LP', 'Labour Party'],
  ['NDC', 'Nigeria Democratic Congress'], ['NDP', 'National Democratic Party'],
  ['NNPP', 'New Nigeria Peoples Party'], ['NRM', 'National Rescue Movement'],
  ['PDP', 'Peoples Democratic Party'], ['PRP', 'Peoples Redemption Party'],
  ['SDP', 'Social Democratic Party'], ['YP', 'Youth Party'],
  ['YPP', 'Young Progressives Party'], ['ZLP', 'Zenith Labour Party'],
].map(([code, name]) => ({ code, name }));

/** The last good /api/parties response. Same idea as cachedContests(). */
function cachedParties() {
  try {
    const v = JSON.parse(localStorage.getItem('hawkeye_parties') || 'null');
    return Array.isArray(v) && v.length ? v : null;
  } catch { return null; }
}
let contests = [];
let logos = null; // party code -> official emblem path (logos/manifest.json)
// cameraStream/capturing now live in capture.js — the single camera owner.
const shots = { sheet: null, venue: null }; // { blob, capturedAt } — a joined sheet also has { parts }
/* SEVERAL PHOTOS OF ONE SHEET (sheet-parts.js). The camera's own frames of the
   sheet, top first, kept in memory so each join starts from the originals
   rather than re-compressing an already-joined JPEG. Not in the draft: a
   restored draft keeps its joined photo, and a part added after a restore is
   joined onto that. `sheetAppending` holds while the observer is adding parts:
   the sheet's unit code is read from the FIRST photo only, so a later part's
   OCR (which has no code on it) cannot replace that offer with "unread". */
let sheetPartFrames = null;
let sheetAppending = false;
/* Everything the reader recognised on the sheet photo, every part of a joined
   one, for paintSheetChecks. Not in the draft: the checks are a nudge at the
   wall, not part of the report. */
let sheetText = '';

// ---------- registration (single pane: phone first, then OTP in the same input) ----------
/* ONE ORDER ON EVERY SURFACE (flow walkthrough ONB-03, R-ORG-CODE-ORDER):
   number + route (+ an invite or ORG code on sign-up) -> the code -> THEN
   "Create your password", typed twice -> on. The password used to be asked up
   front, beside the number and again beside the code, because the free
   WhatsApp route signs in by itself the moment the message lands. Native has
   always asked it AFTER the proof, and the server takes it then: /set-password
   accepts a new password alone for 15 minutes after a phone proof (backend
   routes/observers.js). Twin of native sign-in.tsx request -> otp | wa-send ->
   set-password.
     authMode     the step on screen: 'phone' (number + route), 'password'
                  (sign-in), 'otp' (the code), 'wa' (send us the code), 'setpw'
                  (choose a password), 'exists' (already registered)
     authPurpose  what a code is FOR: 'signup', 'reset' (forgot password) or
                  'no-password' (an account from before passwords) */
let authMode = 'phone';
let authPurpose = 'signup';
let pendingPhone = '';
/* The proof that signed this device in, kept for the step after it:
   { token, isNew, needsUnit, hasPassword, org }. null until a proof lands. */
let proof = null;
/* /api/health waInbound: the WhatsApp choice runs in reverse (free). Set by
   revealSmsOptionIfEnabled(); false until the server says otherwise. */
let WA_INBOUND = false;
/* /api/health waPaidOtp: the server will send a PAID WhatsApp code (WA_PAID_OTP
   on). False until it says so — fail closed: every "get a code on WhatsApp"
   link stays hidden, and the WhatsApp choice is the free route or nothing.
   WA_HEALTH: the server has answered at all (only then may WhatsApp be hidden). */
let WA_PAID = false;
let WA_HEALTH = false;
/* The free WhatsApp route in progress (startWaSend), or null. Declared up here
   because resetAuthPane() reads it. */
let wa = null;   // { pollToken, code, link, number, deadline, delay, timer, busy, fails, gen }
let waGen = 0;
/* /api/health callVerify: the free missed-call route (sign-up only) is running.
   Fail closed, as the WhatsApp switches. The route in progress (startCallSend),
   or null — declared up here because the pane painter reads both. */
let CALL_VERIFY = false;
let call = null;   // { pollToken, number, display, tel, deadline, timer, tick, busy, fails, started, state }
/* Why the "already exists" step showed BEFORE a proof: '' (a refused code) or
   'call' (a missed call from a number that has an account). */
let existsVia = '';

// Why the user is registering, from the CTA (?intent=observe|map|incident).
// Drives the verification heading and where we send them once verified.
const RAW_INTENT = new URLSearchParams(location.search).get('intent'); // null = plain sign-in
const AUTH_INTENT = RAW_INTENT || 'observe';
const INTENT_LABEL = { observe: 'Become an Observer', map: 'Map a Polling Unit', incident: 'Report an Incident' };
const INTENT_DEST = { map: 'map-unit.html', incident: 'incidents.html' };
// 'signin' = a RETURNING observer from the header/hero link. It opens straight in
// password mode and lands on index.html (their dashboard) once authenticated —
// afterVerified() already routes every non-'observe' intent there, so returning
// users no longer get dropped into the report flow's unit picker.
const IS_SIGNIN = AUTH_INTENT === 'signin';

/* LANGUAGE ON THE SIGN-UP / SIGN-IN SCREEN (first-time walkthrough #4). This
   screen hides the header and with it the EN/HA button, so someone who arrived
   in the wrong language had to leave to change it. #auth-lang is the header
   button's twin: same one-tap cycle (HawkeyeLang.cycle — remembers, tells the
   server, settles the first-run prompt), same code on its face, repainted on
   every 'hawkeye-lang'. Nothing typed is lost: the page is not reloaded. */
(function authLang() {
  const b = $('auth-lang');
  if (!b || !window.HawkeyeI18n || !window.HawkeyeLang) return;
  const paint = () => {
    const code = String(window.HawkeyeI18n.current || 'en').toUpperCase();
    b.textContent = code;
    b.setAttribute('aria-label', window.HawkeyeI18n.t('lang.current', 'Language') + ': ' + code);
  };
  b.addEventListener('click', () => (window.HawkeyeLang.cycle || window.HawkeyeLang.open)());
  document.addEventListener('hawkeye-lang', paint);
  paint();
  b.hidden = false;
})();

// Telegram hybrid /report handoff: PU + votes were chosen in chat; prefill and
// jump straight to the live-capture screen (the photo + signature must happen here).
const QP = new URLSearchParams(location.search);
const PREFILL = (QP.get('pu') && QP.get('contest')) ? {
  pu: QP.get('pu'), contest: QP.get('contest'),
  votes: (() => { try { return JSON.parse(QP.get('votes') || '[]'); } catch { return []; } })(),
} : null;
// The signed-out access guard (authgate.js) sends users here with ?next=<page> —
// the gated page they were trying to open. Honour it once authenticated. Relative
// .html paths only, so it can never be turned into an open redirect.
const NEXT_DEST = (() => {
  const n = QP.get('next');
  return n && /^[a-z0-9_\-]+\.html(?:\?[^#]*)?$/i.test(n) ? n : null;
})();
// THE DESTINATION SURVIVES A SWITCH BETWEEN SIGN-IN AND SIGN-UP. join.html sends
// a signed-out invitee here with next=join.html?t=…, and most invitees have no
// account, so they tap "Sign Up" — whose static href dropped next=, and with it
// the invitation. Delegated, because i18n re-renders both lines' innerHTML.
if (NEXT_DEST) document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('#signup-line a, #signin-line a');
  if (!a) return;
  const u = new URL(a.getAttribute('href'), location.href);
  u.searchParams.set('next', NEXT_DEST);
  e.preventDefault();
  location.assign(u.pathname + u.search);
}, true);
// The "To Become an Observer, verify your phone below." banner is gone: the
// heading and lede already say it, and a tinted notice above them made the
// sign-up screen look cluttered. Kept as a no-op so the intent plumbing (which
// still drives the destination after verifying) doesn't need unpicking.
function applyIntentCopy() { /* intentionally empty — see note above */ }
// Sign-in mode (?intent=signin): password field up front for returning observers,
// the code route one tap away via #pw-link, and a "Sign up" escape hatch so
// someone without an account isn't stranded on a password field. Puts the pane
// back on that first step; paintAuthStep() draws it.
function applySignInMode() {
  if (!IS_SIGNIN) return;
  authMode = 'password';
  authPurpose = 'reset';
  const title = $('register-title');
  if (title) title.textContent = T('observe.sign-in', 'Sign In');
  // "One number, one observer" is a sign-UP promise; a returning observer has
  // already made it.
  const lede = $('register-lede');
  if (lede) lede.textContent = T('auth.number-never-stored', 'Your number is never stored.');
  paintAuthStep();
}

/**
 * EVERY STEP OF THE PANE, DRAWN FROM authMode AND authPurpose: what is on
 * screen and every line a script writes into it. Idempotent, and it never
 * touches what was typed, so the language listener simply runs it again.
 *
 * One painter, because the toggles were spread over six handlers and two mode
 * painters — and a language change on the sign-in page's code step re-ran the
 * sign-in painter, which reset the mode and put the password field back.
 *
 * Sign-up: number + route + the invite/ORG field (the sign-in link and the
 * practice card with it) -> code -> password. Sign-in: number + password, with
 * "Forgot your password?" into the code route and "Sign up" across. A code in
 * flight hides every "go somewhere else" link: it is noise by then, and the
 * practice card above pushed the code field away from the keyboard (ONB-06).
 */
function paintAuthStep() {
  const m = authMode;
  const up = !IS_SIGNIN;
  const vis = (id, on) => { const el = $(id); if (el) el.hidden = !on; };
  const asks = m === 'phone' || m === 'password' || m === 'otp';   // the one input is on screen
  // styles.css: under .pw-reset the sign-in page's route picker and password
  // box follow their hidden attributes; without it they are pinned to the
  // password step (the class is set during parse, by observe.html).
  document.documentElement.classList.toggle('pw-reset', IS_SIGNIN && m !== 'password');
  vis('auth-input', asks);
  vis('auth-input-label', asks);
  vis('auth-why', m === 'phone' && authPurpose === 'no-password');
  vis('channel-pick', m === 'phone' && !orgCodeTyped());   // an organisation code sends nothing
  if (m !== 'phone') vis('channel-need', false);
  vis('pw-signin-wrap', m === 'password');
  vis('wa-send', m === 'wa');
  vis('call-send', m === 'call');
  vis('pw-set', m === 'setpw');
  vis('auth-exists', m === 'exists');
  paintCallRoute();
  vis('ref-opt', up && m === 'phone');              // the ONE code field: invite or organisation
  vis('btn-auth', asks || m === 'setpw');
  vis('pw-set-alt-line', m === 'setpw');
  vis('pw-link', IS_SIGNIN && (m === 'password' || m === 'phone'));
  vis('signin-line', up && m === 'phone');
  vis('signup-line', IS_SIGNIN && m === 'password');
  // A practice link on every first step: the big card on sign-up, a light line
  // on sign-in (a returning observer doesn't need the pitch).
  vis('starter-card', up && m === 'phone');
  vis('practice-line', IS_SIGNIN && (m === 'password' || m === 'phone'));
  vis('otp-resend', m === 'otp');
  vis('auth-reset', m === 'otp' || m === 'wa' || m === 'call');
  vis('otp-phone', false);

  // The field and its label move with the step: a label still reading
  // "Mobile Number" over an input that wants a code describes the
  // wrong input, and it is the one thing the reader reads before typing.
  const input = $('auth-input');
  const code = m === 'otp';
  if (input && asks) {
    input.placeholder = code ? T('observe.enter-otp', 'Enter OTP') : '0803 123 4567';
    input.inputMode = code ? 'numeric' : 'tel';
    input.autocomplete = code ? 'one-time-code' : 'tel';
  }
  // keyedText, not textContent: the label and #pw-link carry their own
  // data-i18n, and menu.js sweeps apply() over the page on every language
  // change — which put "Mobile Number" back over the code field.
  if ($('auth-input-label') && asks) {
    keyedText($('auth-input-label'), code ? 'observe.enter-otp' : 'observe.mobile-number', code ? 'Enter OTP' : 'Mobile Number');
  }
  if ($('auth-why')) $('auth-why').textContent = T('auth.no-password-yet', 'This account has no password yet. Sign in with a code and set one now.');
  // keyedText too (ONB-21): painted before the bundle landed, textContent stayed
  // English for good on Lite; a keyed button is fixed by the next apply() pass.
  if ($('btn-auth')) {
    const [k, en] = code ? ['observe.verify-otp', 'Verify OTP']
      : m === 'password' ? ['observe.sign-in', 'Sign In']
        : m === 'setpw' ? ['auth.pw-save-continue', 'Save password and continue']
          : orgCodeTyped() ? ['auth.org-create-account', 'Create account']
            : ['observe.send-code', 'Send Code'];
    keyedText($('btn-auth'), k, en);
  }
  if ($('pw-link') && IS_SIGNIN) {
    if (m === 'password') keyedText($('pw-link'), 'observe.forgot-your-password', 'Forgot your password?');
    else keyedText($('pw-link'), 'observe.sign-in-with-password-instead', 'Sign in with your password instead');
  }
  paintResend();
  if ($('auth-reset')) $('auth-reset').textContent = T('observe.use-a-different-number', '← Use a Different Number');

  if (m === 'setpw') {
    const p = authPurpose;
    $('pw-set-title').textContent = p === 'reset' ? T('auth.pw-reset-title', 'Choose a New Password')
      : p === 'no-password' ? T('auth.pw-set-title', 'Set Your Password')
        : T('auth.pw-create-title', 'Create Your Password');
    $('pw-set-body').textContent = p === 'reset' ? T('auth.pw-reset-body', 'Your number is verified. Pick a new password — at least 8 characters.')
      : p === 'no-password' ? T('auth.pw-set-body', 'Your number is verified. Choose a password — at least 8 characters — and use it to sign in on any device from now on.')
        : T('auth.pw-create-body', 'Verified. Choose a password — at least 8 characters.');
    $('pw-set-alt').textContent = mustSetPw()
      ? T('auth.pw-not-now-sign-out', 'Not now — sign out')
      : T('auth.pw-keep-current', 'Keep my current password');
  }
  if (m === 'exists') {
    // BEFORE a code nobody is signed in; AFTER a proof the session is live —
    // different offers, and getting it wrong would put "Continue" in front of
    // someone who is not signed in.
    const after = !!proof;
    const phone = pendingPhone;
    $('exists-title').textContent = T('auth.exists-title', 'This account already exists');
    $('exists-body').textContent = after
      ? T('auth.exists-body-after', '{phone} is already registered as an observer, and it already has a password. Nothing new was created — your reports and your observer ID are as you left them.', { phone })
      // A missed call only ever CREATES an account (caller ID can be forged),
      // so the server issued nothing; said in the call's own words.
      : existsVia === 'call'
        ? T('auth.call-has-account', 'This number already has an account — sign in instead. Nothing new was created.')
        : T('auth.exists-body-before', '{phone} is already registered as an observer. Sign in with your password — no code was sent, and nothing new was created.', { phone });
    $('exists-go').textContent = after ? T('auth.exists-continue', 'Continue to Hawkeye') : T('auth.exists-sign-in', 'Sign in instead');
    $('exists-reset').textContent = after ? T('auth.exists-set-new', 'Forgot your password? Set a new one') : T('auth.exists-reset', 'Forgot your password? Reset it');
    $('exists-back').textContent = after
      ? T('auth.exists-sign-out', 'Not your number? Sign out and start again')
      : T('observe.use-a-different-number', '← Use a Different Number');
  }
  // Waiting on a WhatsApp message: the panel's own lines, in this language.
  if (m === 'wa' && wa) {
    $('wa-body').textContent = WA_BODY();
    if (wa.number) $('wa-number').textContent = T('auth.wa-number', 'Or send the code yourself to {number}.', { number: wa.number });
    if (wa.deadline) waStatus(WA_WAITING(), true);
    else waStatus(T('auth.wa-expired', 'This code has expired. Start again for a new one.'));
  }
  // Waiting on a missed call: the same, plus the line that names both numbers.
  if (m === 'call' && call) {
    $('call-body').textContent = T('auth.call-body', 'Call {number} from {phone}.', { number: call.display, phone: pendingPhone });
    $('call-number').textContent = call.display;
    $('call-desk').textContent = T('auth.call-desktop', 'Dial it from the phone with {phone}, not from this computer.', { phone: pendingPhone });
    $('call-sim').textContent = T('auth.call-dual-sim', 'On a two-SIM phone, call from the SIM with {phone}.', { phone: pendingPhone });
    paintCallLive();
  }
  syncChannelGate();
  paintPasskeySignIn();
}
/* Only a reset of an account KNOWN to have a password may keep it; a sign-up,
   a rescue, or an account with none must leave this pane with a password. */
const mustSetPw = () => !(authPurpose === 'reset' && proof && proof.hasPassword === true);

/* ---------- Invite or organisation code (sign-up only) ----------
 * ONE field for two kinds of code, told apart by FORMAT (owner decision,
 * 2026-09-28): a friend's invite is six characters; an organisation code is
 * ORG-XXXX-XXXX-XXXX. No invite can start "ORG" (its alphabet has no O), so the
 * prefix alone decides. The invite is the one way a referral survives an App
 * Store install: invite.html prints the code and it is typed here; a link or
 * the Play referrer fills it (referral.js), so the reader sees it came along.
 * The server keeps the rules that matter: a referral is recorded only when
 * /verify CREATES the observer, first code wins; an organisation code is single
 * use and only ever creates an account. Twin of native sign-in.tsx. */

/* A TYPED code. Forgiving of case, spaces and hyphens; strict about the rest —
   stricter than referral.js normalize(), which drops stray characters: right for
   a link, wrong for typing, where "ABCDEOF" (O for 0) would drop to "ABCDEF", a
   stranger's code. Returns '' when nothing was typed, null when it is not a
   code. Twin of native lib/invite-parse.ts typedInviteCode(). */
function typedInviteCode(raw) {
  const c = String(raw || '').toUpperCase().replace(/[\s-]+/g, '');
  if (!c) return '';
  return /^[2-9A-HJKMNP-TV-Z]{6}$/.test(c) ? c : null;
}
(function initInviteField() {
  const input = $('ref-input');
  if (!input) return;
  const parked = (window.HAWKEYE_REFERRAL && window.HAWKEYE_REFERRAL.pending()) || '';
  if (parked) input.value = parked;
  input.addEventListener('input', () => { if ($('ref-err')) $('ref-err').hidden = true; paintCodeKind(); syncOrgMode(); });
  paintCodeKind();
})();
/* False (and the field says why) when the field holds neither kind of code.
   Checked before a paid code goes out, and again before /verify. */
function inviteFieldOk() {
  const input = $('ref-input');
  if (IS_SIGNIN || !input) return true;
  const ok = codeKind(input.value) !== null;
  if ($('ref-err')) $('ref-err').hidden = ok;
  if (!ok) input.focus();
  return ok;
}
/* What /verify carries: on sign-up, whatever the field holds (nothing when the
   person emptied it — their choice, even over a parked code); on sign-in and
   its forgotten-password route, the parked code as before. */
function referralForVerify() {
  const input = $('ref-input');
  if (!IS_SIGNIN && input) return typedInviteCode(input.value) || undefined;
  return (window.HAWKEYE_REFERRAL && window.HAWKEYE_REFERRAL.pending()) || undefined;
}

/* ---------- Organisation code (owner decision D4) ----------
 * A party's or civic partner's single-use code that REPLACES the one-time
 * code: with one in the field, the channel picker goes, "Request OTP" becomes
 * "Create account", nothing is sent, and /api/observers/org-signup creates the
 * account on this number. The server keeps every rule that matters (single use,
 * bound to this number at first use, never opens an existing account):
 * backend/src/services/orgCodes.js. */
// A declaration, not a const: initInviteField (above) paints the kind line at
// load, before this line has run.
function squashCode(raw) { return String(raw || '').toUpperCase().replace(/[\s-]+/g, ''); }
/* 'ORG-XXXX-XXXX-XXXX' for a well-formed organisation code, '' for nothing
   typed, null otherwise. Twin of native lib/auth-copy.ts typedOrgCode(). */
function typedOrgCode(raw) {
  const c = squashCode(raw);
  if (!c) return '';
  const m = /^ORG([2-9A-HJKMNP-TV-Z]{12})$/.exec(c);
  return m ? 'ORG-' + m[1].match(/.{4}/g).join('-') : null;
}
/* Which kind the field holds: '' (empty), 'invite', 'org', or null (neither).
   The ORG prefix decides, so a half-typed organisation code is never taken for
   an invite. Twin of native lib/auth-copy.ts codeKind(). */
function codeKind(raw) {
  const c = squashCode(raw);
  if (!c) return '';
  if (c.startsWith('ORG')) return typedOrgCode(raw) ? 'org' : null;
  return typedInviteCode(raw) ? 'invite' : null;
}
/* The line under the field: a hint while it is empty, then the kind it
   recognised. Errors are #ref-err, shown only when the reader tries to go on. */
function paintCodeKind() {
  const input = $('ref-input');
  if (!input) return;
  const k = codeKind(input.value);
  if ($('ref-hint')) $('ref-hint').hidden = k !== '' && k !== null;
  if ($('ref-kind-invite')) $('ref-kind-invite').hidden = k !== 'invite';
  if ($('ref-kind-org')) $('ref-kind-org').hidden = k !== 'org';
}
/* Organisation mode starts at the prefix, not at a complete code, so the form
   does not flip back and forth while the reader is still typing it. */
const orgCodeTyped = () => !IS_SIGNIN && authMode === 'phone' && !!$('ref-input') && squashCode($('ref-input').value).startsWith('ORG');
function syncOrgMode() {
  if (IS_SIGNIN || authMode !== 'phone' || !$('ref-input')) return;
  // The picker goes (nothing is sent with a code) and the button says
  // "Create account": both drawn by the one painter.
  paintAuthStep();
}
const ORG_ERRORS = {
  org_code_invalid: ['auth.org-code-unknown', 'That organisation code is not valid. Check it with your organisation, or leave the box empty to sign up with a one-time code.'],
  code_is_invite: ['auth.code-invalid', "Not a code we recognise. A friend's invite has 6 letters and numbers; an organisation code looks like ORG-ABCD-EFGH-JKMN."],
  org_code_used: ['auth.org-code-used', 'This organisation code has already been used. Ask your organisation for another one, or sign up with a one-time code.'],
  org_code_revoked: ['auth.org-code-revoked', 'This organisation code has been withdrawn. Ask your organisation for another one, or sign up with a one-time code.'],
  org_code_number_taken: ['auth.org-code-number-taken', 'An organisation code can only create a new account, and this code is now used up. If this number already has an account, sign in with a one-time code. If you deleted your account, signing in that way restores it.'],
  too_many_requests: ['auth.org-code-too-many', 'Too many attempts from this network. Wait an hour and try again.'],
};
/**
 * SIGN-UP AND SIGN-IN ERRORS SIT UNDER THE FIELD (design audit X4).
 *
 * A mistyped number brought up a blocking dialog with OK, hiding the form the
 * observer then had to correct. Native says it in a line below the form; here
 * the line moves to just under the field it is about (the number, the code or
 * the password), the field is marked invalid and focused, and typing clears it.
 * hkAlert stays the fallback for a page without the line.
 */
function authErr(msg, field) {
  const p = $('auth-err');
  if (!p) return void hkAlert(msg);
  const at = field || $('auth-input');
  if (at && at.parentNode && p.previousElementSibling !== at) at.insertAdjacentElement('afterend', p);
  p.textContent = msg;
  p.hidden = false;
  document.querySelectorAll('#auth-card [aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
  if (at) {
    at.setAttribute('aria-invalid', 'true');
    at.setAttribute('aria-describedby', 'auth-err');
    try { at.focus(); } catch (e) { /* not focusable */ }
  }
}
function clearAuthErr() {
  const p = $('auth-err');
  if (p && !p.hidden) { p.hidden = true; p.textContent = ''; }
  document.querySelectorAll('#auth-card [aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
}
['auth-input', 'pw-set-input', 'pw-set-input2', 'pw-signin-input'].forEach((id) => { const el = $(id); if (el) el.addEventListener('input', clearAuthErr); });

async function orgSignUp(phone) {
  const code = typedOrgCode($('ref-input').value);
  if (!code) { if ($('ref-err')) $('ref-err').hidden = false; $('ref-input').focus(); return; }
  if (!phone) return void authErr(T('auth.enter-your-phone-number', 'Enter your phone number.'));
  // NO PASSWORD HERE (R-ORG-CODE-ORDER): the account first, then "Create your
  // password" typed twice — the same step and order as a code sign-up, and as
  // native's onOrgSignup -> set-password.
  // No code comes back to prove the number, so the number is the one thing to
  // get right: the code is tied to it for good. Native's sheet uses the same
  // two answers (native sign-in.tsx, n.auth.org-confirm-yes / -no).
  if (!(await hkConfirm(T('auth.org-confirm-number', 'This code will be tied to {phone} for good. Is this your number?', { phone }), {
    ok: T('auth.org-confirm-yes', 'Yes, create my account'),
    cancel: T('auth.org-confirm-no', 'Change number'),
  }))) return;
  const pair = await ensureKeys();
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const { status, body } = await api('/api/observers/org-signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, orgCode: code, publicKeyJwk, lang: chosenLang() }),
  });
  if (status !== 200) {
    const m = ORG_ERRORS[body && body.error];
    return void authErr(m ? T(m[0], m[1]) : explain(body || {}, 'org'));
  }
  pendingPhone = phone;
  $('ref-input').value = '';
  paintCodeKind();
  adoptProof(body, { org: true });
}

/* ---------- Signed out because the account signed in elsewhere (D3) ----------
 * One device at a time: a sign-in on another device revokes this one's session.
 * authgate.js catches the server's 401 signed_in_elsewhere on every page and
 * leaves this flag; /resume says the same (signedInElsewhere). The sign-in pane
 * explains it — with the count of signed reports still waiting in this phone's
 * outbox, which a 401 never drops — until this device signs in again. */
const K_ELSEWHERE = 'hawkeye_signed_out_elsewhere';
function signedOutElsewhere() { try { return !!localStorage.getItem(K_ELSEWHERE); } catch { return false; } }
function markSignedOutElsewhere() {
  try { localStorage.setItem(K_ELSEWHERE, String(Date.now())); } catch { /* the notice is a courtesy */ }
  paintElsewhere();
}
function clearSignedOutElsewhere() {
  try { localStorage.removeItem(K_ELSEWHERE); } catch { /* nothing to clear */ }
  paintElsewhere();
}
async function paintElsewhere() {
  const el = $('elsewhere-note');
  if (!el) return;
  if (!signedOutElsewhere()) { el.hidden = true; return; }
  let n = 0;
  try { n = window.HawkeyeOutbox ? await window.HawkeyeOutbox.count() : 0; } catch { /* count is optional */ }
  el.textContent = T('auth.signed-out-elsewhere', 'You were signed out because this account signed in on another device.')
    + (n ? ' ' + T('auth.signed-out-elsewhere-queued', 'Signed reports waiting on this phone: {n}. Sign in again here to send them.', { n }) : '');
  el.hidden = false;
}
window.addEventListener('hawkeye-signed-out-elsewhere', () => paintElsewhere());

/**
 * `isNew` is the server's word that this verification CREATED the observer
 * (/api/observers/verify). Only `true` counts: password login never sends it and
 * /telegram-verify does not yet, so anything else keeps the old routing.
 */
function afterVerified(isNew) {
  if (NEXT_DEST) { location.href = NEXT_DEST; return; }
  if (INTENT_DEST[AUTH_INTENT]) { location.href = INTENT_DEST[AUTH_INTENT]; return; }
  // A BRAND-NEW observer is asked for their polling unit once, before anything
  // else. It is what their alerts and the election-day reminder hang off, and
  // the moment they have just signed up is the one time the ask is expected;
  // afterwards it is a Profile setting nobody goes looking for. Skippable; Save
  // and Skip both land on Home. Not when a Telegram /report handoff already
  // carries a unit — that report comes first. (NEXT_DEST and the map/incident
  // intents returned above: those observers came for something specific.)
  //
  // CHOOSE, NOT MAP. This used to be map-unit.html?onboard=1 — a surveying page
  // whose primary action is a GPS capture. choose-unit.html is the chooser, the
  // twin of native's /choose-unit. REPLACE, as native's sign-in does, so Back
  // from it never returns to a finished sign-up form.
  if (isNew === true && !PREFILL) { location.replace('choose-unit.html?onboard=1'); return; }
  // Default intent is 'observe' (AUTH_INTENT), so a fresh verification on this
  // page continues into the report flow even when a shared/og link dropped the
  // ?intent=observe param — matching the signed-in boot path below.
  if (AUTH_INTENT === 'observe') { enterReportFlow(); return; }
  location.href = 'index.html';
}

/* Back to this page's first step (sign-up: number + route; sign-in: number +
   password) — after a sign-in, a "Not now — sign out", a failed fallback.
   THE NUMBER AND THE ROUTE STAY (ONB-14) unless told otherwise: both were the
   reader's own, so keeping them is no default, and a one-digit typo stays a
   one-digit fix. NO DEFAULT CHANNEL still holds — nothing here ever picks one. */
function resetAuthPane({ keepNumber = true } = {}) {
  clearAuthErr();
  // Leaving a WhatsApp send-us-the-code wait (or a missed-call wait): that code
  // stops working.
  waStop(true);
  callStop(true);
  stopResendCooldown();
  clearPendingCode();
  clearPendingPassword();
  const input = $('auth-input');
  const typed = authMode === 'phone' || authMode === 'password' ? input.value : '';
  input.value = keepNumber ? (pendingPhone || typed) : '';
  pendingPhone = '';
  pendingChannel = '';
  proof = null;
  existsVia = '';
  $('otp-hint').textContent = '';
  for (const id of ['pw-signin-input', 'pw-set-input', 'pw-set-input2']) if ($(id)) $(id).value = '';
  authMode = 'phone';
  authPurpose = 'signup';
  if (IS_SIGNIN) applySignInMode(); else paintAuthStep();
}

/* "← Use a different number": back to the number step of the SAME errand
   (sign-up, reset or rescue — native's setStep('request')), the number still in
   the box and the route still picked (ONB-14). */
function backToNumber() {
  clearAuthErr();
  waStop(true);
  callStop(true);   // a call from the old number stops counting (/call-cancel)
  existsVia = '';
  stopResendCooldown();
  clearPendingCode();
  const input = $('auth-input');
  input.value = pendingPhone || input.value;
  pendingPhone = '';
  // The route stays picked too — also after a reload resumed the code step,
  // which brings the number and the route back but not the radio (found by
  // the onboarding walker: "Use a different number" there lost the route).
  if (/^[a-z]+$/.test(pendingChannel) && !pickedChannel()) {
    const r = document.querySelector(`input[name="otp-channel"][value="${pendingChannel}"]`);
    if (r && !(r.parentElement && r.parentElement.hidden)) r.checked = true;   // never a route that is switched off
  }
  $('otp-hint').textContent = '';
  authMode = 'phone';
  paintAuthStep();
  try { input.focus(); } catch { /* not focusable */ }
}

/* Into the code route on the sign-in page — "Forgot your password?" (reset),
   or an account from before passwords (no-password, ONB-12) — keeping the
   number typed. Number + route -> code -> a NEW password: OTP is only ever a
   sign-up or reset tool here, never a way to sign in around a password. */
function startCodeRoute(why) {
  clearAuthErr();
  authPurpose = why;
  authMode = 'phone';
  if ($('pw-signin-input')) $('pw-signin-input').value = '';
  $('otp-hint').textContent = '';
  paintAuthStep();
}

// SIGN-IN ONLY (the link is hidden on sign-up): "Forgot your password?" into
// the code route, and the same link reads "Sign in with your password instead"
// to come back.
if ($('pw-link')) $('pw-link').onclick = (e) => {
  e.preventDefault();
  if (authMode === 'password') return void startCodeRoute('reset');
  clearAuthErr();
  authMode = 'password';
  authPurpose = 'reset';
  $('otp-hint').textContent = '';
  paintAuthStep();
};

/* GOOGLE AD GRANTS (backend routes/ads.js). A new account whose browser
   arrived from a Hawkeye ad (menu.js parked the click code) tells the server
   once, and the server tells Google "this click led to a sign-up". Called only
   when /verify, /wa-status, /call-status or /org-signup said isNew; the server
   checks again (an account made in the last 30 minutes, once). keepalive, so
   a page change right after cannot cancel it. The code is forgotten after any
   answer but a failure to reach the server or a refused session. */
function reportAdSignup(token) {
  const ad = window.HAWKEYE_ADCLICK;
  const click = ad && ad.pending();
  if (!click || !token) return;
  try {
    fetch(API + '/api/ads/signup', {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ kind: click.kind, id: click.id }),
    }).then((r) => { if (r.status < 500 && r.status !== 401) ad.clear(); }).catch(() => { /* kept for the next sign-in */ });
  } catch { /* an ad click is never worth an error */ }
}

/* ---------- After the proof: the password step (ONB-03) ----------
 * THE PHONE IS PROVED — a typed code (/verify), the observer's own WhatsApp
 * message (/wa-status) or an organisation code (/org-signup). ONE tail for all
 * three, as native's afterProof(), so the routes cannot drift: the session is
 * kept at once (the password step needs it), then the step for the purpose
 * they came with. */
function adoptProof(body, { org = false } = {}) {
  localStorage.setItem('hawkeye_token', body.token);
  if (body.isNew === true) reportAdSignup(body.token);
  clearSignedOutElsewhere();
  // Register for push NOW. initPush ran once at launch and never again,
  // so signing in afterwards left this install permanently unregistered —
  // no token, no server row, and nothing anywhere said so.
  try { window.HAWKEYE && window.HAWKEYE.initPush && window.HAWKEYE.initPush().catch(() => {}); } catch {}
  stopResendCooldown();
  clearPendingCode();
  callStop(false);
  proof = { token: body.token, isNew: body.isNew === true, needsUnit: body.needsUnit === true, hasPassword: body.hasPassword, org };
  clearAuthErr();
  $('otp-hint').textContent = '';
  $('auth-input').value = '';
  // A SIGN-UP ON A NUMBER THAT ALREADY HAS A PASSWORD was not a sign-up
  // (ONB-04). A phone number IS the identity, so /verify handed back the same
  // observer with all its history — saying so is the honest outcome, and its
  // password is left alone. Reached only past the pre-send refusal: the free
  // WhatsApp route answers every number alike, by design.
  if (authPurpose === 'signup' && body.isNew === false && body.hasPassword === true) {
    authMode = 'exists';
    paintAuthStep();
    return;
  }
  showSetPassword();
}
function showSetPassword() {
  authMode = 'setpw';
  $('pw-set-input').value = '';
  $('pw-set-input2').value = '';
  clearAuthErr();
  keepPendingPassword();
  paintAuthStep();
  try { $('pw-set-input').focus(); } catch { /* not focusable */ }
}
/* Typed twice: a typo in a blind field would lock the account out of its own
   password until another code. Fresh phone proof, so no current password. */
async function savePassword() {
  const pw = $('pw-set-input').value;
  if (pw.length < 8) return void authErr(T('auth.password-too-short', 'Your password must be at least 8 characters.'), $('pw-set-input'));
  if (pw !== $('pw-set-input2').value) return void authErr(T('profile.passwords-do-not-match', 'Passwords do not match.'), $('pw-set-input2'));
  if (!proof) return void resetAuthPane();
  const r = await api('/api/observers/set-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${proof.token}` },
    body: JSON.stringify({ password: pw }),
  });
  if (r.status !== 200) {
    // Past the proof's 15 minutes the server wants the OLD password — exactly
    // what a reset does not have.
    return void authErr(r.body && r.body.error === 'current_password_wrong'
      ? T('auth.err.code-window-passed', 'That took too long — request a new code and try again.')
      : explain(r.body), $('pw-set-input'));
  }
  await finishProof();
}
/* Out of the pane, for the purpose they came in with. */
async function finishProof() {
  const p = proof;
  if (!p) return;
  clearPendingPassword();
  // AN ORGANISATION-CODE AGENT LANDS IN THE ROOM THE CODE JOINED (ONB-11). The
  // server puts them in their issuer's room at sign-up when it has one
  // (backend routes/groups.js autoJoinOrgRoom), so My Groups — the room, named
  // — instead of the chooser and then a Home that never mentions it. A room
  // per area waits for the unit, so the chooser stays for that.
  if (p.org && !NEXT_DEST && await orgRoomJoined(p.token)) { location.replace('my-groups.html'); return; }
  resetAuthPane();
  // A returning sign-in may first be offered a passkey (inline, skippable).
  offerPasskeyThen(p.isNew === true, () => afterVerified(p.isNew === true || p.needsUnit === true));
}
/* Any doubt (offline, an error) says no: the chooser, as before. */
async function orgRoomJoined(token) {
  const r = await apiTry('/api/groups', { tries: 1, timeoutMs: 8000, headers: { authorization: `Bearer ${token}` } });
  return r.status === 200 && !!r.body && Array.isArray(r.body.member) && r.body.member.length > 0;
}
/* "Not now — sign out" / "Not your number?": this proof's session ends, on the
   server too (best effort, as Profile's sign-out). */
function dropProof() {
  const tk = proof && proof.token;
  if (tk) api('/api/observers/sign-out', { method: 'POST', headers: { authorization: `Bearer ${tk}` } }).catch(() => {});
  try { localStorage.removeItem('hawkeye_token'); } catch { /* storage blocked */ }
  clearPendingPassword();
  proof = null;
}
if ($('pw-set-alt')) $('pw-set-alt').onclick = (e) => {
  e.preventDefault();
  if (!mustSetPw()) return void finishProof();   // "Keep my current password"
  dropProof();                                   // "Not now — sign out"
  resetAuthPane();
};
/* "Sign in instead" / "Reset it" from sign-up's "already exists" step: over to
   the sign-in page, the number carried in THIS TAB (never in the address), and
   the destination with it. */
const K_CARRY = 'hawkeye_auth_number';
function goSignIn(reset) {
  try { sessionStorage.setItem(K_CARRY, pendingPhone); } catch { /* typed again */ }
  const q = new URLSearchParams({ intent: 'signin' });
  if (reset) q.set('reset', '1');
  if (NEXT_DEST) q.set('next', NEXT_DEST);
  location.assign('observe.html?' + q.toString());
}
function takeCarriedNumber() {
  let n = '';
  try { n = sessionStorage.getItem(K_CARRY) || ''; sessionStorage.removeItem(K_CARRY); } catch { n = ''; }
  if (n && $('auth-input') && !$('auth-input').value) $('auth-input').value = n;
}
if ($('exists-go')) $('exists-go').onclick = () => {
  if (proof) return void finishProof();          // after a proof: they are signed in
  goSignIn(false);
};
if ($('exists-reset')) $('exists-reset').onclick = (e) => {
  e.preventDefault();
  if (proof) { authPurpose = 'reset'; return void showSetPassword(); }
  goSignIn(true);
};
if ($('exists-back')) $('exists-back').onclick = (e) => {
  e.preventDefault();
  // Someone else's number typed by mistake: do not leave that session here.
  if (proof) dropProof();
  pendingPhone = '';
  resetAuthPane({ keepNumber: false });
  try { $('auth-input').focus(); } catch { /* not focusable */ }
};

/* ---------- A code in flight survives a reload or a trip away (ONB-15) ----------
 * Back from Telegram or SMS — or Back and forward again, or a reload — lands
 * on the code step with the number, not an empty form that would need a second
 * code. This tab only (sessionStorage), ten minutes, and only on the page it
 * was sent from (sign-up or sign-in). */
const K_PENDING = 'hawkeye_auth_code';
function keepPendingCode(at = Date.now()) {
  try {
    sessionStorage.setItem(K_PENDING, JSON.stringify({
      phone: pendingPhone, channel: pendingChannel, purpose: authPurpose, signin: IS_SIGNIN, at,
      ref: $('ref-input') ? $('ref-input').value : '',
    }));
  } catch { /* a courtesy */ }
}
function clearPendingCode() { try { sessionStorage.removeItem(K_PENDING); } catch { /* nothing kept */ } }
function resumePendingCode() {
  let v = null;
  try { v = JSON.parse(sessionStorage.getItem(K_PENDING) || 'null'); } catch { v = null; }
  if (!v || v.signin !== IS_SIGNIN || !v.phone || !(Date.now() - Number(v.at || 0) < 10 * 60_000)) {
    clearPendingCode();
    return false;
  }
  authPurpose = v.purpose || authPurpose;
  if (v.ref && $('ref-input') && !$('ref-input').value) { $('ref-input').value = v.ref; paintCodeKind(); }
  enterOtpMode(v.phone, v.channel || '', {}, { at: Number(v.at) });
  return true;
}
/* The same for the PASSWORD step: the session is already stored when it shows,
   so a reload there used to walk straight past it into the app — a new account
   with no password, whose only way back in is another code. Kept for the
   server's 15-minute window; the token itself stays where it always is. */
const K_SETPW = 'hawkeye_auth_setpw';
function keepPendingPassword() {
  if (!proof) return;
  try {
    sessionStorage.setItem(K_SETPW, JSON.stringify({
      purpose: authPurpose, signin: IS_SIGNIN, phone: pendingPhone, at: Date.now(),
      isNew: proof.isNew, needsUnit: proof.needsUnit, hasPassword: proof.hasPassword, org: proof.org,
    }));
  } catch { /* a courtesy */ }
}
function clearPendingPassword() { try { sessionStorage.removeItem(K_SETPW); } catch { /* nothing kept */ } }
function resumePasswordStep() {
  let v = null;
  try { v = JSON.parse(sessionStorage.getItem(K_SETPW) || 'null'); } catch { v = null; }
  const token = localStorage.getItem('hawkeye_token');
  if (!v || !token || v.signin !== IS_SIGNIN || !(Date.now() - Number(v.at || 0) < 15 * 60_000)) {
    clearPendingPassword();
    return false;
  }
  authPurpose = v.purpose || 'signup';
  pendingPhone = v.phone || '';
  proof = { token, isNew: v.isNew === true, needsUnit: v.needsUnit === true, hasPassword: v.hasPassword, org: v.org === true };
  showSetPassword();
  show('screen-register');
  return true;
}

/* ---------- "Resend code" waits 30 s (ONB-13) ----------
 * Two quick taps sent two codes — the second invalidating the first, and on
 * SMS each one paid. Native's cooldown, with its countdown on the link. */
let resendAt = 0;
let resendTimer = 0;
function paintResend() {
  const a = $('otp-resend');
  if (!a) return;
  const left = Math.ceil((resendAt - Date.now()) / 1000);
  const wait = left > 0;
  a.textContent = wait ? T('auth.resend-in', 'Resend in {n}s', { n: left }) : T('observe.resend-code', 'Resend Code');
  a.setAttribute('aria-disabled', String(wait));
  a.style.opacity = wait ? '.55' : '';
  a.style.pointerEvents = wait ? 'none' : '';
  if (!wait && resendTimer) { clearInterval(resendTimer); resendTimer = 0; }
}
function startResendCooldown(from = Date.now()) {
  resendAt = from + 30_000;
  clearInterval(resendTimer);
  resendTimer = setInterval(paintResend, 1000);
  paintResend();
}
function stopResendCooldown() {
  clearInterval(resendTimer);
  resendTimer = 0;
  resendAt = 0;
}

// The delivery channel picked on the form ('telegram' | 'whatsapp'; 'sms' is
// retired until a sender ID is approved); remembered for "Resend code". Radios
// are required — no silent default.
// Request OTP stays disabled (and greyed) until a delivery channel is chosen.
/**
 * Offer SMS only when the server can actually send it.
 *
 * Nigerian carriers drop SMS from unapproved sender IDs, so the option was
 * hard-removed from the page while approval was pending — which meant the
 * website, the APK and every cached copy each carried their own answer, and
 * turning SMS on later needed a redeploy AND an APK rebuild. /api/health
 * publishes the switch instead, so the server decides once for all of them.
 *
 * Fails closed: no answer, no SMS option. Never awaited by anything on the
 * critical path — the radio simply appears a moment later if it applies.
 */
function revealSmsOptionIfEnabled(tries = 2) {
  const opt = document.getElementById('otp-sms-opt');
  if (!opt) return;
  // ADDRESS THE API HOST EXPLICITLY. In the Capacitor shell the page origin is
  // localhost, so a leading-slash URL only reaches the server because native.js
  // rewrites window.fetch — which makes this option depend on script order
  // between two files that have no other reason to care about each other. The
  // shell already publishes the host it uses; read it.
  const base = (window.HAWKEYE && window.HAWKEYE.apiBase) || API || '';
  const p = fetch(base + '/api/health').then((r) => (r.ok ? r.json() : null));
  // passkey.js reads the same answer rather than asking the server twice.
  window.__hkHealthP = p.catch(() => null);
  p
    .then((h) => {
      // WhatsApp runs in reverse (the observer sends US the code, free) only
      // when the server says so; otherwise the WhatsApp choice sends a paid
      // code exactly as before. Same fail-closed contract as SMS below.
      if (h && h.waInbound === true) WA_INBOUND = true;
      if (h && h.waPaidOtp === true) WA_PAID = true;
      if (h) WA_HEALTH = true;
      // The free missed-call route (sign-up only): same fail-closed contract.
      if (h && h.callVerify === true) CALL_VERIFY = true;
      paintWaRoutes();
      paintCallRoute();
      paintPasskeySignIn();
      if (h && h.smsOtp === true) {
        opt.hidden = false;
        if ($('wa-sms-line')) $('wa-sms-line').hidden = false;
        fitRoutes();   // a fourth chip: does "(paid)" still fit the line?
        return;
      }
      // A null body means the request completed but said nothing useful; only a
      // THROWN failure is worth a second attempt.
    })
    .catch(() => {
      // One retry. This is the first request the app makes on a cold start, so
      // it is the one most likely to land while the radio is still warming up —
      // and the cost of losing it is an option that silently never appears.
      if (tries > 1) setTimeout(() => revealSmsOptionIfEnabled(tries - 1), 2500);
    });
}

/**
 * WHATSAPP OFFERS ONLY WHAT THE SERVER RUNS (owner, 2026-10-02: free route only).
 *  - "Can't send it? Get a code on WhatsApp instead" (a PAID code) shows only
 *    while /api/health says waPaidOtp — hidden in the markup until then.
 *  - The WhatsApp choice itself goes away only when the server has ANSWERED
 *    and runs neither route; with no answer it stays, and the server decides
 *    when it is chosen (/wa-start answers 503 if it cannot receive).
 */
function paintWaRoutes() {
  if ($('wa-paid-line')) $('wa-paid-line').hidden = !WA_PAID;
  const opt = $('otp-wa-opt');
  if (!opt) return;
  const none = WA_HEALTH && !WA_INBOUND && !WA_PAID;
  opt.hidden = none;
  // The label's inline display:flex outranks the UA's [hidden] rule.
  opt.style.display = none ? 'none' : 'flex';
  const radio = opt.querySelector('input');
  if (none && radio && radio.checked) { radio.checked = false; syncChannelGate(); }
}

let smsProbed = false;
function probeSmsOnce() {
  if (smsProbed) return;
  smsProbed = true;
  revealSmsOptionIfEnabled();
}
/**
 * Probe at LOAD, not only from syncChannelGate().
 *
 * syncChannelGate() runs on the returning-user branch and on auth-mode toggles,
 * but NOT on first paint for a signed-out visitor — who is exactly the person
 * being offered a delivery channel. Hanging the probe off it looked right and
 * fired zero times: the option stayed hidden with the server answering
 * smsOtp:true. revealSmsOptionIfEnabled() no-ops when the radio is absent, so
 * this is safe on every page that loads app.js.
 */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', probeSmsOnce, { once: true });
} else {
  probeSmsOnce();
}

function syncChannelGate() {
  probeSmsOnce();
  const btn = document.getElementById('btn-auth');
  const pick = document.getElementById('channel-pick');
  const need = document.getElementById('channel-need');
  paintResetNudge();
  // The sign-up chips draw the picked route (observe.html .on): no :has() in
  // older Lite WebViews, so the class is set here, on every change.
  if (pick) for (const r of pick.querySelectorAll('input[name="otp-channel"]')) if (r.parentElement) r.parentElement.classList.toggle('on', r.checked);
  fitRoutes();
  if (!btn) return;
  // No picker on screen (password sign-in sends no code, or an organisation
  // code replaces it) => nothing to gate.
  if (!pick || pick.hidden) { btn.disabled = false; btn.removeAttribute('aria-disabled'); if (need) need.hidden = true; return; }
  // NO DEFAULT ROUTE: Request OTP looks off until one is picked. It still takes
  // a tap, which sends nothing and shows the one-line prompt (btn-auth below) —
  // the prompt only when it is needed, so the form fits with the keyboard up.
  const none = !document.querySelector('input[name="otp-channel"]:checked');
  btn.disabled = false;
  btn.setAttribute('aria-disabled', String(none));
  if (need && !none) need.hidden = true;
}
/**
 * SIGN-UP'S ROUTES ON ONE LINE (owner, 2026-10-04): WhatsApp, Telegram, Call,
 * SMS. "SMS (paid)" only while all of them still fit one line in this language
 * at this width; otherwise plain "SMS". Measured, not guessed per language: put
 * the long label in, and if the visible chips no longer share a top, the short
 * one. Run with every paint, on resize, and after the language changes.
 * Sign-in's reset list keeps "SMS (paid)".
 */
function fitRoutes() {
  const pick = $('channel-pick');
  const sms = document.querySelector('#otp-sms-opt span');
  if (IS_SIGNIN || !pick || !sms || pick.hidden) return;
  const tops = () => [...pick.querySelectorAll(':scope > label')]
    .filter((l) => !l.hidden && l.getBoundingClientRect().width > 0)
    .map((l) => Math.round(l.getBoundingClientRect().top));
  const oneLine = () => { const t = tops(); return t.length < 2 || Math.max(...t) - Math.min(...t) <= 4; };
  if (sms.getAttribute('data-i18n') !== 'auth.sms-paid') keyedText(sms, 'auth.sms-paid', 'SMS (paid)');
  if ($('otp-sms-opt').hidden || oneLine()) return;
  keyedText(sms, 'observe.sms', 'SMS');
}
window.addEventListener('resize', () => fitRoutes());
/* A focus ring on a chip only for the KEYBOARD — a tap focuses the radio too,
   and a ring after every tap reads as a stuck state. */
document.addEventListener('focusin', (e) => {
  const r = e.target;
  if (!r || r.name !== 'otp-channel' || !r.parentElement) return;
  let kbd = false;
  try { kbd = r.matches(':focus-visible'); } catch { kbd = false; }
  r.parentElement.classList.toggle('kbd', kbd);
});
document.addEventListener('focusout', (e) => {
  if (e.target && e.target.name === 'otp-channel' && e.target.parentElement) e.target.parentElement.classList.remove('kbd');
});
/* KEYBOARD UP ON A SMALL PHONE (owner, 2026-10-03): when the on-screen keyboard
   shrinks the visible area while a field of the sign-in form has focus, scroll
   just enough that Request OTP sits above the keyboard — never so far that the
   focused field leaves the top. 320x568 and 375x667. */
function keepAuthInView() {
  const vv = window.visualViewport;
  const btn = document.getElementById('btn-auth');
  const card = document.getElementById('auth-card');
  const field = document.activeElement;
  if (!vv || !btn || !card) return;
  // Room to scroll INTO: with the keypad up the page needs as much space below
  // the form as the keypad covers, or the end of the page stops the scroll.
  const keypad = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
  card.style.marginBottom = keypad > 80 && field && card.contains(field) ? `${keypad}px` : '';
  if (!field || !card.contains(field) || btn.hidden) return;
  const visibleBottom = vv.offsetTop + vv.height;
  const over = btn.getBoundingClientRect().bottom + 12 - visibleBottom;
  if (over <= 0) return;
  const room = field.getBoundingClientRect().top - vv.offsetTop - 12;
  const by = Math.min(over, Math.max(0, room));
  if (by <= 0) return;
  const scroller = document.getElementById('page-scroll');
  if (scroller && scroller.scrollHeight > scroller.clientHeight) scroller.scrollBy(0, by);
  else window.scrollBy(0, by);
}
if (window.visualViewport) window.visualViewport.addEventListener('resize', () => setTimeout(keepAuthInView, 50));
document.addEventListener('focusin', (e) => { if (e.target && e.target.closest && e.target.closest('#auth-card')) setTimeout(keepAuthInView, 350); });
// Leaving the form gives the room back.
document.addEventListener('focusout', () => setTimeout(() => {
  const card = document.getElementById('auth-card');
  if (card && !card.contains(document.activeElement)) card.style.marginBottom = '';
}, 300));
// First paint too: the prompt belongs on the form before anything is touched.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => syncChannelGate(), { once: true });
else syncChannelGate();
document.addEventListener('change', (e) => {
  if (e.target && e.target.name === 'otp-channel') syncChannelGate();
  // Picking Call is when Hawkeye Lite (Android) asks for CALL_PHONE: Android's
  // own prompt, while the reason is on screen (callPhonePlugin, below).
  if (e.target && e.target.name === 'otp-channel' && e.target.value === 'call') askCallPermission();
});

/* THE MISSED-CALL SIGN-UP PLACES ITS OWN CALL in Hawkeye Lite on Android, via
   HawkeyeDevicePlugin (callPermission / placeCall) — store builds from
   2026-10-06 on. Everywhere else, and on any refusal or older build (the method
   is UNIMPLEMENTED there and rejects), "Call now" stays the tel: link: the
   dialler with our number typed in. Native's twin: native/src/lib/call-phone.ts. */
const callPhonePlugin = () => (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.HawkeyeDevice) || null;
let callAsked = false;
function askCallPermission() {
  const p = callPhonePlugin();
  if (!p || callAsked) return;
  callAsked = true;
  try { Promise.resolve(p.callPermission()).catch(() => {}); } catch { /* no such method: older build */ }
}
async function placeCall(tel) {
  const p = callPhonePlugin();
  if (p) {
    try { await p.placeCall({ tel }); return; } catch { /* not granted, older build, or failed: the dialler */ }
  }
  location.href = tel;
}

const pickedChannel = () => document.querySelector('input[name="otp-channel"]:checked')?.value || '';
let pendingChannel = '';

// Keep the entered number visible while the pane is in OTP mode — a typo should
// be obvious the whole time they wait, not only in the flipped input.
// The number used to be echoed in a SECOND line that also told people to tap
// "← Use a different number" — a link already sitting right below it. Three
// stacked sentences for one fact. The number now appears once, in the sent
// confirmation, and the existing link is the escape hatch.
function showOtpPhone() {
  const el = $('otp-phone');
  if (el) el.hidden = true;
}

// Re-issue the code on a chosen channel — powers both "Resend code" and the
// "get it on WhatsApp instead" switch shown under a Telegram send.
async function resendVia(channel) {
  // Another ROUTE is not a resend: no wait in front of it (native's paidCode),
  // but the 30 s starts again for "Resend code" (ONB-13).
  pendingChannel = channel;
  $('otp-hint').textContent = T('observe.sending-a-fresh-code', 'Sending a fresh code…');
  startResendCooldown();
  try {
    const { status, body } = await api('/api/observers/register', registerReq(pendingPhone, channel));
    if (status !== 200) {
      if (body && body.error === 'account_exists') return void codeRefused(pendingPhone, body);
      $('otp-hint').textContent = explain(body);
      return;
    }
    renderOtpSent(body);
    keepPendingCode();
  } catch { $('otp-hint').textContent = T('observe.network-problem-check-your-connection-and-try', 'Network problem — check your connection and try again.'); }
}
/* /register's request. `intent: 'signup'` lets the server refuse a number that
   already has a password BEFORE a code goes out (ONB-04, as native's
   requestOtp): a code costs money, and that sign-up has one possible outcome.
   A reset and the no-password rescue leave it off — they need a code on a
   registered number. */
function registerReq(phone, channel) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, channel, lang: chosenLang(), intent: authPurpose === 'signup' ? 'signup' : undefined }),
  };
}
/* A refused send. "Already registered" is a step of its own (native's
   'exists'), not a line under the field: it offers the two ways in. */
function codeRefused(phone, body) {
  const callRefused = body && body.error === 'call_signup_only';
  if (body && (body.error === 'account_exists' || callRefused) && authPurpose === 'signup') {
    waStop(true);
    callStop(false);   // already spent on the server
    stopResendCooldown();
    clearPendingCode();
    pendingPhone = phone;
    proof = null;
    existsVia = callRefused ? 'call' : '';
    clearAuthErr();
    authMode = 'exists';
    paintAuthStep();
    return;
  }
  authErr(explain(body));
}

// How the code was delivered — shared by the first send and "Resend code".
// The user needs a single fact — where the code went — and the number so they can
// spot a typo. Telegram is the default, so a Telegram send also offers WhatsApp.
function renderOtpSent(body) {
  /* WHOLE SENTENCES, markup inside the value. The number is escaped before it
     goes in; the Telegram link is the server's, as it always was. A link that
     is a sentence of its own ("Use Telegram instead", "Prefer WhatsApp? …")
     is its own key — two sentences side by side, not one glued together. */
  const to = pendingPhone.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const hint = $('otp-hint');
  // The WhatsApp switch under a Telegram send: a PAID code only while the
  // server sends them (WA_PAID); otherwise the free route — the observer sends
  // US a code — when the server runs it; otherwise no switch at all.
  const waSwitch = WA_PAID
    ? ` <a class="btn-link" id="switch-wa" href="#">${T('observe.prefer-whatsapp-instead', 'Prefer WhatsApp? Get the code there instead.')}</a>`
    : WA_INBOUND
      ? ` <a class="btn-link" id="switch-wa-free" href="#">${T('observe.prefer-whatsapp-free', 'Prefer WhatsApp? Verify there instead.')}</a>`
      : '';
  if (body.devOtp) {
    hint.textContent = T('observe.dev-mode-your-code-is', 'DEV MODE — your code is {code}').replace('{code}', body.devOtp);
  } else if (body.viaWhatsapp) {
    hint.innerHTML = T('observe.code-sent-whatsapp', 'Code sent on WhatsApp to <strong>{phone}</strong>.', { phone: to });
  } else if (body.viaSms) {
    // Telegram stays a quiet alternative on its own line, never auto-launched.
    hint.innerHTML = T('observe.code-sent-sms', 'Code sent by SMS to <strong>{phone}</strong>.', { phone: to }) + (body.telegramLink
      ? ` <a class="btn-link" href="${body.telegramLink}" target="_blank" rel="noopener">${T('observe.use-telegram-instead', 'Use Telegram instead')}</a>` : '');
  } else if (body.telegramLink) {
    // The bot can only message someone who has opened it, so we send them
    // straight there; the two taps inside the bot are the whole instruction.
    // "Start" and "Share my phone number" stay as Telegram shows them.
    hint.innerHTML = T('observe.open-telegram-start-share',
      '<a class="btn-link" id="tg-open" href="{link}" target="_blank" rel="noopener">Open Telegram</a> — tap <strong>Start</strong>, then <strong>Share my phone number</strong>.',
      { link: body.telegramLink }) + waSwitch;
    if ($('tg-open')) $('tg-open').click(); // fresh gesture-linked click dodges popup blockers
  } else if (body.viaTelegram) {
    // Telegram is the default — say so plainly, and offer WhatsApp as the switch.
    hint.innerHTML = T('observe.code-sent-telegram', 'Code sent on Telegram to <strong>{phone}</strong>.', { phone: to }) + waSwitch;
  } else {
    hint.innerHTML = T('observe.code-sent-to', 'Code sent to <strong>{phone}</strong>.', { phone: to });
  }
  const sw = $('switch-wa');
  if (sw) sw.onclick = (e) => { e.preventDefault(); if (WA_PAID) resendVia('whatsapp'); };
  const swf = $('switch-wa-free');
  if (swf) swf.onclick = (e) => { e.preventDefault(); switchToFreeWa(); };
  showOtpPhone();
}

/* From a Telegram send to the free WhatsApp route, keeping the number. The
   sign-in completes by itself when the message lands, and the password step
   follows it (adoptProof) — nothing to choose first any more. */
async function switchToFreeWa() {
  try {
    if (!(await startWaSend(pendingPhone))) authErr(T('auth.wa-unavailable', 'WhatsApp sign-in is not available right now. Use Telegram instead.'));
  } catch {
    authErr(T('observe.network-problem-check-your-connection-and-try', 'Network problem — check your connection and try again.'));
  }
}

// A code that never arrived or expired is recoverable in place — the server
// happily re-issues on a fresh /register call for the same number. DELEGATED,
// as is "← Use a different number": a handler on the element itself was lost
// whenever the link was rebuilt.
document.addEventListener('click', async (e) => {
  const a = e.target && e.target.closest && e.target.closest('#otp-resend, #auth-reset');
  if (!a) return;
  e.preventDefault();
  if (a.id === 'auth-reset') return void backToNumber();
  if (Date.now() < resendAt) return;   // the 30 s wait (ONB-13)
  $('otp-hint').textContent = T('observe.sending-a-fresh-code', 'Sending a fresh code…');
  startResendCooldown();
  try {
    const { status, body } = await api('/api/observers/register', registerReq(pendingPhone, pendingChannel));
    if (status !== 200) {
      if (body && body.error === 'account_exists') return void codeRefused(pendingPhone, body);
      $('otp-hint').textContent = explain(body);
      return;
    }
    renderOtpSent(body);
    keepPendingCode();
  } catch {
    $('otp-hint').textContent = T('observe.network-problem-check-your-connection-and-tap', 'Network problem — check your connection and tap Resend code again.');
  }
});

/* The one button does the step on screen. Busy across the round trip: no
   double-sends that self-invalidate codes (a flag, not `disabled`, which the
   route gate re-enables whenever the pane is painted). */
let authBusy = false;
$('btn-auth').onclick = async () => {
  if (authBusy) return;
  authBusy = true;
  $('btn-auth').disabled = true;
  try {
    if (authMode === 'phone') await sendCode();
    else if (authMode === 'otp') await verifyCode();
    else if (authMode === 'password') await passwordSignIn();
    else if (authMode === 'setpw') await savePassword();
  } catch {
    authErr(T('observe.network-problem-check-your-connection-and-try', 'Network problem — check your connection and try again.'));
  } finally {
    authBusy = false;
    $('btn-auth').disabled = false;
  }
};

/* Step 1 — the number and the route, or an organisation code that replaces the
   code. No password here any more (ONB-03): it comes after the proof. */
async function sendCode() {
  const phone = $('auth-input').value.trim();
  if (orgCodeTyped()) { await orgSignUp(phone); return; }
  const channel = pickedChannel();
  if (!channel) {
    // Nothing is sent: the prompt shows under the routes.
    if ($('channel-need')) $('channel-need').hidden = false;
    return;
  }
  if (!inviteFieldOk()) return;
  // MISSED CALL, FREE (sign-up only): nothing is sent, and nothing falls back
  // to a paid route — a server that cannot take calls says so (startCallSend).
  if (channel === 'call') {
    if (!callRouteOn()) return void authErr(T('auth.call-unavailable', 'Missed-call sign-up is not available right now. Choose Telegram or WhatsApp instead.'));
    return void await startCallSend(phone);
  }
  // WHATSAPP, FREE: when the server runs it in reverse, the observer sends US
  // the code. Tried whenever paid codes are off too (the server decides: 503
  // if it cannot receive) — a server that sends paid codes and cannot
  // receive drops through to the paid code below, as before; one that sends
  // neither says so, and nothing is sent. THE PROOF FIRST, THEN THE PASSWORD,
  // as on every route: the sign-in completes when the message lands and the
  // password step follows it (waFinish -> adoptProof), as native's does.
  if (channel === 'whatsapp' && (WA_INBOUND || !WA_PAID)) {
    if (await startWaSend(phone)) return;
    if (!WA_PAID) return void authErr(T('auth.wa-unavailable', 'WhatsApp sign-in is not available right now. Use Telegram instead.'));
  }
  const { status, body } = await api('/api/observers/register', registerReq(phone, channel));
  if (status !== 200) return void codeRefused(phone, body);
  enterOtpMode(phone, channel, body);
}

/* Step 2 — the code. The invite field was checked before the code went out
   (and is off screen now); it rides along as the referral. */
async function verifyCode() {
  const pair = await ensureKeys();
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  /* WHO BROUGHT THEM. Sent on every sign-in attempt and used by the server only
     when the account is genuinely NEW — attribution on a returning sign-in would
     let anyone claim an existing observer by routing them through a link. Absent
     is fine and never blocks the request. On sign-up it is the invite field. */
  const { status, body } = await api('/api/observers/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: pendingPhone, otp: $('auth-input').value.trim(), publicKeyJwk, referralCode: referralForVerify() }),
  });
  if (status !== 200) return void authErr(explain(body));
  adoptProof(body);
}

/* Sign-in with the password the account already has. */
async function passwordSignIn() {
  const input = $('auth-input');
  if (!input.value.trim()) return void authErr(T('auth.enter-your-phone-number', 'Enter your phone number.'));
  if (!$('pw-signin-input').value) return void authErr(T('auth.enter-your-password', 'Enter your password.'), $('pw-signin-input'));
  const pair = await ensureKeys();
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const { status, body } = await api('/api/observers/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: input.value.trim(), password: $('pw-signin-input').value, publicKeyJwk, referralCode: referralForVerify() }),
  });
  if (status !== 200) {
    // AN ACCOUNT FROM BEFORE PASSWORDS (ONB-12): straight into the code route
    // for it, the number kept — as native does — instead of a sentence telling
    // the reader to go and find that route.
    if (body && body.error === 'password_login_unavailable') return void startCodeRoute('no-password');
    return void authErr(explainLogin(body));
  }
  localStorage.setItem('hawkeye_token', body.token);
  clearSignedOutElsewhere();
  // Register for push NOW (see adoptProof).
  try { window.HAWKEYE && window.HAWKEYE.initPush && window.HAWKEYE.initPush().catch(() => {}); } catch {}
  resetAuthPane();
  // /login has no isNew, so a password sign-in can never be taken for a sign-up.
  // A returning sign-in may first be offered a passkey (inline, skippable).
  offerPasskeyThen(body.isNew === true, () => afterVerified(body.isNew === true || body.needsUnit === true));
}

/* The pane flips to code entry once a code has gone out: the same input now
   takes the code (paintAuthStep moves its label and the links). Shared by
   "Send Code", the WhatsApp-reverse fallbacks and a resumed code (`at` = when
   that code was sent). */
function enterOtpMode(phone, channel, body, { at } = {}) {
  const input = $('auth-input');
  pendingPhone = phone;
  pendingChannel = channel;
  authMode = 'otp';
  input.value = '';
  clearAuthErr();
  startResendCooldown(at || Date.now());
  keepPendingCode(at || Date.now());
  paintAuthStep();
  renderOtpSent(body);
  try { input.focus(); } catch { /* not focusable */ }
}

/* ---------- WhatsApp, free: "send us the code" ----------
 * The server shows a code (HK-XXXXXX); the observer sends it FROM the WhatsApp
 * on the number they typed TO our number (wa.me link, message prefilled);
 * Meta's webhook matches sender + code; this page collects the session with a
 * poll token only it holds. backend/src/services/waInbound.js has the rules.
 *
 * Polling is BOUNDED: first after the server's pollAfterMs, then x1.5 up to
 * 10 s, never past the code's expiry, and at once when the page comes back
 * into view (the observer returning from WhatsApp). One poll in flight at a
 * time. SMS (when the server sends it) stays one tap away, and a paid WhatsApp
 * code only while /api/health says waPaidOtp (paintWaRoutes). */
/** The live line under the button; `spin` shows the small spinner (waiting, verified). */
function waStatus(text, spin = false) {
  const line = $('wa-status-text') || $('wa-status');
  if (line) line.textContent = text;
  if ($('wa-spin')) $('wa-spin').hidden = !spin;
}
const WA_WAITING = () => T('auth.wa-waiting', 'Waiting for your message…');
const WA_BODY = () => T('auth.wa-body-3', 'Press Send in WhatsApp — this screen continues by itself.');
function waStop(cancelOnServer) {
  if (!wa) return;
  clearTimeout(wa.timer);
  if (cancelOnServer) {
    const pollToken = wa.pollToken;
    api('/api/observers/wa-cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pollToken }) }).catch(() => {});
  }
  wa = null;
}
/** Start (or restart) the free WhatsApp route. False = not available: send the paid code instead. */
async function startWaSend(phone) {
  waStop(true);
  $('otp-hint').textContent = T('auth.wa-starting', 'Getting your code…');
  const pair = await ensureKeys();
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const { status, body } = await api('/api/observers/wa-start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, publicKeyJwk, lang: chosenLang(), referralCode: referralForVerify() }),
  });
  $('otp-hint').textContent = '';
  if (status === 503) { WA_INBOUND = false; return false; }
  if (status === 429) {
    authErr(WA_PAID
      ? T('auth.wa-too-many', 'Too many tries for this number. Wait an hour, or get a code on WhatsApp instead.')
      : T('auth.wa-too-many-free', 'Too many tries for this number. Wait an hour, or use Telegram instead.'));
    return true;
  }
  if (status !== 200) { authErr(explain(body)); return true; }
  pendingPhone = phone;
  pendingChannel = 'whatsapp';
  authMode = 'wa';
  stopResendCooldown();
  clearPendingCode();   // a poll token cannot outlive this page; a reload starts again
  clearAuthErr();
  wa = {
    pollToken: body.pollToken, code: body.code, link: body.waLink, gen: ++waGen,
    deadline: Date.now() + (Number(body.expiresInS) || 600) * 1000,
    delay: Number(body.pollAfterMs) || 2000, timer: 0, busy: false, fails: 0,
  };
  // SENDING IS THE VERIFICATION. Nothing comes back to type, and this screen
  // moves on by itself — one short line says so (owner, 2026-09-30: the long
  // paragraph that used to explain it went unread).
  $('wa-body').textContent = WA_BODY();
  $('wa-code').textContent = body.code;
  wa.number = body.waNumber;
  $('wa-number').textContent = T('auth.wa-number', 'Or send the code yourself to {number}.', { number: body.waNumber });
  if ($('wa-again-line')) $('wa-again-line').hidden = true;
  if ($('wa-open')) $('wa-open').hidden = false;
  if ($('otp-hint')) $('otp-hint').textContent = '';
  waStatus(WA_WAITING(), true);
  paintAuthStep();
  waSchedule(wa.delay);
  return true;
}
function waSchedule(ms) {
  if (!wa) return;
  clearTimeout(wa.timer);
  const left = wa.deadline - Date.now();
  wa.timer = setTimeout(waPoll, Math.max(0, Math.min(ms, left + 250)));
}
async function waPoll() {
  if (!wa || wa.busy) return;
  const mine = wa;
  if (Date.now() > mine.deadline) return waExpired();
  mine.busy = true;
  let r = null;
  try {
    r = await api('/api/observers/wa-status', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pollToken: mine.pollToken }),
    });
  } catch { r = null; }
  mine.busy = false;
  if (wa !== mine) return;                       // cancelled or restarted meanwhile
  mine.delay = Math.min(10000, Math.round(mine.delay * 1.5));
  if (!r || r.status === 0 || r.status === 429 || r.status >= 500) {
    mine.fails += 1;
    if (mine.fails >= 2) waStatus(T('auth.wa-offline', "Can't reach Hawkeye — check your connection. We'll keep checking."));
    return waSchedule(mine.delay);
  }
  mine.fails = 0;
  if (r.status === 410) return waExpired();
  if (r.status === 200 && r.body.status === 'verified') return waFinish(r.body);
  if (r.status === 200 && r.body.mismatch) {
    waStatus(T('auth.wa-mismatch', 'We got the code from a different number. Send it from the WhatsApp on {phone}, or go back and enter the number your WhatsApp uses.', { phone: pendingPhone }));
  } else {
    waStatus(WA_WAITING(), true);
  }
  waSchedule(mine.delay);
}
function waExpired() {
  if (!wa) return;
  clearTimeout(wa.timer);
  wa.timer = 0;
  wa.deadline = 0;
  waStatus(T('auth.wa-expired', 'This code has expired. Start again for a new one.'));
  if ($('wa-open')) $('wa-open').hidden = true;
  if ($('wa-again-line')) $('wa-again-line').hidden = false;
}
async function waFinish(body) {
  waStop(false);
  waStatus(T('auth.wa-verified', 'Verified — signing you in…'), true);
  // The WhatsApp message is fresh phone proof: the same tail as a typed code —
  // the password step next (ONB-03), with no current password needed.
  adoptProof(body);
}
/* Leave the free route for a code sent TO the observer (paid). */
async function waFallback(channel) {
  const phone = pendingPhone;
  waStop(true);
  $('otp-hint').textContent = T('observe.sending-a-fresh-code', 'Sending a fresh code…');
  try {
    const { status, body } = await api('/api/observers/register', registerReq(phone, channel));
    if (status !== 200) {
      $('otp-hint').textContent = '';
      backToNumber();
      return void codeRefused(phone, body);
    }
    enterOtpMode(phone, channel, body);
  } catch {
    $('otp-hint').textContent = T('observe.network-problem-check-your-connection-and-try', 'Network problem — check your connection and try again.');
  }
}
/**
 * THE APP ITSELF, ON A PHONE.
 *
 * wa.me is a web page that then offers to open WhatsApp — on a phone that is a
 * browser screen and one more tap before the prefilled message is even in
 * view. whatsapp://send opens the app straight onto the chat. It is built from
 * the SERVER's wa.me link (its number and ?text), so there is still one source
 * for both and nothing here hardcodes our number.
 *
 * If the app does not open (not installed, or the scheme is refused) this page
 * is still in front a beat later, and the wa.me link takes over exactly as
 * before. A desktop keeps wa.me: that is how WhatsApp Web and Desktop take it.
 *
 * iOS GETS THE SCHEME TOO (owner, 2026-09-30). iOS asks "Open in WhatsApp?"
 * first, but wa.me there opened Safari's api.whatsapp.com page with its own
 * "Open this page in WhatsApp?" banner — a web page AND a prompt. The single
 * system prompt is the lesser step.
 */
function waAppLink(link) {
  try {
    const u = new URL(link);
    if (!/(^|\.)wa\.me$/i.test(u.hostname)) return null;
    const phone = u.pathname.replace(/\D/g, '');
    if (!phone) return null;
    const text = u.searchParams.get('text') || '';
    return `whatsapp://send?phone=${phone}${text ? `&text=${encodeURIComponent(text)}` : ''}`;
  } catch { return null; }
}
const waOnPhone = () => Boolean(window.Capacitor)
  || Boolean(navigator.userAgentData && navigator.userAgentData.mobile)
  || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
// A new tab (Lite: the system opens WhatsApp) so this page keeps waiting. A
// blocked popup (it can be, a second after the tap) navigates instead.
const waOpenWeb = (link) => { if (!window.open(link, '_blank', 'noopener') && waOnPhone()) location.href = link; };
if ($('wa-open')) $('wa-open').onclick = () => {
  if (!wa || !wa.link) return;
  const link = wa.link;
  const app = waOnPhone() ? waAppLink(link) : null;
  if (!app) { window.open(link, '_blank', 'noopener'); return; }
  // Did WhatsApp take over? Any of these means the page went behind it.
  let left = false;
  const gone = () => { left = true; };
  const hid = () => { if (document.hidden) left = true; };
  window.addEventListener('pagehide', gone);
  window.addEventListener('blur', gone);
  document.addEventListener('visibilitychange', hid);
  location.href = app;
  setTimeout(() => {
    window.removeEventListener('pagehide', gone);
    window.removeEventListener('blur', gone);
    document.removeEventListener('visibilitychange', hid);
    if (!left && document.visibilityState === 'visible') waOpenWeb(link);
  }, 1200);
};
if ($('wa-copy')) $('wa-copy').onclick = async (e) => {
  e.preventDefault();
  const code = $('wa-code') ? $('wa-code').textContent : '';
  try {
    await navigator.clipboard.writeText(code);
    e.target.textContent = T('auth.wa-copied', 'Copied');
    setTimeout(() => { e.target.textContent = T('auth.wa-copy', 'Copy code'); }, 2000);
  } catch { /* the code is selectable on screen */ }
};
if ($('wa-again')) $('wa-again').onclick = () => {
  startWaSend(pendingPhone).then((started) => {
    if (started) return;
    if (WA_PAID) waFallback('whatsapp');
    else waStatus(T('auth.wa-unavailable', 'WhatsApp sign-in is not available right now. Use Telegram instead.'));
  });
};
// A PAID code: only while the server sends them (the line is hidden otherwise).
if ($('wa-paid')) $('wa-paid').onclick = (e) => { e.preventDefault(); if (WA_PAID) waFallback('whatsapp'); };
if ($('wa-sms')) $('wa-sms').onclick = (e) => { e.preventDefault(); waFallback('sms'); };
// Back from WhatsApp: check straight away instead of waiting out the backoff.
function waWake() {
  if (!wa || document.hidden || !wa.deadline) return;
  clearTimeout(wa.timer);
  waPoll();
}
document.addEventListener('visibilitychange', waWake);
window.addEventListener('focus', waWake);
window.addEventListener('pageshow', waWake);

/* ---------- Missed call, free: "give us a missed call" (SIGN-UP ONLY) ----------
 * The server shows our number; the observer rings it FROM the phone being
 * verified; our gateway phone rejects the call (free to the caller) and the
 * server marks that number proved; this page collects the session with a poll
 * token only it holds. backend services/callVerify.js has the rules.
 *
 * SIGN-UP ONLY, because caller ID can be forged: a call never enters an
 * existing account. /call-start answers every number alike (the enumeration
 * rule); /call-status says 409 call_signup_only for a number that has an
 * account, only AFTER a call from it — and issues nothing. The session a call
 * makes is phone proof for this new account's FIRST password alone, so the
 * password step follows exactly as on the other routes (adoptProof).
 *
 * Offered only while /api/health says callVerify, only on the sign-up page's
 * number step, and never beside an ORG code (paintCallRoute). Polling as the
 * WhatsApp route: after pollAfterMs, then at the server's retryAfterMs, never
 * past the expiry, at once when the page comes back into view (back from the
 * dialler), and stopped — with /call-cancel — by every way off the step.
 * Twin of native sign-in.tsx step 'call-send'. */
// Declarations, not consts: the pane painter can run before this line has.
function callRouteOn() { return CALL_VERIFY && !IS_SIGNIN && authPurpose === 'signup' && !orgCodeTyped(); }
function paintCallRoute() {
  const opt = $('otp-call-opt');
  if (!opt) return;
  const on = callRouteOn();
  opt.hidden = !on;
  // The label's inline display outranks the UA's [hidden] (as #otp-wa-opt).
  opt.style.display = on ? 'flex' : 'none';
  const radio = opt.querySelector('input');
  if (!on && radio && radio.checked) radio.checked = false;
}
/* A phone dials from here (tel:); a computer is told to dial from the phone. */
function callDialHere() { return waOnPhone(); }
function callStop(cancelOnServer) {
  if (!call) return;
  clearTimeout(call.timer);
  clearInterval(call.tick);
  if (cancelOnServer && call.state !== 'verified') {
    const pollToken = call.pollToken;
    api('/api/observers/call-cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pollToken }) }).catch(() => {});
  }
  call = null;
}
async function startCallSend(phone) {
  callStop(true);
  waStop(true);
  $('otp-hint').textContent = T('auth.call-starting', 'Getting our number…');
  const pair = await ensureKeys();
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const { status, body } = await api('/api/observers/call-start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, publicKeyJwk, intent: 'signup', lang: chosenLang(), referralCode: referralForVerify() }),
  });
  $('otp-hint').textContent = '';
  const usable = status === 200 && body && body.pollToken && /^tel:\+?\d{6,15}$/.test(String(body.telLink || ''));
  if (status === 503 || (status === 200 && !usable)) {
    // The server cannot take calls right now: the choice goes, nothing is sent.
    CALL_VERIFY = false;
    paintAuthStep();
    return void authErr(T('auth.call-unavailable', 'Missed-call sign-up is not available right now. Choose Telegram or WhatsApp instead.'));
  }
  if (status === 429) return void authErr(T('auth.wa-too-many-free', 'Too many tries for this number. Wait an hour, or use Telegram instead.'));
  if (status !== 200) return void authErr(explain(body, 'call'));
  pendingPhone = phone;
  pendingChannel = 'call';
  authMode = 'call';
  stopResendCooldown();
  clearPendingCode();   // a poll token cannot outlive this page; a reload starts again
  clearAuthErr();
  const now = Date.now();
  call = {
    pollToken: body.pollToken, number: body.callNumber, display: body.callNumberDisplay || body.callNumber, tel: body.telLink,
    deadline: now + (Number(body.expiresInS) || 600) * 1000, timer: 0, tick: 0, busy: false, fails: 0, started: now, state: 'waiting',
  };
  call.tick = setInterval(paintCallLive, 1000);
  paintAuthStep();
  callSchedule(Number(body.pollAfterMs) || 2000);
}
/* The live part of the step: the status line, the countdown, the hint after a
   minute with nothing, Start again once it has expired. */
function paintCallLive() {
  if (!call || !$('call-send')) return;
  const left = Math.max(0, Math.ceil((call.deadline - Date.now()) / 1000));
  if (!left && (call.state === 'waiting' || call.state === 'offline')) { clearTimeout(call.timer); call.state = 'expired'; }
  const st = call.state;
  const live = st === 'waiting' || st === 'offline';
  $('call-status-text').textContent = st === 'verified' ? T('auth.call-verified', 'Number verified')
    : st === 'expired' ? T('auth.call-expired', 'Time is up. Start again to call once more.')
      : st === 'offline' ? T('auth.wa-offline', "Can't reach Hawkeye — check your connection. We'll keep checking.")
        : T('auth.call-waiting', 'Waiting for your call…');
  if ($('call-spin')) $('call-spin').hidden = st !== 'waiting';
  // A clear success: ✓ "Number verified", for a moment, before the password.
  if ($('call-tick')) $('call-tick').hidden = st !== 'verified';
  $('call-status').style.color = st === 'verified' ? 'var(--green)' : '';
  $('call-status').style.fontWeight = st === 'verified' ? '700' : '';
  $('call-ends').hidden = !live;
  $('call-sim').hidden = !live;
  // Nothing to leave for once the number is proved: the password is next.
  if ($('auth-reset')) $('auth-reset').hidden = st === 'verified';
  $('call-left').textContent = live
    ? T('auth.call-expires-in', 'Expires in {time}', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })
    : '';
  $('call-slow').hidden = !(live && Date.now() - call.started >= 60_000);
  $('call-again-line').hidden = st !== 'expired';
  $('call-open').hidden = !live || !callDialHere();
  $('call-desk').hidden = !live || callDialHere();
  if (st === 'expired') clearInterval(call.tick);
}
function callSchedule(ms) {
  if (!call) return;
  clearTimeout(call.timer);
  const left = call.deadline - Date.now();
  call.timer = setTimeout(callPoll, Math.max(0, Math.min(ms, left + 250)));
}
async function callPoll() {
  if (!call || call.busy || call.state === 'expired' || call.state === 'verified') return;
  const mine = call;
  if (Date.now() > mine.deadline) return void paintCallLive();
  mine.busy = true;
  let r = null;
  try {
    r = await api('/api/observers/call-status', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pollToken: mine.pollToken, phone: pendingPhone }),
    });
  } catch { r = null; }
  mine.busy = false;
  if (call !== mine) return;                     // left or restarted meanwhile
  if (!r || r.status === 0 || r.status === 429 || r.status >= 500) {
    mine.fails += 1;
    if (mine.fails >= 2) { mine.state = 'offline'; paintCallLive(); }
    return callSchedule(Math.min(10000, 3000 * mine.fails));
  }
  mine.fails = 0;
  if (r.status === 410) { mine.state = 'expired'; clearTimeout(mine.timer); return void paintCallLive(); }
  // A number that already has an account: nothing was issued. The same two
  // ways in as a refused code (ONB-04), in the call's own words.
  if (r.status === 409 && r.body && r.body.error === 'call_signup_only') return void codeRefused(pendingPhone, r.body);
  if (r.status === 200 && r.body && r.body.status === 'verified' && r.body.token) {
    // ✓ "Number verified" for about a second — the reader has just come back
    // from a call that dropped at once, and needs to see it worked — then the
    // password step (adoptProof keeps the session).
    mine.state = 'verified';
    clearTimeout(mine.timer);
    clearInterval(mine.tick);
    paintCallLive();
    await new Promise((res) => setTimeout(res, 1000));
    if (call !== mine) return;
    return void adoptProof(r.body);
  }
  if (mine.state === 'offline') { mine.state = 'waiting'; paintCallLive(); }
  callSchedule(Number(r.body && r.body.retryAfterMs) || 3000);
}
if ($('call-open')) $('call-open').onclick = () => {
  if (!call || !/^tel:\+?\d{6,15}$/.test(call.tel)) return;
  // Dials directly where Lite holds CALL_PHONE; otherwise the dialler. Either
  // way this page keeps waiting underneath.
  placeCall(call.tel);
};
if ($('call-again')) $('call-again').onclick = () => {
  startCallSend(pendingPhone).catch(() => authErr(T('observe.network-problem-check-your-connection-and-try', 'Network problem — check your connection and try again.')));
};
// Back from the dialler: ask at once instead of waiting out the interval.
function callWake() {
  if (!call || document.hidden || call.state === 'expired' || call.state === 'verified') return;
  clearTimeout(call.timer);
  callPoll();
}
document.addEventListener('visibilitychange', callWake);
window.addEventListener('focus', callWake);
window.addEventListener('pageshow', callWake);

/* ---------- Passkeys (passkey.js) ----------
 * Sign-in: one ordinary button on the password step, only where a passkey can
 * work. Offer: after a RETURNING sign-in on a device that can make one, an
 * inline card before the page moves on — never on a brand-new sign-up, never
 * again for 30 days after "Not now", never once this device has one. */
async function paintPasskeySignIn() {
  const wrap = $('pk-signin-wrap');
  if (!wrap) return;
  const want = IS_SIGNIN && authMode === 'password' && !!window.HawkeyePasskey;
  if (!want) { wrap.hidden = true; return; }
  let ok = false;
  try { ok = await window.HawkeyePasskey.supported(); } catch { ok = false; }
  // Re-read: the mode may have changed while support was being checked.
  const show = ok && IS_SIGNIN && authMode === 'password';
  wrap.hidden = !show;
  // PASSKEY FIRST ON A DEVICE THAT HAS ONE (D2, owner 2026-10-02): this
  // browser made or used a Hawkeye passkey (passkey.js sets the flag), so the
  // passkey is the default — the primary button, above the number and
  // password. Everywhere else it stays where it was, right after Sign In.
  let here = false;
  try { here = localStorage.getItem('hawkeye_pk_here') === '1'; } catch { /* a courtesy flag */ }
  const lead = show && here;
  const top = $('auth-input-label');
  if (lead && top && wrap.parentNode === top.parentNode && wrap.nextElementSibling !== top) {
    top.parentNode.insertBefore(wrap, top);
    wrap.style.margin = '0 0 16px';
  }
  if ($('pk-signin')) $('pk-signin').classList.toggle('secondary', !lead);
}

/* D3: the forgotten-password route asks for resets BEFORE the election window,
   when sessions are held open (no code needed 9-17 Jan). Shown until 9 Jan. */
function paintResetNudge() {
  const el = $('reset-nudge');
  if (!el) return;
  const until = Date.parse('2027-01-09T00:00:00+01:00');
  // On the number step of a reset only (native: purpose === 'reset') — not over
  // the code, the password, or the no-password rescue, which is no reset.
  el.hidden = !(IS_SIGNIN && authMode === 'phone' && authPurpose === 'reset' && Date.now() < until);
}
if ($('pk-signin')) $('pk-signin').onclick = async () => {
  const btn = $('pk-signin');
  if (btn.disabled) return;
  btn.disabled = true;
  const hint = $('pk-signin-hint');
  const was = hint ? hint.textContent : '';
  if (hint) hint.textContent = T('passkey.signing-in', 'Waiting for your passkey…');
  try {
    const pair = await ensureKeys();
    const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const r = await window.HawkeyePasskey.signIn(api, publicKeyJwk);
    if (!r || r.error || !r.token) {
      if (hint) hint.textContent = was;
      if (r && r.error === 'cancelled') return;
      return void hkAlert(window.HawkeyePasskey.errorText(r));
    }
    localStorage.setItem('hawkeye_token', r.token);
    clearSignedOutElsewhere();
    try { window.HAWKEYE && window.HAWKEYE.initPush && window.HAWKEYE.initPush().catch(() => {}); } catch {}
    resetAuthPane();
    // A returning sign-in, like the password: no sign-up routing.
    afterVerified(false);
  } finally {
    btn.disabled = false;
  }
};
const K_PK_LATER = 'hawkeye_pk_offer_later';
async function offerPasskeyThen(isNew, next) {
  let eligible = false;
  try {
    const later = Number(localStorage.getItem(K_PK_LATER) || 0);
    eligible = !isNew && !PREFILL && !!window.HawkeyePasskey && !!$('pk-offer')
      && !localStorage.getItem('hawkeye_pk_here')
      && Date.now() - later > 30 * 24 * 3600_000
      && await window.HawkeyePasskey.canCreateHere();
  } catch { eligible = false; }
  if (!eligible) return next();
  const card = $('auth-card');
  const offer = $('pk-offer');
  const yes = $('pk-offer-yes');
  const no = $('pk-offer-no');
  const msg = $('pk-offer-msg');
  if (card) card.hidden = true;
  if ($('practice-line')) $('practice-line').hidden = true;
  offer.hidden = false;
  msg.textContent = '';
  yes.textContent = T('passkey.offer-yes', 'Use fingerprint or face');
  no.hidden = false;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    offer.hidden = true;
    if (card) card.hidden = false;
    next();
  };
  const authed = (p, o = {}) => api(p, { ...o, headers: { ...(o.headers || {}), authorization: 'Bearer ' + localStorage.getItem('hawkeye_token') } });
  yes.onclick = async () => {
    if (yes.dataset.saved) return finish();
    yes.disabled = true;
    const r = await window.HawkeyePasskey.register(authed);
    yes.disabled = false;
    if (r && r.ok) {
      msg.textContent = T('passkey.saved', 'Passkey saved. Next time, tap "Sign in with a passkey".');
      yes.dataset.saved = '1';
      yes.textContent = T('passkey.continue', 'Continue');
      no.hidden = true;
      return;
    }
    msg.textContent = window.HawkeyePasskey.errorText(r);
  };
  no.onclick = (e) => {
    e.preventDefault();
    try { localStorage.setItem(K_PK_LATER, String(Date.now())); } catch { /* asked again next time */ }
    finish();
  };
  yes.focus();
}

/**
 * The one-sentence reason a location attempt failed.
 *
 * geo-msg.js owns the wording, because incidents.html and map-unit.html print
 * the same line and three copies of it drifted into three explanations of one
 * condition. It is the web port of native's describeFixFailure, and it keeps
 * native's rule that a TIMEOUT never mentions permission — the commonest caller
 * has already granted location and is simply standing indoors.
 *
 * The inline fallback covers observe.html failing to load the script and nothing
 * else, so it must stay exactly as short as the real thing: a fallback that
 * reintroduces the paragraph would quietly undo the fix on the one page that
 * needed it most.
 */
function geoLine(err) {
  if (window.HAWKEYE_GEO && typeof window.HAWKEYE_GEO.line === 'function') return window.HAWKEYE_GEO.line(err);
  const code = err && err.code;
  if (code === 1) return 'Hawkeye needs your location — allow Location for this site and try again.';
  if (code === 2) return 'Your device could not work out where it is — try again in a moment.';
  if (code === 3) return 'Could not get a GPS fix — move near a window or step outside and try again.';
  return 'This device could not report its location just now — try again.';
}
/** The branch that fired, for the console only — never for the status line. */
function geoLog(where, err) {
  try {
    const code = (window.HAWKEYE_GEO && window.HAWKEYE_GEO.code) ? window.HAWKEYE_GEO.code(err) : 'unknown';
    console.warn(`[hawkeye] geolocation ${where}: ${code}`);
  } catch { /* logging must never break a report */ }
}

// ---------- locate: geofenced discovery ----------
// ONE LIST PER SEARCH. The screen fires this on open (see autoLocateRan) and
// the observer often taps it too while that first run still waits on GPS; both
// cleared the list at the start and both drew at the end, so every nearby unit
// appeared twice (iPhone, 25 Oct 2026). Only the newest run may write.
let locateRun = 0;
$('btn-locate').onclick = async () => {
  const run = ++locateRun;
  $('locate-status').textContent = T('observe.getting-your-location', 'Getting your location…');
  $('pu-list').innerHTML = '';
  let pos;
  try {
    pos = await getPosition();
  } catch (err) {
    if (run !== locateRun) return;
    // ONE SENTENCE. This used to be a 43-word paragraph that diagnosed, blamed
    // and then gave an address-bar tour — and it said the same thing whether the
    // observer had refused permission or was simply indoors with no lock yet.
    geoLog('near-me', err);
    $('locate-status').textContent = geoLine(err);
    return;
  }
  const { latitude: lat, longitude: lng, accuracy } = pos.coords;
  // Use the warm list when it was fetched from close enough, recently enough
  // (see nearbyCacheUsable) — that is the whole point of the prefetch: this
  // step opens populated rather than spending its first seconds on a round trip.
  const warm = nearbyCacheUsable() ? nearbyCache.body : null;
  if (!warm) {
    $('locate-status').textContent = T('observe.location-fixed-looking-up-nearby-units', 'Location fixed (±{m} m). Looking up nearby units…')
      .replace('{m}', String(Math.round(accuracy)));
  }
  /**
   * TWO ENDPOINTS, MERGED — the same pair native asks, for the same reason.
   *
   * /api/polling-units is pinned server-side to config.discoveryRadiusM (500 m)
   * and ignores a radiusM parameter, so Lite could never see past 500 m however
   * it asked. /api/mapping/nearby DOES take a radius and reaches the 800 m the
   * report screens use, and it includes units placed only by their GRID3
   * envelope. Asking either alone leaves real observers with an empty list:
   * the first knows a unit's state and caps early, the second reaches further
   * but never reads crowd_lat. native/src/app/report/result.tsx carries the
   * long version of this note and the evidence behind it.
   */
  const merged = async () => {
    // The position goes out ROUNDED (register-store.js nearQuery) and every
    // distance is re-measured here from the exact fix. Without the helper
    // nothing is sent: the failure path below names search and browse.
    const store = window.registerStore;
    if (!store || !store.nearQuery) return { error: 'near_query_unavailable' };
    const nq = store.nearQuery(lat, lng);
    const online = Promise.all([
      apiTry(`/api/polling-units?${nq}`),
      apiTry(`/api/mapping/nearby?${nq}&radiusM=800`),
    ]);
    // Answered from the files on the phone when the server does not
    // (register-store.js nearbyOrOffline): 8 s of grace, then the offline copy.
    const [reg0, near0, viaPacks] = store.nearbyOrOffline
      ? await store.nearbyOrOffline(lat, lng, 800, online, { good: (a, b) => !(a.error && b.error), wrap: (body) => ({ body }) })
      : [...(await online), false];
    // A failure on either side is survivable; a failure on both is not, and is
    // reported as one, so the caller's error path still fires.
    if (reg0.error && near0.error) return reg0;
    const reg = reg0.error ? reg0 : { ...reg0, body: store.nearExact(reg0.body, lat, lng) };
    const near = near0.error ? near0 : { ...near0, body: store.nearExact(near0.body, lat, lng, 800) };
    /**
     * ONE SHAPE OUT. The two endpoints do not agree on field names — the
     * register answers `pu_code` with `lga` and `state`, the mapping index
     * answers `puCode` and carries NEITHER, because a GRID3-envelope unit is
     * known by position rather than by register row. Merging them raw handed
     * the renderer two shapes, and every mapping-only row drew as
     *   "Lasigun / Irerinde — undefined · Akogun, undefined · 453 m away"
     * in the live report flow. Normalising here rather than at each render
     * site keeps the next reader of this list from having to know any of it.
     */
    const rows = [];
    const seen = new Set();
    for (const u of [...(reg.body?.units || []), ...(near.body?.units || [])]) {
      const code = u.pu_code || u.puCode || u.code;
      if (!code || seen.has(code)) continue;
      seen.add(code);
      rows.push({ ...u, pu_code: code, ward: u.ward || '', lga: u.lga || '', state: u.state || '' });
    }
    rows.sort((a, b) => (a.distanceM ?? 1e9) - (b.distanceM ?? 1e9));
    return { body: { ...(reg.body || {}), radiusM: 800, units: rows, offline: viaPacks } };
  };
  const r = warm ? { body: warm } : await merged();
  if (run !== locateRun) return; // a newer search owns the list now
  // Every exit from here on leaves the observer somewhere usable — a named
  // failure and an open register browser, never a status line that just stops.
  if (r.error) {
    // Point at SEARCH first. Both paths survive here — refApi() consults the
    // shipped register bundle before the network, so the cascade below works
    // offline for Osun too — but search is one field against four sequential
    // steps, and this line is read by someone whose connection just died.
    //
    // NOT TRUE ON NATIVE, where the cascade is a bare fetch of /lgas, /wards,
    // /units with no bundle fallback and genuinely cannot work offline. Same
    // sentence there, different and stronger reason. Closing that gap is the
    // post-election "native browse offline" item.
    // OFFLINE, SAY SO (flow walkthrough REP-OFF-02): near me needs the server,
    // and the saved unit above, search and the register all answer from the
    // phone — "search by name" alone sent an observer with no signal to a box
    // that, until this batch, always failed.
    $('locate-status').textContent = navigator.onLine
      ? T('observe.could-not-check-nearby-units-search-by', 'Could not check nearby units. Search by name below.')
      : T('observe.near-me-offline', 'No connection for near me. Search or browse the register below.');
    $('browse-block').open = true;
    $('btn-locate').textContent = T('observe.try-searching-near-me-again', 'Try Searching Near Me Again');
    return;
  }
  const body = r.body;
  if (!body.units || body.units.length === 0) {
    $('locate-status').textContent =
      T('observe.no-units-found-search-or-browse-the', 'No units found — search or browse the register below.');
    $('browse-block').open = true;
    return;
  }
  $('locate-status').textContent = (body.offline ? T('nearme.offline-note', 'Showing units saved on this phone. No connection needed.') + ' ' : '')
    + T('observe.select-the-unit-you-are-standing-at', 'Select the unit you are standing at:');
  $('pu-list').innerHTML = '';
  for (const u of body.units) {
    const btn = document.createElement('button');
    btn.className = 'pu-option';
    // Join what EXISTS. A unit placed only by its GRID3 envelope has a ward but
    // no LGA, and "Akogun, " with a dangling comma reads as broken in a list
    // someone is scanning under time pressure.
    const where = [u.ward, u.lga].filter(Boolean).join(', ');
    const facts = [u.pu_code, where, T('common.m-away', '{v0} m away', { v0: u.distanceM }), tierLabel(tierOf(u))]
      .filter(Boolean).join(' · ');
    btn.innerHTML = `<strong>${u.name}</strong><br /><small>${facts}</small>`;
    btn.onclick = () => selectUnit(u);
    $('pu-list').appendChild(btn);
  }
  // A search has now genuinely run, so offering to repeat it is honest.
  $('btn-locate').textContent = T('observe.search-near-me-again', 'Search Near Me Again');
};

// ---------- locate: register browse (units without coordinates) ----------
async function fillSelect(sel, items, placeholder, key) {
  // A non-array here USED TO THROW and take the whole handler down with it, so
  // one bad payload emptied every dropdown in the cascade rather than just its
  // own. Degrade to an empty, disabled select instead: visibly nothing to pick,
  // and the steps after it still run.
  const list = Array.isArray(items) ? items : [];
  // `key` tags the placeholder so i18n.js repaints it: this runs as soon as the
  // list arrives, which is often BEFORE the language bundle, and an untagged
  // option then stayed English for the rest of the visit (REP-LANG-01).
  sel.innerHTML = `<option value=""${key ? ` data-i18n="${key}"` : ''}>${placeholder}</option>` +
    list.map((i) => `<option>${i}</option>`).join('');
  sel.disabled = list.length === 0;
}

// Free-text unit search, above the cascade. selectUnit() is the same handler the
// near-me list and the browse cascade use, so a searched unit takes the identical
// path through the wizard.
if ($('pu-search-host') && window.puSearch) {
  window.puSearch.mount($('pu-search-host'), { onSelect: selectUnit });
}

/**
 * REGISTER REFERENCE DATA IS IMMUTABLE — cache it in the browser.
 *
 * States, LGAs, wards and a ward's units do not change during an election, yet
 * every visit re-fetched them, and the register browser walks them in sequence:
 * states, then LGAs, then wards, then units. Measured against production each
 * leg costs ~1-2.5 s, so picking a unit by hand meant four serial round trips
 * before the first tap — which is why "select state" felt like it hung.
 *
 * Cached, only the first walk pays; after that the dropdowns fill instantly and
 * keep working with no signal at all, which matters more on election day than
 * any of this does on a desk. Falls through to the network on any storage error,
 * and never caches a failed response.
 */
/**
 * CACHE ONLY A USABLE ANSWER, AND NEVER TRUST WHAT COMES BACK OUT.
 *
 * The first version cached whenever `!r.error` — but apiTry only sets `error`
 * for NETWORK failures. A 500, or an HTML error page, still resolves with
 * `body = {}` (api() falls back to {} when the JSON parse fails), and `{}` is
 * truthy, so the empty object was written to localStorage. From then on every
 * call returned it, fillSelect did `{}.map(...)`, threw, and killed the handler:
 * State, LGA and Ward all sat empty, on every launch, permanently — a poisoned
 * cache survives restarts and reinstalls of the page.
 *
 * So: store only a 200 carrying real data, and re-validate on the way out, so a
 * cache poisoned by an older build heals itself instead of needing a hard reset.
 * The `hk_ref2:` prefix retires any entry the buggy version already wrote.
 */
const refUsable = (b) => Array.isArray(b) ? b.length > 0 : !!(b && Array.isArray(b.units) && b.units.length);

/**
 * THE BROWSE CASCADE READS THE TIER-0 PACK (docs/PU-SEARCH-2027.md).
 *
 * This used to fetch app/register-osun.json — one state, 1.7 MB, and the same
 * file pu-search.js fetched separately into a second copy. Two problems for
 * 2027: it covers one state out of 37, and 176,846 units cannot arrive that way
 * at all.
 *
 * The ~56 KB index pack carries every state, LGA and ward in the country with a
 * unit count on each, and it is precached — so state -> LGA -> ward now works
 * offline ANYWHERE from install, not just in the election state. Only the last
 * step needs more: the units inside a ward come from that state's own pack
 * (~32 KB, fetched once), or the server if it is not held.
 *
 * The hk_ref2 localStorage layer is gone with it. It cached one payload per
 * /api/register/* path, which could never cover 8,432 wards inside a ~5 MB
 * origin quota — it degraded quietly instead of failing, which is worse.
 */
const regStore = () => (typeof window !== 'undefined' ? window.registerStore : null);
let regIndexPending = null;
function loadRegisterIndex() {
  const st = regStore();
  if (!st || !st.available()) return Promise.resolve(null);
  if (!regIndexPending) {
    regIndexPending = st.loadIndex().catch(() => null); // offline first-run: fall through to the API
  }
  return regIndexPending;
}

/** Answer a /api/register/* path from the packs, or null if they cannot. */
function registerFromPacks(path) {
  const st = regStore();
  if (!st) return null;
  const u = new URL(path, location.origin);
  const p = u.pathname;
  const state = u.searchParams.get('state');
  const lga = u.searchParams.get('lga');
  const ward = u.searchParams.get('ward');
  if (p.endsWith('/states')) return st.states();
  if (p.endsWith('/lgas')) return st.lgas(state);
  if (p.endsWith('/wards')) return st.wards(state, lga);
  if (p.endsWith('/units')) {
    const units = st.units(state, lga, ward);
    if (units) return { units };
    // We know the state but not its units yet — pull the pack for next time.
    const code = st.stateCode(state);
    if (code && !st.isLoaded(code)) st.loadState(code).catch(() => {});
    return null;
  }
  return null;
}

/**
 * The state pack, loaded into memory if this phone holds it (or can fetch it).
 * Resolves the 2-digit code once loaded, else null. Never throws.
 */
async function loadStatePack(stateName) {
  const st = regStore();
  if (!st || !stateName) return null;
  await loadRegisterIndex();
  const code = st.stateCode(stateName);
  if (!code) return null;
  if (!st.isLoaded(code)) await st.loadState(code).catch(() => null);
  return st.isLoaded(code) ? code : null;
}

async function refApi(path) {
  await loadRegisterIndex();
  const local = registerFromPacks(path);
  if (refUsable(local)) return { status: 200, body: local };
  /* A WARD'S UNITS NEED THE STATE PACK, AND IT MAY ALREADY BE ON THE PHONE
     (flow walkthrough REP-OFF-02). registerFromPacks() only kicks the load off
     and answers null, so offline the first ward pick went to a dead network and
     listed 0 units — and only a SECOND pick, after IndexedDB had answered,
     listed 62. Wait for the pack when there is no network to wait for instead
     (IndexedDB is milliseconds); online, the server still answers first. */
  const url = new URL(path, location.origin);
  if (url.pathname.endsWith('/units')) {
    const state = url.searchParams.get('state');
    if (!navigator.onLine && await loadStatePack(state)) {
      const held = registerFromPacks(path);
      if (refUsable(held)) return { status: 200, body: held };
    }
    const r = await apiTry(path);
    if (!r.error) return r;
    // navigator.onLine lies on a dead cell; a failed request is the real signal.
    if (await loadStatePack(state)) {
      const held = registerFromPacks(path);
      if (refUsable(held)) return { status: 200, body: held };
    }
    return r;
  }
  return apiTry(path);
}


$('browse-block').addEventListener('toggle', async () => {
  if ($('browse-block').open && $('sel-state').options.length <= 1) {
    const { body } = await refApi('/api/register/states');
    fillSelect($('sel-state'), body, T('common.select-state', '— select state —'), 'common.select-state');
  }
});
$('sel-state').onchange = async () => {
  $('register-units').innerHTML = '';
  fillSelect($('sel-ward'), [], T('common.select', '— select —'));
  // The ward step needs this state's unit list (~32 KB): start it now, while
  // the observer is still choosing an LGA, so it is on the phone by then.
  void loadStatePack($('sel-state').value);
  const { body } = await refApi(`/api/register/lgas?state=${encodeURIComponent($('sel-state').value)}`);
  fillSelect($('sel-lga'), body, T('common.select-lga', '— select LGA —'), 'common.select-lga');
};
$('sel-lga').onchange = async () => {
  $('register-units').innerHTML = '';
  const { body } = await refApi(
    `/api/register/wards?state=${encodeURIComponent($('sel-state').value)}&lga=${encodeURIComponent($('sel-lga').value)}`,
  );
  fillSelect($('sel-ward'), body, T('common.select-ward', '— select ward —'), 'common.select-ward');
};
$('sel-ward').onchange = async () => {
  const { body, error, status } = await refApi(
    `/api/register/units?state=${encodeURIComponent($('sel-state').value)}` +
      `&lga=${encodeURIComponent($('sel-lga').value)}&ward=${encodeURIComponent($('sel-ward').value)}`,
  );
  $('register-units').innerHTML = '';
  /* AN EMPTY WARD SAYS WHY. Offline with no unit list for this state, the ward
     used to list nothing at all — 0 units, no message — which reads as "my unit
     is not in the register". */
  if (!(body && body.units && body.units.length) && $('sel-ward').value) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = error
      ? T('observe.unit-list-not-on-phone', 'Unit list not on this phone yet. Connect once to download it, then this works offline.')
      : status !== 200
        ? T('observe.could-not-load-units', 'Could not load this ward’s units.')
        : T('observe.no-units-in-this-ward', 'No units are listed for this ward.');
    $('register-units').appendChild(p);
    // Re-picking the same ward fires no `change`, so the retry is a button.
    if (error || status !== 200) {
      const again = document.createElement('button');
      again.type = 'button';
      again.className = 'secondary';
      again.style.cssText = 'width:auto;margin:4px 0 0';
      again.textContent = T('common.try-again', 'Try again');
      again.onclick = () => $('sel-ward').onchange();
      $('register-units').appendChild(again);
    }
    return;
  }
  for (const u of body.units || []) {
    const btn = document.createElement('button');
    btn.className = 'pu-option';
    btn.innerHTML = `<strong>${u.name}</strong><br /><small>${u.pu_code} · ${tierLabel(tierOf(u))}</small>`;
    btn.onclick = () => selectUnit(u);
    $('register-units').appendChild(btn);
  }
};

// ---------- submit screen ----------
/**
 * STEP 1 of the capture-first web restructure (docs/REPORT-FLOW-CAPTURE-FIRST.md).
 *
 * selectUnit() used to do seven things at once, only three of which actually
 * need a unit. That coupling is what pins unit selection ahead of capture on
 * the web, so it is split before any markup moves:
 *
 *   prepareReportUI()  parties, contests, logos, vote rows, OCR warm-up, and
 *                      the shot reset — none of it unit-dependent, all of it
 *                      safe to run on entering the flow.
 *   bindUnit(u)        name, tier notice, contest filtering — the genuinely
 *                      unit-dependent remainder.
 *
 * THE SHOT RESET IS THE REASON THIS SPLIT COMES FIRST. `shots.sheet = null`
 * lived inside selectUnit(), so once capture moves ahead of unit selection,
 * choosing a unit would silently destroy both photographs — the exact evidence
 * loss the whole reorder exists to prevent. It now belongs to flow entry, which
 * is the only place that means "start a new report".
 *
 * Behaviour is deliberately unchanged for now: selectUnit() still calls both in
 * the old order, so this commit is a pure refactor and can be verified against
 * the existing flow before anything moves.
 */
/**
 * SYNCHRONOUS reset. Everything here must run before the screen is painted,
 * because it is what makes the screen a NEW report rather than the last one.
 * No network, so it can never delay the paint.
 */
function resetReportState() {
  shots.sheet = null;
  shots.venue = null;
  sheetPartFrames = null;
  sheetAppending = false;
  sheetText = '';
  paintSheetParts();
  paintSheetChecks();
  selectedPu = null;
  window.HAWKEYE && (window.HAWKEYE.sheetOcr = null);
  const oldHint = document.getElementById('ocr-hint');
  if (oldHint) oldHint.remove();
  for (const t of ['sheet', 'venue']) {
    $(`preview-${t}`).hidden = true;
    keyedText($(`btn-cam-${t}`), 'common.take-photo', 'Take photo');
  }
  // A new report has no sheet yet, so the counts step must not still be offering
  // the PREVIOUS report's — the worst possible thing to type figures from.
  showSheetReference(null);
  for (const id of Object.values(totalIds())) if ($(id)) $(id).value = '';
  // Empty, not 'Report a result': the page header already says that, so a
  // matching h1 was the same words twice. .is-empty collapses the element so
  // nothing reserves space for a heading that has not arrived.
  $('submit-pu-name').textContent = '';
  $('submit-pu-name').classList.add('is-empty');
  // A new report starts at step 1 open, everything after it locked.
  stepDone = [false, false, false, false];
  STEP_FOLDS.forEach((id, i) => {
    const el = $(id);
    if (el) el.open = i === 0;
    const st = $(`${id}-state`);
    if (st) st.textContent = '';
  });
  stepLock();
  $('tier-notice').hidden = true;
  $('submit-status').textContent = '';
  $('pu-list').innerHTML = '';
  $('locate-status').textContent = '';
  updateSubmitState();
}

/**
 * ASYNC fill. Parties, contests and logos, then the vote rows.
 *
 * THIS MUST NEVER BE AWAITED BEFORE PAINTING THE SCREEN. It was, and it cost a
 * five-second freeze on entering the report flow: three sequential round trips
 * plus a ~6 MB Tesseract warm-up, all in front of the first paint, so the app
 * looked hung on the previous screen. The screen now shows immediately and
 * fills in behind. Nothing the observer can do in those first seconds needs
 * this — the camera does not depend on the party list.
 *
 * The three fetches run together rather than in sequence; they were independent
 * all along.
 */
/** Last known-good contests. Validated on READ too: a poisoned entry from an
 *  older build must heal itself rather than need a manual reset. */
function cachedContests() {
  try {
    const raw = localStorage.getItem('hk_contests1');
    const v = raw ? JSON.parse(raw) : null;
    if (Array.isArray(v) && v.length && v.every((c) => c && typeof c.code === 'string')) return v;
    if (raw) localStorage.removeItem('hk_contests1');
  } catch { /* unreadable — fall through */ }
  return [];
}

/**
 * THE RACE'S OWN BALLOT.
 *
 * The form listed all 22 registered parties for every race. INEC's final lists
 * say who actually fields a candidate: 18 parties for President, and a
 * different set in each senatorial district, federal constituency and state.
 * ballots-2027.json (scripts/build_ballots_2027.py) holds those sets, keyed by
 * the register's own district names, so the unit already chosen finds its own.
 *
 * It only HIDES rows, and only empty ones (the CSS rule beside #vote-inputs).
 * Every party is still sent, as 0 — what a report says is unchanged, so reports
 * from an older copy of the app still compare like for like. An unknown race,
 * a State Assembly race, a missing file: every party is shown, as before.
 */
let ballots = null;
let ballotShowAll = false;
const ballotKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
const ballotState = (s) => {
  const k = ballotKey(s);
  if (k === 'FEDERALCAPITALTERRITORY' || k === 'FCTABUJA' || k === 'ABUJA') return 'FCT';
  return k === 'NASSARAWA' ? 'NASARAWA' : k;
};
/** Where INEC listed an LGA's wards per state constituency, the unit's ward names its own race. */
function shaWardBallot(st, u) {
  return (ballots.SHAW || {})[`${st}|${ballotKey(u.lga)}|${ballotKey(u.ward || '')}`] || null;
}
function raceBallot(contest, u) {
  if (!ballots || !u || !contest) return null;
  const st = ballotState(u.state);
  const b = contest === 'PRES' ? ballots.PRES
    : contest === 'GOV' ? (ballots.GOV || {})[st]
      : contest === 'SEN' ? (ballots.SEN || {})[`${st}|${ballotKey(u.senatorial)}`]
        : contest === 'REP' ? (ballots.REP || {})[`${st}|${ballotKey(u.federal_constituency)}`]
          // State Assembly: the register records the LGA, not the constituency, so
          // the list is the LGA's — the union of its seats where it elects several.
          : contest === 'SHA' ? (shaWardBallot(st, u) || (ballots.SHA || {})[`${st}|${ballotKey(u.lga)}`])
            : null;
  return Array.isArray(b) && b.length ? b : null;
}
/** Is that list the UNION of several races, because the register cannot tell this unit's seat from its neighbour's? */
function raceBallotShared(contest, u) {
  if (!ballots || !u) return false;
  const st = ballotState(u.state);
  if (contest === 'SHA' && shaWardBallot(st, u)) return false;
  const key = contest === 'SHA' ? `${st}|${ballotKey(u.lga)}` : contest === 'REP' ? `${st}|${ballotKey(u.federal_constituency)}` : null;
  return !!key && (((ballots.SHARED || {})[contest]) || []).includes(key);
}
function ballotNoteText(n, all, shared) {
  if (shared) {
    return all
      ? T('observe.ballot-note-all-shared', "Every registered party is shown. {v0} of them stand in the constituencies of this area.", { v0: n })
      : T('observe.ballot-note-shared', "More than one constituency votes in this area. The {v0} parties standing in any of them are shown.", { v0: n });
  }
  return all
    ? T('observe.ballot-note-all', "Every registered party is shown. INEC's final list has {v0} in this race.", { v0: n })
    : T('observe.ballot-note', "INEC's final list has {v0} parties in this race. The others are hidden.", { v0: n });
}
/**
 * WHAT THE SHEET PHOTO SAYS BESIDES ITS COUNTS (sheet-counts.js, the same code
 * the native app runs): the election it names, and which of this race's ballot
 * parties it shows. INEC pastes one result poster PER RACE, and the public
 * photographs whichever is nearest, so a Senate poster sent as the Presidential
 * result is caught here, while the observer can still walk back to the wall.
 * Warns, never blocks: OCR misses words, and the observer is the one looking at
 * the sheet. Repainted with the ballot (race, unit, language) and on each read.
 */
function paintSheetChecks() {
  const box = $('sheet-checks');
  if (!box) return;
  const SC = window.HAWKEYE_SHEETCOUNTS;
  const name = {
    PRES: () => T('contest.presidential', 'Presidential'),
    SEN: () => T('contest.senate', 'Senate'),
    REP: () => T('contest.house-of-representatives', 'House of Representatives'),
    GOV: () => T('contest.governorship', 'Governorship'),
    SHA: () => T('contest.state-house-of-assembly', 'State House of Assembly'),
  };
  const out = [];
  if (SC && SC.sheetOffice && sheetText) {
    const contest = ($('sel-contest') && $('sel-contest').value) || '';
    const found = SC.sheetOffice(sheetText);
    const race = SC.raceOffice(contest);
    if (found && race && found !== race) {
      out.push(T('observe.sheet-other-race', 'This photo looks like the {v0} result, not {v1}. Check it is the right sheet.',
        { v0: name[found](), v1: name[race]() }));
    }
    const b = raceBallot(contest, selectedPu);
    const missing = b ? SC.partiesMissing(SC.partiesSeen(sheetText, b), b) : [];
    if (missing.length) {
      out.push(T('observe.sheet-parties-not-found', 'Not found on the photo: {v0}. If part of the sheet is cut off, add the next part.',
        { v0: missing.join(', ') }));
    }
  }
  // One line per warning: two different things to fix are not one sentence.
  box.replaceChildren(...out.map((s, i) => {
    const line = document.createElement('span');
    line.style.cssText = `display:block${i ? ';margin-top:6px' : ''}`;
    line.textContent = s;
    return line;
  }));
  box.hidden = !out.length;
}
function applyBallot() {
  paintSheetChecks();
  const wrap = $('vote-inputs');
  if (!wrap) return;
  const sel = $('sel-contest');
  const b = raceBallot(sel && sel.value, selectedPu);
  const on = b && !ballotShowAll ? new Set(b) : null;
  for (const row of wrap.querySelectorAll('.vote-row')) {
    const inp = row.querySelector('input');
    row.dataset.off = on && inp && !on.has(inp.dataset.party) ? '1' : '';
  }
  const note = $('ballot-note');
  if (!note) return;
  note.hidden = !b;
  if (!b) return;
  $('ballot-note-text').textContent = ballotNoteText(b.length, ballotShowAll, raceBallotShared(sel && sel.value, selectedPu));
  $('ballot-toggle').textContent = ballotShowAll
    ? T('observe.ballot-show-listed', 'Show only the parties in this race')
    : T('observe.ballot-show-all', 'Show all parties');
}
function loadBallots() {
  if (ballots) return;
  const stored = () => {
    try {
      const j = JSON.parse(localStorage.getItem('hk_ballots2027') || 'null');
      if (j && Array.isArray(j.PRES) && j.PRES.length) { ballots = j; applyBallot(); }
    } catch { /* unreadable — every party stays on screen */ }
  };
  fetch('ballots-2027.json')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
    .then((j) => {
      // Validated before it is kept: a cached error page must not hide parties.
      if (!j || !Array.isArray(j.PRES) || !j.PRES.length) throw new Error('shape');
      ballots = j;
      try { localStorage.setItem('hk_ballots2027', JSON.stringify(j)); } catch { /* quota */ }
      applyBallot();
    })
    .catch(stored);
}
if ($('sel-contest')) $('sel-contest').addEventListener('change', () => { ballotShowAll = false; applyBallot(); });
if ($('ballot-toggle')) $('ballot-toggle').addEventListener('click', (e) => { e.preventDefault(); ballotShowAll = !ballotShowAll; applyBallot(); });
document.addEventListener('hawkeye-lang', () => { try { applyBallot(); } catch (e) { /* not on this page */ } });

async function prepareReportUI() {
  loadBallots();
  const [p, c, l] = await Promise.all([
    parties.length === 0 ? api('/api/parties').then((r) => r.body).catch(() => []) : parties,
    // Fall back to the last known-good list rather than to [], because [] is
    // not "no elections" here — it disables every race and makes step 3
    // unusable. A stale list naming the open race beats a correct empty one.
    contests.length === 0
      ? api('/api/contests').then((r) => (Array.isArray(r.body) && r.body.length ? r.body : cachedContests()))
        .catch(() => cachedContests())
      : contests,
    logos === null ? fetch('logos/manifest.json').then((r) => r.json()).catch(() => ({})) : logos,
  ]);
  // The live list, else the last good one, else the bundled floor — never [].
  parties = (Array.isArray(p) && p.length) ? p : (cachedParties() || FALLBACK_PARTIES);
  if (Array.isArray(p) && p.length) {
    try { localStorage.setItem('hawkeye_parties', JSON.stringify(p)); } catch { /* quota */ }
  }
  contests = c || [];
  logos = l || {};
  // A unit may already have been picked while these were still in flight, in
  // which case step 3 was built from an empty list and every race rendered
  // "not open yet". Re-fill it now that the real answer is here.
  fillContests();
  // Remember a GOOD contests list so a cold start on a dead network still
  // offers the open race. Validated on write AND on read — caching a `{}` from
  // a 500 once left the state dropdown permanently empty, and this is the same
  // failure mode one screen further on.
  try {
    if (Array.isArray(contests) && contests.length) {
      localStorage.setItem('hk_contests1', JSON.stringify(contests));
    }
  } catch { /* private mode / quota — the network path still works */ }
  const wrap = $('vote-inputs');
  wrap.innerHTML = '';
  for (const p of parties) {
    const row = document.createElement('label');
    row.className = 'vote-row';
    // Official INEC emblem beside each name — several party names read alike.
    const mark = logos[p.code]
      ? `<img class="party-mark" src="${logos[p.code]}" alt="" loading="lazy" />`
      : `<span class="party-mark mono">${p.code.slice(0, 3)}</span>`;
    row.innerHTML = `<span class="party-label">${mark}<span><strong>${p.code}</strong><br /><small>${p.name}</small></span></span>
      <input type="number" min="0" step="1" inputmode="numeric" placeholder="0" data-party="${p.code}" />`;
    // Offline, an emblem nobody has viewed yet is not cached: show the code
    // instead of an empty box.
    const img = row.querySelector('img.party-mark');
    if (img) {
      img.addEventListener('error', () => {
        const mono = document.createElement('span');
        mono.className = 'party-mark mono';
        mono.textContent = p.code.slice(0, 3);
        img.replaceWith(mono);
      }, { once: true });
    }
    row.dataset.q = `${p.code} ${p.name}`.toLowerCase();
    wrap.appendChild(row);
  }
  applyBallot();
  // Filter, don't scroll. A row with a COUNT ALREADY IN IT is never hidden:
  // filtering is a way to find a party, not a way to lose a number you typed.
  const filter = $('vote-filter');
  if (filter) {
    filter.value = '';
    filter.oninput = () => {
      const q = filter.value.trim().toLowerCase();
      for (const row of wrap.querySelectorAll('.vote-row')) {
        const typed = row.querySelector('input').value !== '';
        row.hidden = !!q && !typed && !row.dataset.q.includes(q);
      }
    };
  }
  // Warm up the web OCR engine (~6 MB one-time download) so the read-back is
  // seconds, not half a minute, by the time the sheet is captured. Deliberately
  // NOT awaited — it is a background download, not a prerequisite.
  try { tessReady(); } catch { /* best-effort */ }
  // Same for the document scanner's OpenCV worker (~13 MB). It used to load
  // only when the camera opened, which under capture-first left it no time to
  // arrive — so the sheet step fell back to a plain photo with no edge
  // detection or auto-capture. Both are background downloads; if either is
  // still in flight the capture path degrades gracefully rather than waiting.
  // WEB ONLY. The native shell uses ML Kit's document scanner and the build
  // strips opencv.js from the APK, so warming there would spawn a worker whose
  // only possible outcome is failure.
  try {
    if (!(window.HAWKEYE && window.HAWKEYE.native) && window.DocScanner) DocScanner.warm();
  } catch { /* best-effort */ }
}

/**
 * Build the "Which election?" picker for the selected unit.
 *
 * SEPARATE FUNCTION BECAUSE IT HAS TO RUN TWICE. HAWKEYE_RACES.fill() renders
 * all five races and DISABLES every one that is not in the list handed to it,
 * so calling it with an empty `contests` produces a picker where all five read
 * "not open yet" and nothing can be selected. Step 3 is then a dead end.
 *
 * That is exactly what happened: bindUnit() runs the instant a unit is chosen,
 * while prepareReportUI() is still fetching /api/contests, and nothing ever
 * re-filled the picker when the answer arrived. It became reliable rather than
 * intermittent when polling-unit search moved offline — selection went from a
 * ~1.2 s round trip to ~30 ms, so the observer now always wins the race.
 *
 * Called again from prepareReportUI() once the contests land.
 */
function fillContests(keepChoice) {
  if (!selectedPu) return;
  const sel = $('sel-contest');
  if (!sel) return;
  // Full races list, unconfigured ones disabled — same picker as collation.html.
  // See window.HAWKEYE_RACES in menu.js for why /api/contests alone is too short.
  const applicableContests = contests.filter((c) => contestApplies(selectedPu, c.code, c.states));
  if (window.HAWKEYE_RACES) {
    // A unit change starts the choice over, as it always has here; only a
    // language repaint (keepChoice) carries it across, since nothing changed.
    const before = keepChoice ? sel.value : '';
    if (!keepChoice) sel.value = '';
    window.HAWKEYE_RACES.fill(sel, applicableContests, { placeholder: T('race.select-election', '— select election —') });
    // fill() lists all five general races. An FCT unit has no governorship or
    // state assembly, so those two sat in its list "not open yet" — for ever.
    for (const o of [...sel.options]) if (o.value && !contestApplies(selectedPu, o.value)) o.remove();
    // fill() picks a lone race by itself, with no change event. Step 3 opens the
    // count from that event, so a race chosen silently would leave it stuck.
    if (!before && sel.value) sel.value = '';
  } else {
    sel.innerHTML = `<option value="">${T('race.select-election', '— select election —')}</option>`
      + applicableContests.map((c) => `<option value="${c.code}">${c.name}</option>`).join('');
  }
  markClosedRaces(sel, applicableContests);
  applyRaceProposal(sel);
  updateScopeNotice();
  updateSubmitState();
  applyBallot();   // a new unit is a new district: its Senate and Reps ballots differ
}
// The list carries composed lines ("Governorship — Opens 6 Feb") that no key can
// repaint: rebuild it when the language lands or changes. The choice is kept.
document.addEventListener('hawkeye-lang', () => { try { fillContests(true); } catch (e) { /* not on this page */ } });

/**
 * A RACE THAT IS NOT OPEN IS NOT AN OPTION (flow walkthrough REP-RES-03).
 *
 * HAWKEYE_RACES.fill() makes every CONFIGURED contest a normal option, open or
 * not. On election day Governorship and State Assembly (opening weeks later)
 * sat in the list exactly like the open races; choosing one folded step 3 at
 * once, so the "opens when polls open" note under it was never seen, and the
 * refusal came only at Sign & submit — after both photos and a full tally.
 * Native's picker marks them "Opens 6 Feb" and never lets them through; so
 * does this now, before the work. The submit-time refusal stays as the floor.
 */
function markClosedRaces(sel, list) {
  if (!sel) return;
  const by = new Map((list || []).map((c) => [c.code, c]));
  for (const o of sel.options) {
    const c = by.get(o.value);
    if (!c || c.open !== false || o.disabled) continue;
    const at = c.opensAt || (c.date ? `${c.date}T00:00:00` : null);
    const d = at ? new Date(at) : null;
    const when = d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
    o.disabled = true;
    // No longer a bare keyed name: left tagged, i18n.js would repaint it as the
    // name alone and drop the "Opens …" part. fillContests() re-runs on a
    // language change instead (listener below it).
    o.removeAttribute('data-i18n');
    o.textContent = `${o.textContent} — ${when ? T('results.opens-on', 'Opens {v0}', { v0: when }) : T('race.not-open-yet', 'not open yet')}`;
    if (sel.value === o.value) sel.value = '';
  }
}

/**
 * A race carried in from a race page's "Report from your unit" (?contest=).
 *
 * CONSUMED ONCE, at the first moment the unit and the election list are both
 * known — which is here, because fillContests runs on every unit change. After
 * that it is forgotten: re-imposing it would silently undo an observer who
 * corrected their unit and got a different set of races.
 *
 * It PRE-SELECTS and leaves the step on screen. The unit decides what can be
 * reported, and the unit was chosen after the link — so if the race is not
 * offered here, the picker simply stays unanswered rather than arguing.
 */
let raceProposal = (() => {
  try {
    return new URLSearchParams(location.search).get('contest') || null;
  } catch { return null; }
})();

function applyRaceProposal(sel) {
  if (!raceProposal || !sel) return;
  const code = raceProposal;
  raceProposal = null;
  const opt = [...sel.options].find((o) => o.value === code && !o.disabled);
  if (!opt) return;   // not held at this unit, or not open — the reader chooses
  sel.value = code;
  // A programmatic assignment does NOT fire `change`, and the step confirmer
  // and the fold lock below it both hang off that event. Without this the
  // election would look chosen and the next step would stay locked.
  sel.dispatchEvent(new Event('change', { bubbles: true }));
}

function bindUnit(u) {
  selectedPu = u;
  $('submit-pu-name').textContent = `${u.name} (${u.pu_code})`;
  $('submit-pu-name').classList.remove('is-empty');
  const tier = tierOf(u);
  $('tier-notice').hidden = tier === 'verified';
  $('tier-notice').textContent =
    tier === 'crowd'
      ? T('observe.tier-notice-crowd', '◌ This unit\'s location is crowd-confirmed, not yet officially verified.')
      : T('observe.tier-notice-unverified', '⚠ This unit has no verified location. Your GPS position will be recorded with your report, and the result stays marked "location unverified" until independent reports from the same spot corroborate it.');
  fillContests();
  updateScopeNotice();
  updateSubmitState();
}

/** The signed-in observer's id (the token's `sub`), or '' — scopes what this
 *  phone keeps for an account, so another account never reads it. */
function tokenSub() {
  try {
    const p = (localStorage.getItem('hawkeye_token') || '').split('.')[1] || '';
    return String(JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/'))).sub || '');
  } catch { return ''; }
}

/**
 * THE SAVED UNIT, OFFERED IN STEP 2 — AND ITS STATE'S UNIT LIST FETCHED WHILE
 * THERE IS SIGNAL (flow walkthrough REP-OFF-02, P1).
 *
 * An observer with no signal at their unit took both photos and then could not
 * get past "Which polling unit?": near me needs the server, search and the
 * ward list needed a state pack that only an earlier ONLINE browse had ever
 * fetched, and the unit they had saved as theirs was not offered at all. The
 * signed report could never reach the outbox that exists for exactly this.
 *
 * So, on entering the flow: the saved unit (kept on this phone, per account,
 * from the last time there was signal) goes at the top of step 2, and its
 * state's pack (~32 KB) is pulled into IndexedDB now — which is also what
 * search and the ward list read with no signal. Every unit chosen does the same
 * for its own state (selectUnit).
 */
const K_MY_UNIT = 'hk_my_unit1';
let savedUnit = null;
function cachedSavedUnit() {
  try {
    const v = JSON.parse(localStorage.getItem(K_MY_UNIT) || 'null');
    if (v && v.sub === tokenSub() && v.unit && typeof v.unit.pu_code === 'string') return v;
  } catch { /* unreadable — fetch again */ }
  // Home and Profile keep the last /api/observers/me (native.js); it names the
  // saved unit too, so an observer who never opened the report flow online
  // still gets it offered here.
  try {
    const me = window.HAWKEYE && window.HAWKEYE.lastMe && window.HAWKEYE.lastMe();
    if (me && me.unit && me.unit.pu_code) return { sub: tokenSub(), at: 0, unit: me.unit };
  } catch { /* no shell helpers on this page */ }
  return null;
}
function paintSavedUnit() {
  const fold = $('unit-fold');
  const locate = $('btn-locate');
  if (!fold || !locate) return;
  let box = $('pu-saved');
  const u = savedUnit;
  if (!u || !u.pu_code) { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement('div');
    box.id = 'pu-saved';
    box.style.margin = '0 0 12px';
    locate.parentNode.insertBefore(box, locate);
  }
  box.textContent = '';
  const head = document.createElement('p');
  head.className = 'hint';
  head.style.margin = '0 0 6px';
  head.textContent = T('observe.your-saved-unit', 'Your polling unit');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pu-option';
  const name = document.createElement('strong');
  name.textContent = `⭐ ${u.name || u.pu_code}`;
  const sub = document.createElement('small');
  sub.textContent = [u.pu_code, [u.ward, u.lga].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
  btn.append(name, document.createElement('br'), sub);
  btn.onclick = () => selectUnit(u);
  box.append(head, btn);
}
async function loadSavedUnit() {
  const kept = cachedSavedUnit();
  savedUnit = kept ? kept.unit : null;
  paintSavedUnit();
  const token = localStorage.getItem('hawkeye_token');
  if (token && navigator.onLine) {
    const r = await apiTry('/api/observers/my-unit', { tries: 1, timeoutMs: 8000, headers: { authorization: `Bearer ${token}` } });
    if (r.status === 200 && r.body) {
      const u = r.body.unit;
      if (!u || !u.pu_code) {
        savedUnit = null;
        try { localStorage.removeItem(K_MY_UNIT); } catch { /* nothing kept */ }
      } else if (!kept || kept.unit.pu_code !== u.pu_code || Date.now() - (kept.at || 0) > 86400000) {
        /* The whole register row, once a day: my-unit names the unit, but the
           race step reads its senatorial district and constituency, and the tier
           notice its location — the same row search and browse hand selectUnit(). */
        const full = await apiTry(`/api/register/unit?pu_code=${encodeURIComponent(u.pu_code)}`, { tries: 1, timeoutMs: 8000 });
        savedUnit = (full.status === 200 && full.body && full.body.unit) || u;
        try { localStorage.setItem(K_MY_UNIT, JSON.stringify({ sub: tokenSub(), at: Date.now(), unit: savedUnit })); } catch { /* quota */ }
      }
      paintSavedUnit();
    }
  }
  if (savedUnit && savedUnit.state) {
    // Search answers from this state's pack offline from now on, unless the
    // observer has since picked a unit somewhere else.
    try {
      const S = window.puSearch;
      if (S && S.rememberedState && !S.rememberedState()) S.rememberState(savedUnit.state);
    } catch { /* search still asks the server */ }
    await loadStatePack(savedUnit.state);
    // Known only by the slim my-unit fields (from Home's copy)? The pack holds
    // the whole row — district and constituency included.
    const st = regStore();
    if (st && st.unit && savedUnit.senatorial === undefined) {
      const row = st.unit(savedUnit.pu_code);
      if (row) { savedUnit = { ...row, ...savedUnit, senatorial: row.senatorial, federal_constituency: row.federal_constituency }; paintSavedUnit(); }
    }
  }
}

/**
 * THE REPORT IN PROGRESS SURVIVES A RELOAD (flow walkthrough REP-RES-01/02).
 *
 * Everything lived in memory, so one Back, a reload, or Android killing a
 * backgrounded WebView (low-memory phones do it constantly) threw away both
 * photos, the unit, the race and every typed count — with nothing asking first.
 *
 * Cheap enough to keep instead of warn: two compressed photos are a few
 * hundred KB, and IndexedDB already holds the signing key and the outbox. The
 * draft is written after every step (debounced), offered back on the next
 * entry to the flow for SIX HOURS (past the server's photo window a report is
 * refused anyway), scoped to the account, and cleared the moment the report is
 * handed off (accepted or parked) or the observer chooses Start again. Nothing
 * is signed until Sign & submit, so a draft carries no signature to go stale.
 *
 * A browser that cannot store it (private mode) gets the unload warning
 * instead — beforeunload, the one guard every browser honours.
 */
const DRAFT_KEY = 'report-draft';
const DRAFT_MAX_AGE_MS = 6 * 3600 * 1000;
let draftTimer = null;
let draftRestoring = false;
let draftSaved = false;
let reportUIReady = Promise.resolve();
function draftSnapshot() {
  if (!shots.sheet && !shots.venue) return null;
  const counts = {};
  for (const i of document.querySelectorAll('#vote-inputs input[data-party]')) {
    if (i.value !== '') counts[i.dataset.party] = i.value;
  }
  return {
    v: 1,
    sub: tokenSub(),
    savedAt: Date.now(),
    sheet: shots.sheet,
    venue: shots.venue,
    unit: selectedPu,
    contest: ($('sel-contest') && $('sel-contest').value) || '',
    counts,
    verified: !!stepDone[3],
    serial: ($('sheet-serial') && $('sheet-serial').value) || '',
    totals: readTotals(),
  };
}
async function saveDraftNow() {
  if (draftRestoring) return;
  const snap = draftSnapshot();
  if (!snap) return;
  try { await kvSet(DRAFT_KEY, snap); draftSaved = true; } catch { draftSaved = false; }
}
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, 400);
}
function clearDraft() {
  clearTimeout(draftTimer);
  draftSaved = false;
  const card = $('draft-card');
  if (card) card.remove();
  kvSet(DRAFT_KEY, null).catch(() => {});
}
window.addEventListener('beforeunload', (e) => {
  if ((shots.sheet || shots.venue) && !draftSaved && $('screen-submit') && !$('screen-submit').hidden) {
    e.preventDefault();
    e.returnValue = '';
  }
});
async function restoreDraft(d) {
  draftRestoring = true;
  try {
    await reportUIReady; // vote rows and the race list must exist first
    for (const t of ['sheet', 'venue']) {
      if (!d[t] || !d[t].blob) continue;
      shots[t] = d[t];
      const img = $(`preview-${t}`);
      img.src = URL.createObjectURL(d[t].blob);
      img.hidden = false;
      keyedText($(`btn-cam-${t}`), 'observe.retake-photo', 'Retake photo');
      if (t === 'sheet') showSheetReference(img.src);
    }
    // A joined sheet comes back joined (its `parts` rode in the draft); the
    // original frames do not, so a part added now is joined onto this photo.
    sheetPartFrames = null;
    sheetAppending = false;
    paintSheetParts();
    updateSubmitState(); // folds step 1 when both photos are back
    if (d.unit && d.unit.pu_code) selectUnit(d.unit);
    const sel = $('sel-contest');
    const opt = sel && d.contest && [...sel.options].find((o) => o.value === d.contest && !o.disabled);
    if (opt) {
      sel.value = d.contest;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    for (const [party, v] of Object.entries(d.counts || {})) {
      const i = document.querySelector(`#vote-inputs input[data-party="${CSS.escape(party)}"]`);
      if (i) i.value = v;
    }
    if (d.serial && $('sheet-serial')) $('sheet-serial').value = d.serial;
    for (const [k, id] of Object.entries(totalIds())) if (d.totals && d.totals[k] && $(id)) $(id).value = d.totals[k];
    if (d.verified && stepDone[2] && $('btn-verify-counts')) $('btn-verify-counts').onclick();
  } finally {
    draftRestoring = false;
  }
  draftSaved = true;
}
async function offerDraft() {
  let d = null;
  try { d = await kvGet(DRAFT_KEY); } catch { return; }
  if (!d) return;
  if (!(d.sheet || d.venue) || d.sub !== tokenSub() || Date.now() - (d.savedAt || 0) > DRAFT_MAX_AGE_MS) {
    clearDraft();
    return;
  }
  // A photo taken in the meantime IS starting again.
  if (shots.sheet || shots.venue || $('draft-card')) return;
  const card = document.createElement('div');
  card.id = 'draft-card';
  card.className = 'card';
  card.style.cssText = 'border-left:4px solid var(--accent);padding:16px 18px';
  const title = document.createElement('b');
  title.style.cssText = 'display:block;margin-bottom:4px';
  title.textContent = T('observe.draft-title', 'You have an unfinished report');
  const line = document.createElement('p');
  line.className = 'hint';
  line.style.margin = '0';
  const at = new Date(d.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  line.textContent = d.unit && d.unit.name
    ? T('observe.draft-line-unit', '{unit}, started at {time}. Your photos are still on this phone.', { time: at, unit: d.unit.name })
    : T('observe.draft-line', 'Started at {time}. Your photos are still on this phone.', { time: at });
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;margin-top:12px';
  const go = document.createElement('button');
  go.type = 'button';
  go.style.cssText = 'flex:1;min-width:140px;margin:0';
  go.textContent = T('observe.draft-continue', 'Continue this report');
  const fresh = document.createElement('button');
  fresh.type = 'button';
  fresh.className = 'secondary';
  fresh.style.cssText = 'flex:1;min-width:110px;margin:0';
  fresh.textContent = T('observe.draft-start-again', 'Start again');
  go.onclick = () => { card.remove(); void restoreDraft(d); };
  fresh.onclick = () => clearDraft();
  row.append(go, fresh);
  card.append(title, line, row);
  const host = $('checkin-host') || $('photo-fold');
  host.parentNode.insertBefore(card, host);
}

/**
 * Entering the report flow. Everything unit-independent is prepared HERE — the
 * only place that means "start a new report" — and the screen opens on the
 * capture card with no unit yet chosen.
 */
function enterReportFlow() {
  resetReportState();   // synchronous — the screen must open as a NEW report
  show('screen-submit'); // paint NOW, never behind a network call
  // Location warms from here, not from page load: asking for GPS permission on
  // the sign-in screen is a prompt with no context, before the observer has any
  // reason to grant it. This is the first moment it is actually needed.
  startLocationKeeper();
  reportUIReady = prepareReportUI().catch(() => {}); // parties, contests, logos, vote rows — fills in behind
  /* CHECK IN ON ARRIVAL, before the photos: a roster member with a unit they
     are down for gets the card at the top of the report. Never awaited, never
     scrolled to — the camera card stays where the eye is. */
  checkInOfferedEarly = false;
  void renderCheckIn().then((actionable) => { checkInOfferedEarly = actionable; }).catch(() => {});
  void loadSavedUnit().catch(() => {});
  // A Telegram handoff is its own report; never offer an older draft over it.
  const oldCard = $('draft-card');
  if (oldCard) oldCard.remove();
  if (!PREFILL) void offerDraft();
}

/**
 * Choosing a unit no longer navigates and no longer resets anything: the
 * observer is already on this screen, very likely with both photographs already
 * taken. It binds the unit and nothing else.
 *
 * If this ever calls prepareReportUI() again it will WIPE THE PHOTOS — that was
 * the coupling step 1 existed to remove. Bind only.
 */
/**
 * ATTENDANCE, INSIDE THE REPORT FLOW.
 *
 * WHY HERE. On election day an agent is in this flow, not in the situation
 * room — the room is where their coordinator sits. Presence typed into a
 * separate page is presence most agents will never record.
 *
 * WHY ONLY SOME PEOPLE SEE IT. /api/my/rooms is empty for anyone not on a
 * roster, so the control renders for nobody else. That is a server decision,
 * not a client guess: Hawkeye's whole premise is that every citizen is an
 * observer, and showing a lone voter a button that says "let your coordinator
 * know" would invent an authority over them that does not exist.
 *
 * Fetched ONCE per flow and cached, including the empty answer — this runs on
 * a phone on a rural connection on the busiest day of the year, and the
 * majority case must cost exactly one request.
 */
let myRooms = null;

async function loadMyRooms() {
  if (myRooms !== null) return myRooms;
  try {
    const { status, body } = await api('/api/my/rooms', {
      headers: { authorization: `Bearer ${localStorage.getItem('hawkeye_token') || ''}` },
    });
    myRooms = status === 200 && Array.isArray(body?.rooms) ? body.rooms : [];
  } catch {
    /* A roster lookup that fails must never block a report. The control simply
       does not appear, which is the same as it is for most people. */
    myRooms = [];
  }
  return myRooms;
}

/**
 * The card, rebuilt whenever the chosen unit changes: it names the unit they
 * are actually standing at, which is the whole point — it is checking them in
 * HERE, not wherever a coordinator expected.
 */
/**
 * WHICH UNIT the card checks them in at: the one chosen in step 2 — or, BEFORE
 * any is chosen (the card now sits above the photos, where arrival happens),
 * the unit a room has them down for. Null when neither is known: then the card
 * waits for step 2, as it always did.
 */
function checkInUnit(rooms) {
  if (selectedPu) return { pu_code: selectedPu.pu_code, name: selectedPu.name, chosen: true };
  const a = (rooms || []).map((r) => r.assigned).find((x) => x && x.pu_code);
  return a ? { pu_code: a.pu_code, name: a.name, chosen: false } : null;
}
/* Offered at the top of a new report already? Then choosing a unit later must
   not drag the page back up past the photos to it. */
let checkInOfferedEarly = false;

async function renderCheckIn() {
  const host = $('checkin-host');
  if (!host) return false;
  const rooms = await loadMyRooms();
  const unit = checkInUnit(rooms);
  if (!rooms.length || !unit) { host.hidden = true; host.innerHTML = ''; return false; }

  const done = rooms.every((r) => r.checkedIn && r.checkedIn.standing === 'verified');
  if (done) {
    host.hidden = false;
    host.innerHTML = `<div class="card" style="border-left:4px solid var(--ok, #1f7a4d);padding:14px 18px">`
      + `<p class="hint" style="margin:0">\u2714 ${T('observe.checked-in-already', 'Your coordinator knows you are here.')}</p></div>`;
    return false;
  }

  /* An assignment somewhere ELSE is said plainly before they tap. Being sent
     to another unit is ordinary — agents get moved, gates get closed — and the
     coordinator needs to see it, so the copy tells them what will be recorded
     rather than warning them off. */
  const elsewhere = rooms.filter((r) => r.assigned && r.assigned.pu_code !== unit.pu_code);
  host.hidden = false;
  host.innerHTML = `
    <div class="card" id="checkin-card" style="border-left:4px solid var(--accent);padding:16px 18px">
      <b style="display:block;margin-bottom:4px">${T('observe.check-in-title', 'Tell your coordinator you are here')}</b>
      <p class="hint" style="margin:0" id="checkin-note">${!unit.chosen
    ? T('observe.check-in-at-assigned', 'This checks you in at {unit}, the unit you are down for. At a different unit? Choose it in step 2 first.', { unit: String(unit.name || unit.pu_code).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`) })
    : elsewhere.length
      ? T('observe.check-in-different-unit', 'You are down for {unit}. Checking in here records where you actually are.', { unit: elsewhere[0].assigned.name })
      : T('observe.check-in-sub', 'They will see that you have arrived, before any result is filed.')}</p>
      <button type="button" id="btn-checkin" style="width:auto;margin:12px 0 0;background:var(--accent);color:var(--green-950);border-color:transparent;box-shadow:none">${T('observe.check-in', "I'm at my unit")}</button>
    </div>`;
  return true;
}

async function doFlowCheckIn(btn) {
  const note = $('checkin-note');
  const say = (m) => { if (note) note.textContent = m; };
  if (!navigator.geolocation) return say(T('observe.check-in-no-gps', 'This device cannot give a location, so a check-in cannot be recorded.'));
  btn.disabled = true;
  say(T('observe.check-in-locating', 'Finding your location\u2026'));
  try {
    /* THE FLOW'S OWN FIX, not a second one. getPosition() is what the near-me
       search and the submission already use: it accepts a 30s-old reading and
       falls back to the keeper's lastFix, because demanding a brand-new
       high-accuracy lock races a cold GPS start and loses — indoors it burns
       the whole timeout and then returns the same value anyway. A check-in
       that fails on a warm phone would be worse than none. */
    const pos = await getPosition();
    const unit = checkInUnit(myRooms);
    if (!unit) { btn.disabled = false; return say(T('common.something-went-wrong', 'Something went wrong. Try again.')); }
    /* THE REQUEST FAILS ON ITS OWN TERMS (flow walkthrough
       R-CHECKIN-OFFLINE-BLAMES-GPS). One catch used to cover the fix AND the
       request, so no signal on election morning read "Could not read your
       location. Move into the open" — after a perfectly good fix. */
    let status, body;
    try {
      ({ status, body } = await api('/api/my/check-in', {
        method: 'POST',
        /* BOTH headers matter. Without the Bearer this is a 401; without the
           content-type express.json() never parses the body and the server
           answers "no fix" to a perfectly good one. api() adds only
           x-device-id. */
        headers: {
          authorization: `Bearer ${localStorage.getItem('hawkeye_token') || ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          pu_code: unit.pu_code,
          lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy,
        }),
      }));
    } catch {
      btn.disabled = false;
      return say(T('observe.check-in-offline', 'Could not reach Hawkeye. Check your connection and try again.'));
    }
    if (status !== 200) {
      btn.disabled = false;
      return say({
        no_rooms: T('observe.check-in-not-member', 'You are not on anybody\u2019s roster.'),
        no_such_unit: T('observe.check-in-no-such-unit', 'That polling unit is not in the register.'),
        no_fix: T('observe.check-in-no-fix', 'Your device did not return a usable location.'),
      }[body?.error] || (status >= 500 || status === 429
        ? T('observe.check-in-server-busy', 'Hawkeye could not record it just now. Try again in a minute.')
        : T('common.something-went-wrong', 'Something went wrong. Try again.')));
    }
    /* SAY WHAT WAS RECORDED, not "done". A check-in the location could not
       stand behind is worth less to the coordinator than one it could, and the
       agent is the only person who can still do something about it. */
    myRooms = null;
    if (body.standing === 'verified') {
      $('checkin-card').innerHTML = `<p class="hint">\u2714 ${T('observe.checked-in-ok', 'Checked in. Your coordinator can see you are at this unit.')}</p>`;
    } else {
      $('checkin-card').innerHTML = `<p class="hint">${T('observe.checked-in-weak', 'Recorded, but your location could not be confirmed. Your coordinator sees it as unconfirmed.')}</p>`;
    }
    /* The card has just become a receipt with nothing left to do on it, so this
       is the moment to hand them on — the same move every other step makes:
       to the photos when they checked in on arrival, else to the race. */
    const next = unit.chosen ? $('race-fold') : $('photo-fold');
    if (next) requestAnimationFrame(() => next.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  } catch (e) {
    btn.disabled = false;
    say(e && e.code === 1
      ? T('observe.check-in-denied', 'Location permission was refused, so a check-in cannot be recorded.')
      : T('observe.check-in-failed', 'Could not read your location. Move into the open and try again.'));
  }
}

document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('#btn-checkin');
  if (b) doFlowCheckIn(b);
});

function selectUnit(u) {
  // A DIFFERENT unit invalidates what follows: which elections run there can
  // change, and counts belong to a race at a place. Re-picking the SAME unit is
  // just a confirmation and must not wipe work the observer already did.
  const changed = !selectedPu || selectedPu.pu_code !== u.pu_code;
  bindUnit(u);
  updateSubmitState();
  if (changed) { stepDone[2] = false; stepDone[3] = false; $('race-fold-state').textContent = ''; $('counts-fold-state').textContent = ''; }
  // Choosing a unit IS step 2's confirmer: it folds and step 3 opens.
  stepDone[1] = false; // force the transition so the fold/advance fires again
  setStepDone(1, true, `✔ ${u.name}`);
  /* This unit's state is where the next search and the next ward list happen,
     so its unit list goes onto the phone now, while there may be signal
     (REP-OFF-02) — and search remembers it (REP-UNIT-02). */
  if (u.state) {
    try { if (window.puSearch && window.puSearch.rememberState) window.puSearch.rememberState(u.state); } catch { /* search asks the server */ }
    void loadStatePack(u.state);
  }
  saveDraft();
  /* Named after the unit is bound, so the card can say where it will check
     them in. Still never AWAITED — a roster lookup must not delay the flow —
     but it now owns where the page lands.

     THE CARD WAS BEING SCROLLED PAST. setStepDone(1) advances to step 3 and
     scrolls there, and this line scrolled there again; the check-in card sits
     between the two and renders a moment later, when the roster call returns.
     So the one card asking the observer to do something appeared above the
     viewport and was never seen. Now: if there is something to check into, the
     page goes to THAT, and checking in is what sends them on to step 3. */
  /* Offered on arrival already (above the photos)? Then it is redrawn for this
     unit where it is, and the page moves on to step 3 rather than back up. */
  renderCheckIn().then((actionable) => {
    const target = actionable && !checkInOfferedEarly ? $('checkin-card') : $('race-fold');
    if (target) requestAnimationFrame(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  });
}

// Prefill the submit screen from a Telegram chat handoff, then let the observer
// capture the live photos and sign as normal.
async function applyPrefill() {
  try {
    // The flow must be prepared before a unit can be bound onto it — the
    // Telegram handoff used to get that for free from selectUnit().
    await enterReportFlow();
    const { body } = await api(`/api/register/unit?pu_code=${encodeURIComponent(PREFILL.pu)}`);
    if (!body?.unit) return; // already on the report screen; pick a unit by hand
    selectUnit(body.unit);
    const sc = $('sel-contest');
    if (sc && [...sc.options].some((o) => o.value === PREFILL.contest)) sc.value = PREFILL.contest;
    updateScopeNotice();
    for (const v of PREFILL.votes) {
      const inp = document.querySelector(`#vote-inputs input[data-party="${v.party}"]`);
      if (inp && Number.isFinite(+v.count)) inp.value = v.count;
    }
    $('submit-status').textContent = T('observe.prefilled-from-telegram-now-capture-the-sheet', 'Prefilled from Telegram — now capture the sheet & venue photos to finish.');
  } catch { enterReportFlow(); }
}

/**
 * STEP LOCKING for the report cards.
 *
 * Each step folds when its own confirmer fires — both photos taken, a unit
 * chosen, an election chosen, counts verified — and the next one unlocks. A step
 * that is not yet reachable cannot be opened at all: the order is real, not a
 * suggestion, and an observer who opens step 4 first would be typing counts for
 * a unit they have not named.
 *
 * Reopening a CONFIRMED step is always allowed (that is the edit path), and it
 * re-locks everything after it, because changing the unit can change which
 * elections exist and therefore which counts make sense.
 */
const STEP_FOLDS = ['photo-fold', 'unit-fold', 'race-fold', 'counts-fold'];
let stepDone = [false, false, false, false];
// CSS pointer-events blocks a TAP, but not the keyboard and not script, so the
// lock is enforced here as well: a locked <details> that somehow opens is
// closed again on the toggle event. Belt and braces, because "cannot open"
// being merely cosmetic is how someone types counts for a unit they never named.
STEP_FOLDS.forEach((id) => {
  const el = typeof document !== 'undefined' && document.getElementById(id);
  if (el) el.addEventListener('toggle', () => {
    if (el.open && el.classList.contains('locked')) el.open = false;
  });
});
function stepLock() {
  STEP_FOLDS.forEach((id, i) => {
    const el = $(id);
    if (!el) return;
    // Reachable = every earlier step confirmed.
    const reachable = i === 0 || stepDone[i - 1];
    el.classList.toggle('locked', !reachable);
    el.classList.toggle('done', stepDone[i]);
    if (!reachable && el.open) el.open = false;
  });
}
/** Mark a step confirmed (or not), fold it, and open the next unlocked one. */
function setStepDone(i, done, label) {
  const was = stepDone[i];
  stepDone[i] = done;
  // Anything after a step that just became UNconfirmed is no longer valid.
  if (!done) for (let j = i + 1; j < stepDone.length; j++) stepDone[j] = false;
  const el = $(STEP_FOLDS[i]);
  const state = $(`${STEP_FOLDS[i]}-state`.replace('-fold-state', '-fold-state'));
  // The "— tap to edit" tail is gone: the summary's ::after now says what the tap
  // does ("Tap to review" / "Tap to close"), on the heading line, in both states.
  if (state) state.textContent = done ? (label || '✔ Done') : '';
  if (done && !was && el) {
    el.open = false;
    const next = $(STEP_FOLDS[i + 1]);
    if (next) {
      next.open = true;
      // SCROLL TO THE STEP THAT JUST OPENED. Folding a card above the viewport
      // shortens the page under the observer, leaving them looking at whatever
      // happens to land where they were — usually the "Search near me again"
      // button, which reads as if nothing happened. Deferred a frame so the
      // fold has actually collapsed before the position is measured.
      requestAnimationFrame(() => next.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }
  }
  stepLock();
}

/**
 * Name what is about to be signed, on the submit card.
 *
 * Painted from updateSubmitState so it follows every change that can invalidate
 * it — selectUnit() un-confirms steps 2 and 3 whenever the unit changes, and
 * this runs on the same path. Cleared when there is no unit, so it can never sit
 * there describing a choice the observer has since undone.
 *
 * BUILT WITH textContent, NOT innerHTML. The first version interpolated three
 * register-supplied strings through an `esc()` that does not exist in this file
 * — it is a closure-local const inside menu.js, practice.js, pu-search.js and
 * race.js, none of which leak it — so the very first paint threw
 * `ReferenceError: esc is not defined`. That throw escaped updateSubmitState()
 * and therefore bindUnit(), so selectUnit() never reached setStepDone(1, …):
 * choosing a polling unit painted the unit's name and then did nothing at all,
 * with no error on screen. Nodes and textContent remove the escaping question
 * rather than answering it, so there is nothing left to forget.
 */
function paintSubmitFacts() {
  const box = $('submit-facts');
  if (!box) return;
  box.textContent = '';
  const u = selectedPu;
  if (!u) { box.hidden = true; return; }
  const where = [u.ward, u.lga, u.state].filter(Boolean).join(', ');
  const code = [u.pu_code, where].filter(Boolean).join(' · ');
  const sel = $('sel-contest');
  const race = sel && sel.value ? (sel.options[sel.selectedIndex] || {}).textContent || '' : '';
  const add = (tag, text, cls) => {
    if (!text) return;
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.textContent = text;
    box.appendChild(el);
  };
  add('strong', u.name || u.pu_code || '');
  add('small', code);
  add('span', race.trim(), 'sf-race');
  box.hidden = false;
}

function updateSubmitState() {
  for (const t of ['sheet', 'venue']) {
    const badge = $(`status-${t}`);
    // The KEY moves with the word: the badge carries data-i18n="common.required"
    // in the markup, and apply() re-runs on every language change.
    if (shots[t]) keyedText(badge, 'common.captured', 'Captured ✔');
    else keyedText(badge, 'common.required', 'Required');
    badge.classList.toggle('done', Boolean(shots[t]));
  }
  // Step 1's confirmer is the second photo landing.
  const both = Boolean(shots.sheet && shots.venue);
  if (both !== stepDone[0]) setStepDone(0, both, '✔ ' + T('report.both-captured', 'Both captured'));
  // Photos AND a unit gate the button. The unit is part of this now because it
  // is chosen on this screen rather than before reaching it — without it the
  // button would look ready while submit() silently returned on !selectedPu.
  // A CLOSED contest still keeps it clickable on purpose, so the tap surfaces
  // the "reporting opens on election day" error rather than a dead, silent
  // button — the scope notice already explains the wait.
  // STEP 4 IS A REAL GATE. Submit lit up as soon as the photos and the unit
  // existed, so it was pressable with no counts entered and "Verify counts"
  // never tapped — i.e. before the last card had been finished at all.
  $('btn-submit').disabled = !(shots.sheet && shots.venue && selectedPu && stepDone[3]);
  paintSubmitFacts();
}

// ---------- camera (live capture only; overlay opens per slot) ----------
/**
 * CAMERA — the shared implementation in capture.js.
 *
 * This code used to live here and collation.html carried a divergent copy, so
 * the native-scanner routing, the OpenCV warm-up and the camera height each got
 * fixed on this page and stayed broken there. capture.js is now the only copy;
 * this page supplies the tail that is genuinely its own (finalizeShot).
 */
// A function, so the labels are in the language of the moment the camera
// opens (capture.js paints them on every open).
const targetLabels = () => ({
  // The agents' EC8A, or the EC60(E) poster the public can photograph.
  sheet: { title: T('observe.result-sheet-or-poster', 'Results sheet or poster'), action: T('observe.capture-result', 'Capture the result') },
  venue: { title: T('observe.polling-venue', 'Polling venue'), action: T('observe.capture-polling-venue', 'Capture Polling Venue') },
});
const closeCamera = () => window.HAWKEYE_CAPTURE.close();
const openCamera = (target, { append = false } = {}) => window.HAWKEYE_CAPTURE.open(target, {
  // Truthy closes the camera; falsy keeps it open for a retake, which is what
  // finalizeShot already signals.
  onShot: (blob, t) => finalizeShot(t, blob, { append }),
  onError: (m) => { $('submit-status').textContent = m; },
  labels: targetLabels(),
});

// "Take photo" / "Retake photo" always starts the sheet again from one photo.
$('btn-cam-sheet').onclick = () => { sheetAppending = false; openCamera('sheet'); };
$('btn-cam-venue').onclick = () => openCamera('venue');
$('btn-add-part').onclick = () => {
  const P = window.HAWKEYE_SHEETPARTS;
  if (!P || !shots.sheet || (shots.sheet.parts || 1) >= P.MAX) return;
  sheetAppending = true;
  openCamera('sheet', { append: true });
};

// Web OCR — gives the browser the same sheet read-back the app shell gets from
// ML Kit, via Tesseract.js (WASM, self-hosted under vendor/tesseract, lazy-
// loaded on first sheet capture so pages stay light). Dispatches the same
// 'hawkeye-sheet-ocr' event, so the autofill path below is shared verbatim.
let tessWorker = null;
let tessWorkerP = null;
// Load + init once (~6 MB of WASM/model on first use — the slow part). Called
// early from selectUnit so the download runs while the observer is still
// filling in counts, not after they capture.
function tessReady() {
  if (window.HAWKEYE && window.HAWKEYE.native) return null;
  if (!tessWorkerP) {
    tessWorkerP = (async () => {
      if (!window.Tesseract) {
        await new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = 'vendor/tesseract/tesseract.min.js';
          s.onload = res;
          s.onerror = rej;
          document.head.appendChild(s);
        });
      }
      tessWorker = await Tesseract.createWorker('eng', 1, {
        workerPath: 'vendor/tesseract/worker.min.js',
        corePath: 'vendor/tesseract',
        langPath: 'vendor/tesseract',
      });
      return tessWorker;
    })();
    tessWorkerP.catch(() => { tessWorkerP = null; }); // allow retry after a failed download
  }
  return tessWorkerP;
}
async function webOcrSheet(blob) {
  if (window.HAWKEYE && window.HAWKEYE.native) return; // app shell: ML Kit already handles this
  try {
    ocrHint(T('observe.ocr-reading', '📖 Reading the numbers off your sheet photo… you can keep going — this fills in below when done.'));
    await tessReady();
    const { data } = await tessWorker.recognize(blob, {}, { text: true, blocks: true });
    const lines = [];
    for (const b of data.blocks || []) {
      for (const p of b.paragraphs || []) {
        for (const ln of p.lines || []) {
          const bb = ln.bbox || {};
          lines.push({ text: (ln.text || '').trim(), left: bb.x0 || 0, right: bb.x1 || 0, top: bb.y0 || 0, bottom: bb.y1 || 0 });
        }
      }
    }
    const text = data.text || '';
    const tokens = text.match(/\d+/g) || [];
    if (!tokens.length) { ocrHint(T('observe.ocr-no-numbers', '📖 Could not read numbers off the photo — enter the counts from your sheet.')); return; }
    // Mirror native.js: park the read on window.HAWKEYE so the exact recognised
    // string can be inspected after the fact on web too, instead of being
    // reconstructed from guesses when the parser misses.
    const read = { text, tokens, lines, at: Date.now() };
    window.HAWKEYE && (window.HAWKEYE.sheetOcr = read);
    window.dispatchEvent(new CustomEvent('hawkeye-sheet-ocr', { detail: read }));
  } catch {
    // best-effort — never blocks capture, but don't leave "reading…" up forever
    try { ocrHint(T('observe.ocr-failed', '📖 Could not read the photo here — enter the counts from your sheet.')); } catch { /* no inputs yet */ }
  }
}

// On-device OCR read-back — AUTO-FILLS each party's count by
// matching its code to a line on the sheet photo. Suggestions only: filled
// inputs are highlighted, editing one clears the mark, and any still-marked
// values must be confirmed by the observer before the report submits. The
// server-side vision read remains the authoritative cross-check.
function ocrHint(msg) {
  const wrap = $('vote-inputs');
  let hint = document.getElementById('ocr-hint');
  if (!hint) {
    hint = document.createElement('p');
    hint.id = 'ocr-hint';
    hint.className = 'hint';
    wrap.parentNode.insertBefore(hint, wrap);
  }
  hint.textContent = msg;
}
/**
 * TIER A of the unit ladder: let the sheet name its own unit.
 *
 * The EC8A header carries the delimitation code, and the OCR already returns the
 * full recognised text — it was simply throwing everything that was not a party
 * count away. Resolution goes through pu-code.js, which treats the register as
 * the arbiter and refuses ambiguous repairs.
 *
 * The resolver tries the CACHED near-me slice first. That is not just a speed
 * trick: it is what lets Tier A work offline, on the election-day network the
 * outbox exists to survive. A single exact server lookup is the online extra —
 * never the 81 round trips a repair sweep would otherwise cost.
 *
 * Only a HIGH-confidence read selects. Anything weaker is left for the observer,
 * because a wrong unit is worse than a slower one.
 */
async function resolveUnitFromSheet(text) {
  const P = window.HAWKEYE_PUCODE;
  if (!P || selectedPu) return; // never override a unit already chosen
  const warm = (nearbyCache && nearbyCache.body && nearbyCache.body.units) || [];
  const byCode = new Map(warm.map((u) => [u.pu_code, u]));
  const resolve = async (code) => {
    if (byCode.has(code)) return byCode.get(code);
    if (!navigator.onLine) return null;
    try {
      const { body } = await api(`/api/register/unit?pu_code=${encodeURIComponent(code)}`);
      return body && body.unit ? body.unit : null;
    } catch { return null; }
  };
  // Repairs stay local-only: an 81-probe sweep must never hit the network.
  const local = async (code) => (byCode.has(code) ? byCode.get(code) : null);
  const fix = lastFix ? { lat: lastFix.coords.latitude, lng: lastFix.coords.longitude } : undefined;
  let hit = null;
  try {
    hit = await P.resolveUnitFromText(text, { resolve, fix, maxRepair: 0 }) // exact, may use network
      || await P.resolveUnitFromText(text, { resolve: local, fix });        // repairs, cache only
  } catch { return; }
  // ASK, DO NOT ASSUME. Auto-selecting was silent in both directions: when it
  // worked nobody could tell it had, and when it read the wrong unit it was
  // already chosen. Offer what it read — code AND unit — and let the observer
  // say yes. Any confidence is worth offering; only SELECTING needed the bar.
  const box = $('pu-sheet-card') || $('pu-list');
  if (!box || selectedPu) return;
  box.innerHTML = '';
  // SAY WHAT HAPPENED. Failing silently here was indistinguishable from the OCR
  // never having run at all, which is exactly what made this cost several rounds
  // of guessing at the parser instead of reading one line on screen.
  if (!hit) {
    let codes = [];
    try { codes = P.extractCandidates(text); } catch { /* report as unread */ }
    const esc1 = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    box.innerHTML = codes.length
      ? `<p class="hint">${T('observe.sheet-code-no-unit', 'Read <strong>{code}</strong> off the sheet, but no unit with that code was found — pick yours below.', { code: esc1(codes[0]) })}</p>`
      : `<p class="hint">${T('observe.sheet-code-unread', 'Could not read unit code off sheet. Pick unit below.')}</p>`;
    return;
  }
  const u = hit.unit;
  const where = [u.ward, u.lga, u.state].filter(Boolean).join(', ');
  const card = document.createElement('div');
  card.className = 'card';
  card.style.cssText = 'border:2px solid var(--green);margin:0 0 10px';
  // "read from the sheet" is a tag in a · list, not a clause of a sentence, so
  // the list stays in code; the tag itself is one whole phrase per case.
  const readTag = hit.source === 'repaired'
    ? T('observe.read-from-sheet-corrected', 'read from the sheet (one digit corrected)')
    : T('observe.read-from-sheet', 'read from the sheet');
  card.innerHTML = `<p style="margin:0 0 6px;font-weight:700">${T('observe.is-this-your-polling-unit', 'Is this your polling unit?')}</p>
    <p style="margin:0 0 2px"><strong>${u.name}</strong></p>
    <p class="hint" style="margin:0 0 10px">${u.pu_code}${where ? ` · ${where}` : ''} · ${readTag}</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap">
      <button class="pu-yes" style="flex:1;min-width:120px">${T('observe.yes-use-this-unit', 'Yes, use this unit')}</button>
      <button class="pu-no secondary" style="flex:1;min-width:100px">${T('observe.no-choose-another', 'No, choose another')}</button>
    </div>`;
  card.querySelector('.pu-yes').onclick = () => { card.remove(); selectUnit(u); };
  card.querySelector('.pu-no').onclick = () => {
    card.remove();
    $('locate-status').textContent = T('observe.pick-your-unit-below-or-search-for', 'Pick your unit below, or search for it.');
  };
  box.prepend(card);
}

window.addEventListener('hawkeye-sheet-ocr', (e) => {
  // The unit code is read off the FIRST photo of a sheet; a later part carries
  // none, and its "could not read a code" would replace the first one's offer.
  if (e.detail && e.detail.text && !sheetAppending) resolveUnitFromSheet(e.detail.text);
  const wrap = $('vote-inputs');
  const d = e.detail;
  // A later part adds to the sheet's text; a new first photo replaces it.
  if (d && typeof d.text === 'string') {
    sheetText = sheetAppending && sheetText ? `${sheetText}\n${d.text}` : d.text;
    paintSheetChecks();
  }
  if (!wrap || !d || !d.tokens || !d.tokens.length) return;
  // The pairing is sheet-counts.js, the same code the native app runs: the
  // first number after a party's code on its line, else by position in the
  // ruled table, with the WORDS column read too and required to agree. It
  // proposes nothing it is unsure of — a blank costs a tap, a wrong count can
  // be accepted unread. A reader that gave no right edge gets a zero-width box.
  const inputs = [...wrap.querySelectorAll('input[data-party]')];
  const lines = (d.lines || []).map((l) => ({ ...l, right: l.right || l.left }));
  const read = window.HAWKEYE_SHEETCOUNTS
    ? window.HAWKEYE_SHEETCOUNTS.parseCounts(d.text || '', inputs.map((i) => i.dataset.party), lines)
    : {};
  const filled = [];
  for (const input of inputs) {
    // Only fill empty inputs or ones we filled from a previous shot — never
    // overwrite a number the observer typed themselves.
    if (input.value !== '' && !input.classList.contains('ocr-filled')) continue;
    const code = input.dataset.party;
    if (read[code] === undefined) continue;
    input.value = String(read[code]);
    input.classList.add('ocr-filled');
    filled.push(code);
  }
  // One whole sentence per count, never an English "s" (REP-LANG-01).
  ocrHint(filled.length
    ? (filled.length === 1
      ? T('observe.ocr-filled-one', '✨ 1 count auto-filled from your sheet photo (highlighted) — check it against the sheet and edit it if it is off.')
      : T('observe.ocr-filled-n', '✨ {n} counts auto-filled from your sheet photo (highlighted) — check each against the sheet and edit anything that\'s off.', { n: filled.length }))
    : T('observe.ocr-numbers-read', '📖 Numbers read off your sheet photo (verify yourself): {list}', { list: d.tokens.slice(0, 30).join(', ') }));
  saveDraft();
});
// Editing a highlighted input = the observer verified/corrected it.
$('vote-inputs').addEventListener('input', (e) => {
  if (e.target && e.target.classList) e.target.classList.remove('ocr-filled');
  saveDraft();
});
if ($('sheet-serial')) $('sheet-serial').addEventListener('input', () => saveDraft());
// btn-capture / btn-cancel-camera are wired inside capture.js.
const useNativeCam = () => window.HAWKEYE_CAPTURE.native();


// Downscale + recompress a freshly captured photo BEFORE it is hashed, signed and
// uploaded — so the compressed bytes are exactly what the observer signs, the server
// stores, and the ledger content-addresses (integrity stays intact; see submissions.js
// where image_sha256 = sha256 of these bytes). Phone cameras hand us 3–8 MB full-res
// JPEGs; an EC8A sheet stays fully legible at ~1500 px, cutting each photo to a couple
// hundred KB (the tuned 1500 px / q0.76 point). Any failure returns the original
// blob unchanged — compression must never block a capture.
async function compressCapture(blob, maxDim, quality) {
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', quality));
    return out && out.size < blob.size ? out : blob;
  } catch { return blob; }
}

// Shared capture tail for BOTH the web overlay and the native camera: compress
// FIRST (before hash/sign/upload — content-addressing commits these exact bytes),
// require a GPS fix, then store + preview. Sheet 1500 px / q0.76 (the tuned point
// that stays OCR-legible while pushing capacity toward ~10k observers); venue
// smaller (1280 px / q0.72). Returns false if the GPS fix failed.
/**
 * The sheet, kept in reach of the figures.
 *
 * Capture comes first because the EC8A is the perishable thing on election day
 * (docs/REPORT-FLOW-CAPTURE-FIRST.md) — but "type it up later from somewhere
 * safer" is exactly the moment the paper is no longer in front of the observer,
 * and step 4 told them to copy the figures off a sheet it did not show. Their
 * own photograph was already on the device, in a step that had folded shut.
 *
 * Enlarging matters as much as showing: an EC8A is a dense grid of party rows,
 * and a 108px strip proves a photo exists without letting anyone read a number
 * off it. Twin of native/src/components/sheet-reference.tsx.
 *
 * @param src object URL of the sheet, or null to withdraw it.
 */
function showSheetReference(src) {
  const box = document.getElementById('counts-sheet');
  const img = document.getElementById('counts-sheet-img');
  if (!box || !img) return;
  if (!src) {
    box.hidden = true;
    img.removeAttribute('src');
    const z = document.getElementById('sheet-zoom');
    if (z) z.hidden = true;
    return;
  }
  img.src = src;
  box.hidden = false;
}

// Delegated and registered once: the reference button and the viewer both exist
// in the markup from the start, so nothing here depends on a photo having been
// taken yet.
document.addEventListener('DOMContentLoaded', () => {
  const box = document.getElementById('counts-sheet');
  const zoom = document.getElementById('sheet-zoom');
  const zimg = document.getElementById('sheet-zoom-img');
  const close = document.getElementById('sheet-zoom-x');
  if (!box || !zoom || !zimg || !close) return;
  const shut = () => { zoom.hidden = true; zoom.classList.remove('big'); };
  box.addEventListener('click', () => {
    const src = document.getElementById('counts-sheet-img').getAttribute('src');
    if (!src) return;
    zimg.src = src;
    zoom.hidden = false;
  });
  // Tap the paper to go to 250% and back — a pinch is awkward one-handed, and
  // this is a one-handed moment.
  zimg.addEventListener('click', () => zoom.classList.toggle('big'));
  close.addEventListener('click', shut);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !zoom.hidden) shut(); });
});

/**
 * The "Add the next part" block under the sheet photo (sheet-parts.js): shown
 * once a sheet photo exists, with the count once there is more than one, and
 * no Add button once the photo holds as many parts as it can.
 */
function paintSheetParts() {
  const box = $('sheet-parts');
  if (!box) return;
  const P = window.HAWKEYE_SHEETPARTS;
  const n = (shots.sheet && shots.sheet.parts) || 1;
  box.hidden = !(P && shots.sheet);
  const count = $('sheet-parts-count');
  if (count) {
    count.hidden = n < 2;
    count.textContent = n >= 2 ? T('observe.parts-joined', '{n} photos joined into one', { n }) : '';
  }
  const add = $('btn-add-part');
  if (add) add.hidden = !P || n >= P.MAX;
}
window.addEventListener('hawkeye-lang', paintSheetParts);

async function finalizeShot(target, blob, { append = false } = {}) {
  // ANOTHER PART OF THE SAME SHEET: joined onto what is already there.
  const joining = target === 'sheet' && append && !!shots.sheet && !!window.HAWKEYE_SHEETPARTS;
  // SHOW THE PHOTO FIRST. The preview used to be set only after compression AND
  // the GPS await, so between the shutter and the fix there was nothing on screen
  // at all — the app looked frozen, and on a slow indoor lock that lasted several
  // seconds. Painting the raw frame costs nothing and is replaced below by the
  // compressed bytes, which are the ones actually signed and uploaded. An added
  // part keeps the joined photo on screen until the new join is ready.
  const img = $(`preview-${target}`);
  const raw = URL.createObjectURL(blob);
  if (!joining) {
    img.src = raw;
    img.hidden = false;
  }
  const frame = blob; // the camera's own frame: what a join is made from

  blob = await compressCapture(blob, target === 'sheet' ? 1500 : 1280, target === 'sheet' ? 0.76 : 0.72);
  const fix = await getCaptureFix();
  if (!fix) {
    // Nothing was stored, so the optimistic preview has to come back off.
    if (!joining) {
      img.hidden = true;
      img.removeAttribute('src');
    }
    URL.revokeObjectURL(raw);
    hkAlert(T('observe.no-gps-fix-retake', 'No GPS fix — photos must be location-stamped. Move to open sky and retake.'));
    return false;
  }
  if (joining) {
    // From the original frames where this page still has them; after a restored
    // draft, from the joined photo it kept.
    const base = sheetPartFrames && sheetPartFrames.length ? sheetPartFrames : [shots.sheet.blob];
    let joined = null;
    try { joined = await window.HAWKEYE_SHEETPARTS.join([...base, frame]); } catch { joined = null; }
    URL.revokeObjectURL(raw);
    if (!joined) {
      hkAlert(T('observe.parts-join-failed', 'Could not join the photos. Take them again.'));
      return false;
    }
    // The FIRST photo's time and place stand for the sheet: that is when and
    // where it was found. The joined bytes are what is hashed, signed and sent.
    shots.sheet = { ...shots.sheet, blob: joined, parts: (shots.sheet.parts || 1) + 1 };
    sheetPartFrames = [...base, frame];
    webOcrSheet(blob); // this part's counts, as for any sheet photo (the unit code is not re-read: sheetAppending)
    img.src = URL.createObjectURL(joined);
    img.hidden = false;
  } else {
    shots[target] = { blob, capturedAt: Date.now(), lat: fix.coords.latitude, lng: fix.coords.longitude };
    if (target === 'sheet') {
      sheetPartFrames = [frame];
      sheetAppending = false;
      sheetText = ''; paintSheetChecks(); // the last sheet's read says nothing about this one
      webOcrSheet(blob); // fire-and-forget read-back (no-op in the app shell — ML Kit covers it there)
    }
    img.src = URL.createObjectURL(blob);
    URL.revokeObjectURL(raw);
    img.hidden = false;
  }
  if (target === 'sheet') paintSheetParts();
  // The counts step gets the sheet too. By the time the figures are typed the
  // observer has usually left the crowd, and their own photo was two collapsed
  // steps up the page — while the step said to copy the figures off it.
  if (target === 'sheet') showSheetReference(img.src);
  // Key with the text: the button's markup key is "Take photo", and apply()
  // re-runs on every language change.
  keyedText($(`btn-cam-${target}`), 'observe.retake-photo', 'Retake photo');
  // A new photo IS starting this report: an older draft is no longer on offer,
  // and this one is kept from here (see saveDraft).
  const staleDraft = $('draft-card');
  if (staleDraft) staleDraft.remove();
  saveDraft();
  updateSubmitState();
  return true;
}

// ---------- submit ----------
$('btn-submit').onclick = async () => {
  if (!shots.sheet || !shots.venue || !selectedPu) return;
  if (!$('sel-contest').value) {
    $('submit-status').textContent = T('observe.select-which-election-you-are-reporting', 'Select which election you are reporting.');
    $('sel-contest').focus();
    return;
  }
  if (selectedContestClosed()) {
    // A MODAL, NOT A LINE UNDER THE BUTTON. This is not "check that field" — it
    // is the whole submission being refused for a reason no amount of editing
    // fixes today, and the observer has just photographed a sheet and typed a
    // tally. A status line below the fold is missable enough that it reads as
    // the button doing nothing.
    notifyBlocked(T('common.reporting-not-open-yet', 'Reporting is not open yet'), errorText('reporting_not_open'));
    return;
  }
  const auto = [...document.querySelectorAll('#vote-inputs input.ocr-filled')]
    .map((i) => `${i.dataset.party}: ${i.value || 0}`);
  if (auto.length && !(await hkConfirm(T('observe.auto-filled-confirm', 'These counts were auto-filled from your sheet photo — confirm they match the sheet:\n\n{v0}\n\nSubmit with these numbers?', { v0: auto.join('\n') })))) {
    $('submit-status').textContent = T('observe.check-the-highlighted-counts-against-your-sheet', 'Check the highlighted counts against your sheet, then submit again.');
    return;
  }
  $('btn-submit').disabled = true;
  $('submit-status').textContent = T('observe.getting-a-fresh-gps-fix', 'Getting a fresh GPS fix…');

  let pos;
  try {
    pos = await getPosition();
  } catch {
    $('submit-status').textContent = T('observe.could-not-get-your-location', 'Could not get your location.');
    $('btn-submit').disabled = false;
    return;
  }
  const lat = pos.coords.latitude;
  const lng = pos.coords.longitude;
  const accuracy = pos.coords.accuracy;

  const votes = canonicalVotes(
    [...document.querySelectorAll('#vote-inputs input')].map((input) => ({
      party: input.dataset.party,
      count: Number(input.value || 0),
    })),
  );

  $('submit-status').textContent = T('observe.signing-your-report', 'Signing your report…');
  const pair = await ensureKeys();
  const imageSha256 = await sha256Hex(await shots.sheet.blob.arrayBuffer());
  const venueImageSha256 = await sha256Hex(await shots.venue.blob.arrayBuffer());
  const contest = $('sel-contest').value;
  const payload = canonicalPayload({
    puCode: selectedPu.pu_code,
    contest,
    votes,
    imageSha256,
    venueImageSha256,
    capturedAt: shots.sheet.capturedAt,
    venueCapturedAt: shots.venue.capturedAt,
    lat,
    lng,
    sheetLat: shots.sheet.lat,
    sheetLng: shots.sheet.lng,
    venueLat: shots.venue.lat,
    venueLng: shots.venue.lng,
  });
  const signature = await signPayload(pair, payload);

  const form = new FormData();
  form.set('puCode', selectedPu.pu_code);
  form.set('contest', contest);
  form.set('votes', JSON.stringify(votes));
  form.set('lat', String(lat));
  form.set('lng', String(lng));
  form.set('accuracy', String(accuracy));
  form.set('capturedAt', String(shots.sheet.capturedAt));
  form.set('venueCapturedAt', String(shots.venue.capturedAt));
  form.set('sheetLat', String(shots.sheet.lat));
  form.set('sheetLng', String(shots.sheet.lng));
  form.set('venueLat', String(shots.venue.lat));
  form.set('venueLng', String(shots.venue.lng));
  form.set('signature', signature);
  const serialEl = $('sheet-serial');
  if (serialEl && serialEl.value.trim()) form.set('sheetSerial', serialEl.value.trim());
  // Unsigned, like the serial: how many photos the sheet photo was joined from.
  // It changes only how the server reads the photo; it rides the direct body
  // and the outbox with every other string field of this form.
  if ((shots.sheet.parts || 1) >= 2) form.set('sheetParts', String(shots.sheet.parts));
  // Device signals (device.js getDeviceSignals): unsigned, advisory — the server
  // counts one phone running both Hawkeye apps once, and one phone as one
  // counting account per election (a report asks for a DeviceCheck token too,
  // on iOS Lite builds that have it). Rides the outbox too.
  if (window.getDeviceSignals) {
    try { form.set('signals', JSON.stringify(await window.getDeviceSignals({ deviceCheck: true }))); } catch { /* not sent */ }
  }
  form.set('photo', shots.sheet.blob, 'ec8a.jpg');
  form.set('venuePhoto', shots.venue.blob, 'venue.jpg');

  $('submit-status').textContent = T('observe.submitting', 'Submitting…');

  /* A DEADLINE ON EVERY HAND-OFF STEP. fetch() has no timeout of its own, and
     a 2G link that dies mid-upload can leave it pending for as long as the page
     is open: "Submitting…" on screen, Submit disabled, and the signed report in
     neither the ledger nor the outbox. Past the deadline the report is parked
     exactly as if the phone were offline; the outbox sends it in the background,
     and a copy that did land meanwhile comes back 409 (already there). */
  const SUBMIT_DEADLINE_MS = 120000;
  const deadline = (p) => {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('submit_deadline')), SUBMIT_DEADLINE_MS); })])
      .finally(() => clearTimeout(t));
  };
  // DIRECT UPLOAD, WHEN THE SERVER OFFERS IT. The photos go straight to the
  // bucket and only hashes come here, because inbound bytes count against the
  // host's monthly allowance and the photos are the whole of it. If anything at
  // all goes wrong — proxy mode, no bucket, CORS, a flaky link — direct() gives
  // back null and the original multipart post runs untouched. A report is never
  // lost to a storage optimisation.
  // EXCEPT "busy": a presign refused 429/503 must not become a multipart post —
  // that pushes the photo bytes through the origin just when it asked for less.
  // The report is parked in the outbox below instead, until Retry-After.
  // D1 PHOTO QUORUM: with the figures, the presign may answer "hash-only" (the
  // sheet already holds 5 agreeing photo-backed reports). direct-upload.js
  // then keeps both photos on this phone and nothing is uploaded; hashOnly
  // marks the body so the server re-checks the quorum on the SIGNED figures.
  let directBody = null;
  let presignBusy = null;
  let hashOnly = false;
  const planUpload = async (withFigures) => {
    directBody = null;
    hashOnly = false;
    if (!window.HawkeyeDirect) return;
    const D = window.HawkeyeDirect;
    const up = await (D.tryUpload || D.upload)({
      base: (window.HAWKEYE && window.HAWKEYE.apiBase) || '',
      token: localStorage.getItem('hawkeye_token'),
      blobs: { sheet: shots.sheet.blob, venue: shots.venue.blob },
      hashes: { sheet: imageSha256, venue: venueImageSha256 },
      ...(withFigures ? { figures: { puCode: selectedPu.pu_code, contest, votes } } : {}),
    });
    if (up && up.busy) presignBusy = up;
    else if (up === true || (up && up.hashOnly)) {
      hashOnly = up !== true;
      const f = {};
      for (const [k, v] of form.entries()) if (typeof v === 'string') f[k] = v;
      directBody = JSON.stringify({ ...f, imageSha256, venueImageSha256, ...(hashOnly ? { hashOnly: '1' } : {}) });
    }
  };
  let planned = true;
  try { await deadline(planUpload(true)); } catch { planned = false; }

  // A copy of the two photos on the device (save-media.js), once, at hand-off —
  // accepted or queued. These are the compressed bytes that were signed.
  const keepCopies = () => window.HAWKEYE_SAVE_MEDIA && window.HAWKEYE_SAVE_MEDIA(
    [shots.sheet, shots.venue].filter(Boolean).map((s) => ({ blob: s.blob, kind: 'photo' })), 'result');

  const post = () => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), SUBMIT_DEADLINE_MS);
    return api('/api/submissions', {
      method: 'POST',
      headers: directBody
        ? { authorization: `Bearer ${localStorage.getItem('hawkeye_token')}`, 'content-type': 'application/json' }
        : { authorization: `Bearer ${localStorage.getItem('hawkeye_token')}` },
      body: directBody || form,
      signal: ctl.signal,
    }).finally(() => clearTimeout(t));
  };
  // Hand the signed report to the offline outbox and show it as saved. The
  // report is already signed over its exact bytes, so it can wait — on every
  // platform, since IndexedDB is universal; outbox.js's own listeners drive the
  // retry (the Capacitor shell fires those same events). `notBefore` holds the
  // first retry when the server asked for time. False when there is no outbox.
  /* THE HEADLINE MATCHES WHAT HAPPENED. A report parked in the outbox (offline,
     5xx, 401) opened under "Report Recorded — on the public ledger now", with
     the truth further down. The data-i18n key is swapped too, so a language
     switch repaints the RIGHT sentence instead of restoring the success one. */
  const resultHeadline = (pending) => {
    const set = (el, key, en) => { if (el) { el.dataset.i18n = key; el.textContent = T(key, en); } };
    set($('result-title'), pending ? 'receipt.title-pending' : 'observe.report-recorded',
      pending ? 'Saved on your phone' : 'Report Recorded');
    set($('result-lede'), pending ? 'receipt.status-pending' : 'observe.your-report-is-on-the-public',
      pending ? 'Not yet on the public ledger — it sends when you are back online.'
        : 'Your report is on the public tamper-evident ledger now — it cannot be edited or withdrawn. Its fingerprint is published to the public Rekor transparency log in the next daily anchor.');
    if ($('entry-line')) $('entry-line').hidden = !!pending;
  };
  const park = async (lead, notBefore) => {
    if (!(window.HAWKEYE && window.HawkeyeOutbox)) return false;
    const fields = {};
    for (const [k, v] of form.entries()) if (typeof v === 'string') fields[k] = v;
    // Carried so a later flush can presign without re-hashing the blobs. The
    // signature already covers these exact values, so recording them changes
    // nothing evidentiary.
    fields.imageSha256 = imageSha256;
    fields.venueImageSha256 = venueImageSha256;
    try {
      // Bounded too: a store that never answers must not hold the screen.
      await deadline(window.HawkeyeOutbox.queue({ fields, sheet: shots.sheet.blob, venue: shots.venue.blob, ...(notBefore ? { notBefore } : {}) }));
    } catch {
      // NOT SAVED (storage full, private mode, a store that refused it). This
      // used to fall through to "Saved on your phone" and drop the photos, so
      // a report that existed nowhere was shown as safe. The caller says the
      // report did not go and leaves Submit live, with the photos still here.
      return false;
    }
    keepCopies(); // here, not when the outbox flushes it later
    clearDraft(); // handed off — the outbox holds it now
    shots.sheet = null; shots.venue = null;
    sheetPartFrames = null; sheetAppending = false; sheetText = '';
    paintSheetParts();
    paintSheetChecks();
    const offlineContest = (contests.find((c) => c.code === fields.contest) || {}).name || fields.contest || '';
    let offlineVotes = [];
    try { offlineVotes = JSON.parse(fields.votes); } catch { /* card just omits them */ }
    $('result-summary').innerHTML = `
      <p><strong>${selectedPu ? selectedPu.name : ''}</strong> — ${offlineContest}</p>
      <p>${lead}</p>`;
    $('entry-hash').textContent = '';
    $('receipt-wrap').hidden = true;
    showReceipt(receiptData(offlineContest, offlineVotes, ''));
    resultHeadline(true);
    show('screen-result');
    $('btn-submit').disabled = false;
    return true;
  };
  const busyLine = () => T('observe.server-busy-saved', 'Hawkeye is busy right now — your signed report is saved on this phone and sends automatically.');
  // First retry: Retry-After plus jitter (outbox.js decides the numbers).
  const holdUntil = (st, ra) => Date.now() + (window.HawkeyeOutbox && window.HawkeyeOutbox.retryDelayMs
    ? window.HawkeyeOutbox.retryDelayMs(st, ra, 0) : 60000);
  // No answer (offline, or past the deadline): park it, or say it did not go.
  const parkOffline = async () => {
    if (await park(T('observe.saved-offline', 'Saved offline — your signed report sends automatically when you are back online.'))) return;
    $('submit-status').textContent = T('observe.you-appear-to-be-offline-check-your', 'You appear to be offline — check your connection and try again.');
    $('btn-submit').disabled = false;
  };
  if (!planned) return void (await parkOffline());

  if (presignBusy) {
    if (await park(busyLine(), holdUntil(presignBusy.status, presignBusy.retryAfter))) return;
    $('submit-status').textContent = T('observe.server-busy-try-again', 'Hawkeye is busy — try again in a minute.');
    $('btn-submit').disabled = false;
    return;
  }

  let status, body, retryAfter;
  try {
    ({ status, body, retryAfter } = await post());
  } catch {
    // Network failure: queue it and flush on reconnect (offline outbox).
    return void (await parkOffline());
  }
  // A 401 NAMING AN AUTH ERROR (expired, unknown observer after a server
  // reset, device mismatch…) = dead session. Silently re-mint via resume and
  // retry the same submission once; only if that fails does the user get sent
  // back to verification. Any other 401 (bad_signature) is the report's
  // problem, not the session's, and is explained below (design audit X1).
  const authDead = (s, b) => (window.HAWKEYE && window.HAWKEYE.authRejected ? window.HAWKEYE.authRejected(s, b) : s === 401);
  if (authDead(status, body)) {
    localStorage.removeItem('hawkeye_token');
    $('submit-status').textContent = T('observe.refreshing-your-session', 'Refreshing your session…');
    // The resume and the resend are network calls too: a link that drops here
    // used to leave "Refreshing your session…" up for good with Submit dead.
    let resumed = false;
    try { resumed = await deadline(tryResume()); } catch { resumed = false; }
    if (resumed) {
      try {
        ({ status, body, retryAfter } = await post());
      } catch {
        return void (await parkOffline());
      }
    }
  }
  if (authDead(status, body)) {
    /* KEEP THE SIGNED REPORT. The report is signed over its exact bytes and
       only the session died, so it goes to the outbox — which holds 401s until
       this device signs in again — exactly as native's submit does. When the
       reason is a sign-in on another device (D3), the sign-in pane says so and
       counts what is waiting. */
    const elsewhere = (body && body.error === 'signed_in_elsewhere') || signedOutElsewhere();
    if (elsewhere) markSignedOutElsewhere();
    const kept = await park(elsewhere
      ? T('auth.report-kept-elsewhere', 'You were signed out because this account signed in on another device. Your signed report is saved on this phone and sends when you sign in here again.')
      : T('auth.report-kept-signed-out', 'You are signed out. Your signed report is saved on this phone and sends when you sign in again.'));
    if (kept && !elsewhere) return;
    if (!kept) $('submit-status').textContent = T('observe.session-expired-verify-your-phone-again-to', 'Session expired — verify your phone again to submit.');
    resetAuthPane();
    show('screen-register');
    paintElsewhere();
    return;
  }
  // D1: the answer changed between presign and submit (a dissent landed, or
  // this server cannot hold a byte-less report). The photos never left the
  // phone, so upload them the ordinary way and send the same signed report.
  if (hashOnly && status === 409 && body && body.error === 'photo_not_uploaded') {
    try { await deadline(planUpload(false)); } catch { return void (await parkOffline()); }
    if (presignBusy) {
      if (await park(busyLine(), holdUntil(presignBusy.status, presignBusy.retryAfter))) return;
      $('submit-status').textContent = T('observe.server-busy-try-again', 'Hawkeye is busy — try again in a minute.');
      $('btn-submit').disabled = false;
      return;
    }
    try {
      ({ status, body, retryAfter } = await post());
    } catch {
      return void (await parkOffline());
    }
  }
  // The report is fine, the server is not (busy 503, rate-limited 429, down,
  // timed out): exactly the class the outbox retries — native has queued these
  // all along — so park it rather than ask the observer to keep tapping Submit.
  if (status >= 500 || status === 408 || status === 425 || status === 429) {
    const ra = retryAfter || (body && body.retryAfterS != null ? String(body.retryAfterS) : null);
    if (await park(busyLine(), holdUntil(status, ra))) return;
  }
  if (status !== 201) {
    $('submit-status').textContent = explain(body);
    $('btn-submit').disabled = false;
    return;
  }

  keepCopies();
  clearDraft(); // on the ledger — nothing left to resume
  const r = body.result;
  // KEPT, NOT COUNTED (backend services/deviceClaims.js): another account
  // already reported from this phone this election. The report is on the
  // ledger, but the unit's result describes OTHER reports — or is null when
  // none count — so this receipt shows the observer's own figures and says why.
  if (body.counted === false || !r) {
    const name = (contests.find((c) => c.code === contest) || {}).name || contest;
    $('entry-hash').textContent = body.entryHash || '';
    $('result-summary').innerHTML = `
      <p><strong>${selectedPu.name}</strong> — ${name}</p>
      ${body.counted === false ? `<p class="hint">${T('observe.device-owned-not-counted', 'This phone was already used by another account this election, so this report is kept for review but not counted.')}</p>` : ''}
      ${body.photosOnDevice ? `<p class="hint">${T('observe.photos-kept-as-evidence', 'Your photos were kept on this phone as evidence.')}</p>` : ''}
      <ul>${votes.filter((v) => v.count > 0).map((v) => `<li>${v.party}: ${v.count}</li>`).join('')}</ul>`;
    $('receipt-wrap').hidden = true;
    showReceipt(receiptData(name, votes, body.entryHash || ''));
    resultHeadline(false);
    show('screen-result');
    return;
  }
  const locLabel =
    r.locationStatus === 'verified'
      ? tierLabel('verified')
      : r.locationStatus === 'provisional'
        ? `${tierLabel('crowd')} ${T('common.pct-of-reports-agree', '({v0}% of reports agree)', { v0: r.locationConfidence })}`
        : tierLabel('unmapped');
  // One whole phrase per count — never "pair(s)", and never an English "s".
  const venueLabel = r.venueMatches > 0
    ? ' · ' + (r.venueMatches === 1
      ? T('common.venue-photo-pair-matches-one', '🏫 {v0} venue photo pair matches', { v0: r.venueMatches })
      : T('common.venue-photo-pairs-match', '🏫 {v0} venue photo pairs match', { v0: r.venueMatches }))
    : '';
  $('entry-hash').textContent = body.entryHash;
  // In the reader's language: the server's name and scope line are English only.
  // The five general races are worded here (contestScope mirrors the server's);
  // a by-election keeps the server's line, which carries its own place name.
  const rc = contests.find((c) => c.code === r.contest);
  const contestName = rc ? ((window.HAWKEYE_RACES && window.HAWKEYE_RACES.name(rc)) || rc.name) : r.contest;
  const scopeLine = ['PRES', 'SEN', 'REP', 'GOV', 'SHA'].includes(r.contest) ? contestScope(selectedPu, r.contest) : r.scope;
  $('result-summary').innerHTML = `
    <p><strong>${selectedPu.name}</strong> — ${contestName}</p>
    ${scopeLine ? `<p class="hint">${scopeLine}</p>` : ''}
    <p>${T('observe.result-status-line', 'Status: {status} · Confidence: {pct} ({m} of {n} reports match)', {
    status: `<strong class="status-${r.status}">${String(r.status).toUpperCase()}</strong>`,
    pct: `<strong>${r.confidence}%</strong>`, m: r.matchingReports, n: r.totalReports })}</p>
    <p>${locLabel}${venueLabel}</p>
    ${body.ocr && body.ocr.total ? `<p class="hint">${T('observe.ocr-cross-check', '🔎 OCR cross-check: {m}/{n} of your counts were read on the sheet photo.', { m: body.ocr.matched, n: body.ocr.total })}</p>` : ''}
    ${body.photosOnDevice ? `<p class="hint">${T('observe.photos-kept-as-evidence', 'Your photos were kept on this phone as evidence.')}</p>` : ''}
    <ul>${r.votes.filter((v) => v.count > 0).map((v) => `<li>${v.party}: ${v.count}</li>`).join('')}</ul>`;
  $('receipt-wrap').hidden = true;
  showReceipt(receiptData(contestName, r.votes, body.entryHash));
  resultHeadline(false);
  show('screen-result');
};

/**
 * THE OBSERVER'S OWN COPY, drawn and shown.
 *
 * Called from BOTH hand-off points — the 201 and the offline queue — because a
 * report that is waiting to send is still a report the person filed, and the
 * one moment they will look at a receipt is right after doing the work. The
 * card itself decides what it can claim: with no entry hash it prints no hash
 * and no verify link and says it is not on the ledger yet (see receipt.js).
 *
 * NEVER THROWS INTO THE SUBMIT PATH. A receipt is the nicest thing on this
 * screen and the least important; a canvas that fails must not turn an accepted
 * report into an error.
 */
let receiptBlob = null;
async function showReceipt(data) {
  /**
   * IT SAVES WITH THE PHOTOS, at the same hand-off and under the same switch.
   *
   * The two sheet photos already copy themselves to the phone the moment a
   * report is accepted; making the CARD the one artefact that needs a button
   * is an inconsistency the observer has to discover, and it is the item most
   * likely to be forwarded — friction there defeats the point of having it.
   * receipt.js show() does the drawing, the saving and the note, the same for
   * this page, collation.html and incidents.html.
   */
  try {
    const R = window.HAWKEYE_RECEIPT;
    if (!R || !R.show) return;
    receiptBlob = await R.show(data, { wrap: $('receipt-wrap'), img: $('receipt-img'), note: $('receipt-note'), tag: 'receipt' }, T);
  } catch { /* a report is not worth failing over a picture of itself */ }
}

/** The report data a receipt is drawn from, from whichever hand-off has it. */
function receiptData(contestName, votes, entryHash) {
  return {
    puName: selectedPu && selectedPu.name,
    puCode: selectedPu && selectedPu.pu_code,
    ward: selectedPu && selectedPu.ward,
    lga: selectedPu && selectedPu.lga,
    state: selectedPu && selectedPu.state,
    contest: contestName,
    votes: votes,
    entryHash: entryHash,
    at: Date.now(),
  };
}

$('btn-another').onclick = () => {
  // "Report another" IS a new report, so it goes through the same entry point —
  // which is what clears the previous shots and rebuilds the vote rows.
  enterReportFlow();
};

// A token can LOOK signed-in long after it died (7-day JWT expiry, or the
// observer row changing server-side). Check the expiry locally so we refresh
// BEFORE the user builds a whole report on a dead session.
function tokenFresh() {
  const t = localStorage.getItem('hawkeye_token');
  if (!t) return false;
  try {
    const { exp } = JSON.parse(atob(t.split('.')[1]));
    return exp * 1000 > Date.now() + 60_000;
  } catch { return false; }
}

// This device may already belong to a verified observer (identity saved on the
// server). If so, silently mint a fresh token — no repeat sign-up on your own phone.
async function tryResume() {
  try {
    const pair = await ensureKeys();
    const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const { status, body } = await api('/api/observers/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: await getDeviceId(), publicKeyJwk }),
    });
    if (status === 200 && body.token) {
      localStorage.setItem('hawkeye_token', body.token);
      clearSignedOutElsewhere();
  // Register for push NOW. initPush ran once at launch and never again,
  // so signing in afterwards left this install permanently unregistered —
  // no token, no server row, and nothing anywhere said so.
  try { window.HAWKEYE && window.HAWKEYE.initPush && window.HAWKEYE.initPush().catch(() => {}); } catch {}
      return true;
    }
    // This device was the account's until another device signed in (D3).
    if (body && body.signedInElsewhere) markSignedOutElsewhere();
  } catch { /* fall through to sign-up */ }
  return false;
}

// ---------- boot ----------
// Picking an election is step 3's confirmer. An empty selection un-confirms it,
// which also re-locks the counts behind it — counts belong to a race.
$('sel-contest').onchange = () => {
  updateScopeNotice();
  const sel = $('sel-contest');
  const label = sel.options[sel.selectedIndex]?.textContent || '';
  setStepDone(2, Boolean(sel.value), `✔ ${label}`);
  saveDraft();
};
/* THE SHEET'S OWN TOTALS (design audit REP-RES-04). A slipped digit (2120 for
   212) used to pass unchallenged; the EC8A prints the totals to check against.
   Optional fields, so only what was typed is checked. Twin of native
   report/result.tsx totalsMismatch. */
// A function, not a const: resetReportState and the draft code run before this line.
function totalIds() { return { valid: 'tot-valid', rejected: 'tot-rejected', cast: 'tot-cast' }; }
function readTotals() {
  const out = {};
  for (const [k, id] of Object.entries(totalIds())) out[k] = ($(id) && $(id).value.trim()) || '';
  return out;
}
function totalsMismatch() {
  const t = readTotals();
  const num = (v) => (v === '' ? null : Number(v));
  const valid = num(t.valid), rejected = num(t.rejected), cast = num(t.cast);
  const sum = [...document.querySelectorAll('#vote-inputs input')]
    .reduce((s, i) => s + (i.value === '' ? 0 : Number(i.value) || 0), 0);
  const out = [];
  if (valid != null && sum !== valid) {
    out.push(T('observe.totals-sum-mismatch', 'The party counts add up to {v0}, but the sheet says {v1} valid votes.', { v0: sum, v1: valid }));
  }
  if (valid != null && rejected != null && cast != null && valid + rejected !== cast) {
    out.push(T('observe.totals-cast-mismatch', 'Valid votes ({v0}) plus rejected votes ({v1}) make {v2}, but the sheet says {v3} votes cast.',
      { v0: valid, v1: rejected, v2: valid + rejected, v3: cast }));
  }
  return out;
}
for (const id of Object.values(totalIds())) if ($(id)) $(id).addEventListener('input', () => saveDraft());
// Counts have no natural confirmer, so this button is it.
$('btn-verify-counts') && ($('btn-verify-counts').onclick = async () => {
  const n = [...document.querySelectorAll('#vote-inputs input')]
    .filter((i) => i.value !== '' && Number(i.value) >= 0).length;
  if (!n) {
    const rows = document.querySelectorAll('#vote-inputs input').length;
    if (window.HAWKEYE_ALERT) {
      HAWKEYE_ALERT(T('observe.no-counts-entered', 'No counts entered'), rows
        ? T('observe.no-counts-entered-body', 'Type the votes each party was announced to have, then tap Verify counts again.')
        : T('observe.party-list-not-loaded-body', 'The party list could not be loaded. Close and reopen the report to try again.'));
    } else { $('submit-status').textContent = T('observe.enter-at-least-one-party-count', 'Enter at least one party count.'); }
    return;
  }
  // Warn, never block: the observer may be copying a sheet that is itself wrong.
  // Not while a draft is being restored — it was checked when first verified.
  const off = draftRestoring ? [] : totalsMismatch();
  if (off.length && !(await hkConfirm(`${off.join('\n\n')}\n\n${T('observe.totals-check-body', 'Check each figure against the sheet.')}`, {
    title: T('observe.totals-dont-add-up', 'These numbers do not add up'),
    ok: T('observe.continue-anyway', 'Continue anyway'),
    cancel: T('observe.check-again', 'Check again'),
  }))) return;
  $('submit-status').textContent = '';
  // Any OCR-proposed value the observer has now looked at is theirs.
  document.querySelectorAll('#vote-inputs input.ocr-filled')
    .forEach((i) => i.classList.remove('ocr-filled'));
  // One whole phrase per count, never an English "-ies" (REP-LANG-01).
  setStepDone(3, true, n === 1
    ? T('observe.one-party-entered', '✔ 1 party entered')
    : T('collation.parties-entered', '✔ {v0} parties entered', { v0: n }));
  // Submit now DEPENDS on stepDone[3], and setStepDone does not recompute it —
  // without this the button stays disabled for ever, which is a worse bug than
  // the one the gate was added to fix.
  updateSubmitState();
  saveDraft();
});
if ('serviceWorker' in navigator && !(window.HAWKEYE && window.HAWKEYE.native)) navigator.serviceWorker.register('sw.js');
(async () => {
  /* The first paint puts the pane on this page's first step — or back on the
     code a reload interrupted (ONB-15), or straight into a reset when the
     sign-up page's "already exists" step sent the reader here for one. Only
     ONCE: this runs again after the background resume, and by then the reader
     may have moved on (tapped "Forgot your password?"). The button is painted
     here too, from the step (ONB-21): in Hausa it read "Send Code" whenever the
     bundle had landed before this screen showed. */
  let firstPaint = true;
  const paintRegister = () => {
    applyIntentCopy();
    if (firstPaint) {
      firstPaint = false;
      if (IS_SIGNIN) applySignInMode();
      takeCarriedNumber();
      if (!resumePendingCode() && IS_SIGNIN && QP.get('reset') === '1') startCodeRoute('reset');
    }
    paintAuthStep();
    show('screen-register');
    paintElsewhere();
  };
  /* The auth screen's copy is painted by JS, and T() resolves when it is called.
     Without this, switching language on this page moves every keyed element in
     the markup and leaves the sign-in title, lede, button and hint in the old
     one. i18n.js dispatches 'hawkeye-lang' immediately after its apply() pass,
     so re-running the painter here always wins. It repaints the step the pane
     is ON — never a mode painter, which reset the sign-in page to its password
     step mid-code — and touches nothing typed. */
  document.addEventListener('hawkeye-lang', () => {
    if (document.getElementById('screen-register')?.hidden === false) {
      applyIntentCopy();
      if (IS_SIGNIN && authMode === 'password') applySignInMode();
      else paintAuthStep();
      paintElsewhere();
    }
  });

  // Expired/corrupt tokens are dropped BEFORE deciding which screen to show —
  // never let a dead session masquerade as signed-in (resume re-mints silently).
  if (!tokenFresh()) {
    // A dead token still says this device HAD an account: authgate.js sends a
    // first launch to sign-up and everyone else to sign-in (ONB-05), so keep
    // that answer once the token itself is gone.
    try { if (localStorage.getItem('hawkeye_token')) localStorage.setItem('hawkeye_had_account', '1'); } catch { /* a courtesy */ }
    localStorage.removeItem('hawkeye_token');
    // PAINT FIRST, resume in the background.
    //
    // This used to `await` tryResume() before showing anything, capped at 6s.
    // tryResume() ALWAYS goes to the network — it generates keys and POSTs to
    // /api/observers/resume even on a fresh install that has nothing to resume —
    // so every signed-out launch sat on a blank page for as long as that request
    // took, and for the full 6s whenever the link was slow or the API was down.
    // On the Capacitor shell, where every asset is already local, that wait was
    // the entire startup delay.
    //
    // The register pane is what a signed-out visitor needs regardless, so it goes
    // up immediately; a resume that lands afterwards still redirects below. The
    // cost is a brief glimpse of the form for the narrow case of an EXPIRED token
    // that then resumes — and those users were staring at a blank screen before.
    paintRegister();
    await Promise.race([tryResume().catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  }
  // A proof that landed while the resume was out (a resumed code typed fast)
  // has its own next step — the password — and must not be walked past.
  if (proof) return;
  if (localStorage.getItem('hawkeye_token')) {
    // Signed in, but the password step was interrupted (a reload, the app
    // closed): that step first, not the app (ONB-03, ONB-15).
    if (resumePasswordStep()) return;
    // Already registered — honour the CTA intent instead of re-verifying.
    if (NEXT_DEST) location.href = NEXT_DEST;
    else if (PREFILL) applyPrefill();
    else if (INTENT_DEST[AUTH_INTENT]) location.href = INTENT_DEST[AUTH_INTENT];
    // Following "Sign in" while already signed in means "take me to my account",
    // not "start a report" — send them to the dashboard.
    else if (IS_SIGNIN) location.href = 'index.html';
    else enterReportFlow();
  } else {
    // Idempotent — already painted above on the !tokenFresh path; this covers a
    // fresh-token check that then found no token.
    paintRegister();
  }
})();

// ---------- Telegram Mini App: OTP-free sign-in via verified contact share ----------
// Inside Telegram, the phone number comes from Telegram itself (signed with the
// bot token) — no SMS. Falls back to the OTP form on any failure.
function armTelegramLogin() {
  const tg = window.HawkeyeTG;
  if (!tg || !tg.initData || $('btn-tg-login')) return;
  const label = document.querySelector('label[for="auth-input"]');
  if (!label) return;
  const btn = document.createElement('button');
  btn.id = 'btn-tg-login';
  btn.type = 'button';
  btn.textContent = T('observe.continue-with-telegram-no-code-needed', '✈️ Continue with Telegram — no code needed');
  btn.style.cssText = 'background:#2aabee;box-shadow:0 4px 14px rgba(42,171,238,.35);margin:0 0 4px';
  const or = document.createElement('p');
  or.className = 'hint';
  or.style.cssText = 'text-align:center;margin:8px 0 2px';
  or.textContent = T('observe.or-sign-in-with-sms', '— or sign in with SMS —');
  label.parentNode.insertBefore(btn, label);
  label.parentNode.insertBefore(or, label);
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = T('observe.waiting-for-telegram', 'Waiting for Telegram…');
    try {
      const pair = await ensureKeys();
      const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
      const contact = await new Promise((resolve) => {
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        try { tg.requestContact((ok, resp) => finish(ok ? (resp || true) : null)); }
        catch { finish(null); }
        setTimeout(() => finish(null), 30000);
      });
      if (!contact) throw new Error('cancelled');
      const contactResponse = typeof contact === 'string' ? contact : (contact.response || null);
      const { status, body } = await api('/api/observers/telegram-verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ initData: tg.initData, contactResponse, publicKeyJwk }),
      });
      if (status !== 200) throw new Error(body.error || 'failed');
      localStorage.setItem('hawkeye_token', body.token);
      clearSignedOutElsewhere();
  // Register for push NOW. initPush ran once at launch and never again,
  // so signing in afterwards left this install permanently unregistered —
  // no token, no server row, and nothing anywhere said so.
  try { window.HAWKEYE && window.HAWKEYE.initPush && window.HAWKEYE.initPush().catch(() => {}); } catch {}
      // Passed through for when /telegram-verify reports isNew; today it does
      // not, so a Telegram sign-up keeps the old routing.
      afterVerified(body.isNew === true || body.needsUnit === true);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = T('observe.continue-with-telegram-no-code-needed', '✈️ Continue with Telegram — no code needed');
      hkAlert(T('observe.telegram-sign-in-failed', 'Telegram sign-in did not complete — you can use the SMS option below.'));
    }
  };
}
if (window.HawkeyeTG) armTelegramLogin();
document.addEventListener('hawkeye-tg-ready', armTelegramLogin);

// NOTE: the location keeper is NOT started here. Starting it at page load meant
// a GPS permission prompt on the SIGN-IN screen, before the observer had any
// reason to grant it — and a prompt with no context is a prompt that gets
// denied. It starts in enterReportFlow() instead, which is the first moment a
// fix is actually needed and the first moment the ask makes sense.

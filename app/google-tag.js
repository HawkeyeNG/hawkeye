/*
 * google-tag.js — Google's tag, on the two pages our Google Search ads open
 * (the home page and stay.html) and NOWHERE ELSE.
 *
 * WHY IT EXISTS. Google Ad Grants marked the campaign "Misconfigured: your
 * website is missing a Google tag" and showed the ads once in a month. The tag
 * tells Google the pages an ad leads to are real and reachable. Sign-ups are
 * still counted by our own server (backend routes/ads.js), not by this.
 *
 * WHAT IT MAY NOT DO — the privacy page promises each of these:
 *   - no cookies, nothing stored: every consent type is denied BEFORE the tag
 *     loads, and never granted;
 *   - no advertising profile: personalisation signals off;
 *   - no look at what is on the page: automatic e-mail / phone / name matching
 *     off here (and in the tag's own settings);
 *   - no page address beyond the path: ?ref= codes and the like stay here;
 *   - never in the apps, never in Telegram, never for a signed-in observer.
 *
 * The other half of the fence is the server: only '/' and '/stay.html' are
 * served a Content-Security-Policy that lets Google's hosts load at all
 * (backend services/security.js), so adding this file to another page does
 * nothing. tests/google_tag_test.mjs holds both halves.
 *
 * AFTER THE PAGE IS DONE: ~157 KB that no visitor is waiting for, so it loads
 * once the page has finished and the browser is idle.
 */
(function () {
  'use strict';
  var ID = 'AW-18568686099';
  var HOSTS = /^(www\.)?hawkeye\.com\.ng$/;
  var PAGES = /^\/((index|stay)(\.html)?)?$/;

  function allowed() {
    if (!HOSTS.test(location.hostname) || !PAGES.test(location.pathname)) return false;
    if (window.top !== window.self) return false;
    var C = window.Capacitor;
    if (C && C.isNativePlatform && C.isNativePlatform()) return false;
    // Hawkeye added to a home screen is an app to the person holding it.
    if (navigator.standalone || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)) return false;
    if (/tgWebApp/.test(location.hash)) return false;
    var T = window.Telegram && window.Telegram.WebApp;
    if (T && T.initData) return false;
    // No storage to ask means no way to know: stay out.
    try { return !localStorage.getItem('hawkeye_token'); } catch (e) { return false; }
  }

  function load() {
    if (!allowed() || window.gtag) return;
    var page = location.origin + location.pathname;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    // ORDER MATTERS: Google ignores consent defaults that arrive after config.
    window.gtag('consent', 'default', {
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      analytics_storage: 'denied',
      functionality_storage: 'denied',
      personalization_storage: 'denied',
    });
    window.gtag('set', 'ads_data_redaction', true);
    window.gtag('set', 'allow_ad_personalization_signals', false);
    window.gtag('set', { page_location: page, page_referrer: location.origin + '/' });
    window.gtag('js', new Date());
    window.gtag('config', ID, {
      page_location: page,
      page_referrer: location.origin + '/',
      conversion_linker: false,
      allow_enhanced_conversions: false,
      allow_ad_personalization_signals: false,
    });
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + ID;
    document.head.appendChild(s);
  }

  function whenIdle() {
    if (window.requestIdleCallback) window.requestIdleCallback(load, { timeout: 4000 });
    else setTimeout(load, 1500);
  }
  if (document.readyState === 'complete') whenIdle();
  else window.addEventListener('load', whenIdle);
})();

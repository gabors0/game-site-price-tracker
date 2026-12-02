// ==UserScript==
// @name         Eldorado.gg Price Tracker
// @namespace    https://github.com/local/eldorado-price-tracker
// @version      2.0.0
// @description  Records offer prices you see on Eldorado.gg, G2G and FunPay and graphs how they fluctuate. Optional auto-polling of starred listings while one of those sites is open, and optional sync with your own price-tracker server.
// @match        https://www.eldorado.gg/*
// @match        https://eldorado.gg/*
// @match        https://www.g2g.com/*
// @match        https://funpay.com/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_notification
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      *
// @noframes
// ==/UserScript==

/*
 * HOW IT WORKS (the name says Eldorado for historical reasons: renaming a userscript makes your
 * manager install it as a new script and lose the recorded data)
 * - Eldorado: its pages load offers from internal JSON endpoints
 *   (/api/predefinedOffers/augmentedGame/...); the script listens to those responses.
 * - G2G: product pages (/categories/<x>/offer/group?fa=...) load offers from
 *   sls.g2g.com/v3/offer/search; the script listens and also asks for the cheapest-first list.
 * - FunPay: a category page (/lots/<id>/) holds every offer in its HTML and filters them in the
 *   browser. The script reads the filters you picked in FunPay's own dropdowns and records the
 *   matching offers (again whenever you change a filter). Pick at least one filter: the whole
 *   category mixes every amount, so its "cheapest" would mean nothing.
 * - Every snapshot stores: cheapest price, avg of cheapest 5, median, offer count.
 * - Each distinct listing = one "series". Star a series to have it re-fetched every N minutes
 *   while a tab of any of these sites is open (tabs coordinate, so no double polling).
 * - Data lives in your userscript manager's storage. Export/import JSON or CSV from the panel.
 * - Optional, off by default: Server sync points the script at a price-tracker server you run
 *   (server.py in this repo) with its ADMIN_TOKEN. Opening a listing page your server tracks then
 *   asks the server to refresh it; the server fetches the prices itself. Nothing is sent until
 *   you set it up (that's what @connect * is for: your userscript manager asks before the first
 *   request to a new server).
 *
 * Caveat: stats come from page 1 of whatever sort the page used. Eldorado's default sort
 * is cheapest first, so "min" is the real floor unless you re-sorted the listing.
 */

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const SITE = /(^|\.)g2g\.com$/i.test(location.hostname) ? 'g2g' : /(^|\.)funpay\.com$/i.test(location.hostname) ? 'funpay' : 'eldorado';
  const SITE_NAME = { eldorado: 'Eldorado', g2g: 'G2G', funpay: 'FunPay' };
  const siteOfUrl = (url) => { try { const h = new URL(url, location.href).hostname; return /g2g\.com$/i.test(h) ? 'g2g' : /funpay\.com$/i.test(h) ? 'funpay' : /eldorado\.gg$/i.test(h) ? 'eldorado' : null; } catch { return null; } };
  const LOG = (...a) => console.debug('[EPT]', ...a);

  // ---------- settings ----------
  const DEFAULTS = {
    passiveMinGapSec: 60,     // ignore repeat captures of the same series within this gap
    pollMinutes: 15,          // auto-poll interval for starred series
    maxPointsPerSeries: 50000,
    statsTopN: 5,
  };
  const settings = Object.assign({}, DEFAULTS, GM_getValue('settings', {}));
  settings.pollMinutes = Math.max(10, settings.pollMinutes); // polls run with your Eldorado login; keep them gentle
  const saveSettings = () => GM_setValue('settings', settings);

  // ---------- storage ----------
  // index: { [id]: { id, label, apiUrl, pagePath, created, watched, alertBelow, currency, last } }
  const getIndex = () => GM_getValue('index', {});
  const setIndex = (idx) => GM_setValue('index', idx);
  const getPoints = (id) => GM_getValue('pts:' + id, []);
  const setPoints = (id, pts) => GM_setValue('pts:' + id, pts);

  function hash(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h.toString(36);
  }

  // ---------- URL normalisation ----------
  // Params that don't change *which* listing it is (paging, ranking flags, cache busters)
  const IGNORED_PARAMS = new Set(['pageindex', 'pagesize', 'page', 'take', 'skip', '_', 't', 'ts', 'cachebuster',
    'usenewtopupscores', 'usenewcurrencyscores']);
  // Top-up pages split one listing across /topOffer + /remainingOffers; treat them as one series
  const SPLIT_ENDPOINT = /\/(topOffer|remainingOffers|offers)$/i;
  // G2G: which listing = seo_term + filter_attr + region_id (+ currency, so prices don't mix)
  const G2G_KEEP = new Set(['seo_term', 'filter_attr', 'region_id', 'currency']);
  function normaliseApiUrl(raw, keepEndpoint) {
    let u;
    try { u = new URL(raw, location.origin); } catch { return null; }
    if (/(^|\.)g2g\.com$/i.test(u.hostname)) {
      const params = [...u.searchParams.entries()].filter(([k]) => G2G_KEEP.has(k)).sort((a, b) => a[0].localeCompare(b[0]));
      return u.origin + u.pathname + '?' + new URLSearchParams(params);
    }
    if (!/eldorado\.gg$/i.test(u.hostname)) return null;
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !IGNORED_PARAMS.has(k.toLowerCase()))
      .sort((a, b) => (a[0] + '=' + a[1]).localeCompare(b[0] + '=' + b[1]));
    const qs = new URLSearchParams(params).toString();
    const path = keepEndpoint ? u.pathname : u.pathname.replace(SPLIT_ENDPOINT, '/offers');
    return u.origin + path + (qs ? '?' + qs : '');
  }
  // The site shows only ~6 "other offers" on top-up pages, ranked by a score, not by price.
  // We always look at up to WIDE_PAGE of them so the cheapest one isn't missed.
  const WIDE_PAGE = 50;
  // Raw URL to re-fetch for polling: page 1, original params
  function pollUrlOf(raw) {
    const u = new URL(raw, location.origin);
    for (const k of [...u.searchParams.keys()]) if (/^page(index)?$/i.test(k)) u.searchParams.set(k, '1');
    if (/\/remainingOffers$/i.test(u.pathname)) u.searchParams.set('pageSize', String(WIDE_PAGE));
    if (/g2g\.com$/i.test(u.hostname)) { u.searchParams.set('sort', 'lowest_price'); u.searchParams.set('page_size', '20'); u.searchParams.delete('page'); }
    return u.href;
  }
  function pageIndexOf(raw) {
    try {
      const u = new URL(raw, location.origin);
      for (const [k, v] of u.searchParams) if (k.toLowerCase() === 'pageindex' || k.toLowerCase() === 'page') return Number(v);
    } catch {}
    return 1;
  }
  // Eldorado: /api/...offers... ; G2G: the product page's search (group=0 with a filter), not category grids
  const isG2GSearch = (url) => /sls\.g2g\.com\/v3\/offer\/search\?/i.test(url) && /[?&]filter_attr=/.test(url) && !/[?&]group=1/.test(url);
  const looksLikeOffersUrl = (url) => isG2GSearch(url) || (SITE === 'eldorado' && /\/api\//i.test(url) && /offers/i.test(url));

  // ---------- offer extraction (defensive: shapes differ per category) ----------
  function money(v) {
    if (v == null) return null;
    if (typeof v === 'number') return { amount: v, currency: null };
    if (typeof v === 'object' && typeof v.amount === 'number') return { amount: v.amount, currency: v.currency || null };
    return null;
  }

  // What makes this listing specific: "2400 V-Bucks", "EU · Area 52 · Horde", ...
  function variantPartsOf(offer) {
    const parts = [];
    for (const tev of offer.tradeEnvironmentValues || []) if (tev && tev.value) parts.push(String(tev.value));
    for (const a of offer.attributes || []) for (const v of (a && a.values) || []) if (v && v.name) parts.push(String(v.name));
    return parts;
  }
  // Keep only parts shared by every offer (a filter the whole listing has), in order
  function commonVariant(offers) {
    if (!offers.length) return '';
    let common = offers[0].variant || [];
    for (const o of offers.slice(1)) common = common.filter((p) => (o.variant || []).includes(p));
    return [...new Set(common)].join(' · ');
  }
  // Fallback when offers carry no attributes: filter params from the API URL itself
  const NON_VARIANT_PARAMS = /^(gameid|category|pageindex|pagesize|page|sort.*|usenew.*|locale|_|t|ts)$/i;
  function variantFromUrl(raw) {
    try {
      return [...new URL(raw, location.origin).searchParams].filter(([k]) => !NON_VARIANT_PARAMS.test(k)).map(([, v]) => v).join(' · ');
    } catch { return ''; }
  }
  function unitLabel(unit) {
    const g = /^\s*([KMB])\s+\S/.exec(unit || ''); // G2G: "K Gold" = price per 1,000
    if (g) return 'per 1' + g[1];
    const m = /^Unit(\d+)$/i.exec(unit || '');
    if (!m || m[1] === '1') return '';
    const n = Number(m[1]);
    return 'per ' + (n >= 1e9 ? n / 1e9 + 'B' : n >= 1e6 ? n / 1e6 + 'M' : n >= 1e3 ? n / 1e3 + 'K' : n);
  }

  function extractOffers(json) {
    const found = new Map();
    const seen = new WeakSet();
    (function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }

      // Typical shape: { offer: {...}, user: {...} }  or the offer object itself
      const offer = node.offer && typeof node.offer === 'object' ? node.offer : node;
      const native = money(offer.pricePerUnitWithDiscount) || money(offer.pricePerUnit) || money(offer.price);
      const usd = money(offer.pricePerUnitInUSD) || money(offer.priceInUSD);
      if (native || usd) {
        const id = offer.id || offer.offerId || JSON.stringify([native, usd, offer.quantity]);
        if (!found.has(id)) {
          found.set(id, {
            id,
            price: native ? native.amount : usd.amount,
            currency: native ? native.currency : (usd ? 'USD' : null),
            usd: usd ? usd.amount : null,
            qty: typeof offer.quantity === 'number' ? offer.quantity : null,
            seller: (node.user && (node.user.username || node.user.userName)) || null,
            variant: variantPartsOf(offer),
            unit: offer.unitSystem || null,
          });
        }
        return; // don't descend into an offer we've already taken
      }
      for (const k in node) walk(node[k], depth + 1);
    })(json, 0);
    return [...found.values()].filter((o) => Number.isFinite(o.price) && o.price > 0);
  }

  function extractG2G(json) {
    return (((json || {}).payload || {}).results || []).filter((r) => r.converted_unit_price > 0).map((r) => ({
      id: r.offer_id || r.seller_id + ':' + r.converted_unit_price,
      price: r.converted_unit_price, currency: r.display_currency || null,
      usd: r.unit_price_in_usd > 0 ? r.unit_price_in_usd : null,
      qty: typeof r.available_qty === 'number' ? r.available_qty : null,
      seller: r.username || null, variant: r.title ? [r.title] : [], unit: r.unit_name || null,
    }));
  }

  function computeStats(offers, topN) {
    const byPrice = [...offers].sort((a, b) => a.price - b.price);
    const prices = byPrice.map((o) => o.price);
    const usd = [...offers].map((o) => o.usd).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
    const mean = (arr) => arr.reduce((s, x) => s + x, 0) / arr.length;
    const median = (arr) => { const m = arr.length >> 1; return arr.length % 2 ? arr[m] : (arr[m - 1] + arr[m]) / 2; };
    const n = Math.min(topN, prices.length);
    const qtys = offers.map((o) => o.qty).filter((x) => Number.isFinite(x));
    return {
      t: Date.now(),
      min: prices[0],
      avgTop: mean(prices.slice(0, n)),
      med: median(prices),
      max: prices[prices.length - 1],
      minUsd: usd.length ? usd[0] : null,
      count: prices.length,
      qty: qtys.length ? qtys.reduce((s, x) => s + x, 0) : null,
      cheapestSeller: byPrice[0].seller,
    };
  }

  // ---------- recording ----------
  const listeners = new Set();
  const captureLog = []; // recent captures for the debug view

  // Base name from the page heading. NOT document.title: Eldorado doesn't update it when you
  // switch variants (the 2400 V-Bucks page keeps saying "4500 V-Bucks" in the tab title).
  function guessLabel(site, rawUrl) {
    if (site === 'g2g') { // "fn-top-up" -> "Fn Top Up"; the product itself comes from the offers' title
      const seo = (/[?&]seo_term=([^&]+)/.exec(rawUrl || '') || [])[1] || (/\/categories\/([^/]+)/.exec(location.pathname) || [])[1] || 'G2G';
      return decodeURIComponent(seo).replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    }
    if (site === 'funpay') return (document.title.split(/\s+-\s+|\s+\/\s+/)[0] || 'FunPay').trim();
    const h1 = document.querySelector('h1');
    let t = (h1 && h1.textContent.trim()) || document.title.replace(/\s*[|-].*$/, '').trim() || location.pathname;
    return t.replace(/^buy\s+/i, '').replace(/\s+(cheap|for sale)$/i, '').trim();
  }
  // Name shown in the UI: user's rename wins, else "<page> — <variant> (<unit>)"
  function displayName(m) {
    if (m.customLabel) return m.customLabel;
    let s = (m.label || '').replace(/^buy\s+/i, '').replace(/\s+(cheap|for sale)$/i, '');
    if (m.variant && !s.toLowerCase().includes(m.variant.toLowerCase())) s += ' — ' + m.variant;
    if (m.unit) s += ' (' + m.unit + ')';
    return s;
  }

  // Responses for one listing can arrive in pieces (topOffer + remainingOffers):
  // collect them for a moment, then record one merged snapshot.
  const pending = new Map();
  const skipUrls = new Set(); // our own lookup requests, never recorded
  function record(rawUrl, json, source) {
    if (pageIndexOf(rawUrl) > 1) return; // only first page = cheapest offers
    try { if (skipUrls.has(new URL(rawUrl, location.origin).href)) return; } catch {}
    const key = normaliseApiUrl(rawUrl);
    if (!key) return;
    const site = siteOfUrl(rawUrl) || SITE;
    const offers = site === 'g2g' ? extractG2G(json) : extractOffers(json);
    captureLog.unshift({ t: Date.now(), url: normaliseApiUrl(rawUrl, true), n: offers.length, source });
    captureLog.length = Math.min(captureLog.length, 30);
    if (offers.length === 0) return;

    let p = pending.get(key);
    if (!p) { p = { offers: new Map(), endpoints: {}, source, rawUrl, site }; pending.set(key, p); }
    offers.forEach((o) => p.offers.set(o.id, o));
    p.endpoints[normaliseApiUrl(rawUrl, true)] = pollUrlOf(rawUrl);
    if (source === 'poll') p.source = 'poll';
    const wide = pollUrlOf(rawUrl);
    // Eldorado top-ups show ~6 offers ranked by score, G2G sorts by "recommended": also fetch the cheapest-first list
    if ((/\/remainingOffers\?/i.test(wide) || site === 'g2g') && wide !== new URL(rawUrl, location.origin).href && !p.widened) {
      p.widened = true;
      getJson(wide).then((j) => record(wide, j, source)).catch(() => {});
    }
    clearTimeout(p.timer);
    p.timer = setTimeout(() => { pending.delete(key); commit(key, p); }, 1500);
  }

  const pageUrlNow = () => location.origin + location.pathname + location.search;
  function commit(key, p) {
    const offers = [...p.offers.values()];
    const id = hash(key);
    const idx = getIndex();
    const isPoll = p.source === 'poll';
    let meta = idx[id];
    if (!meta) {
      meta = idx[id] = {
        id, apiUrl: key, site: p.site || SITE, label: guessLabel(p.site || SITE, p.rawUrl), pagePath: location.pathname + location.search,
        pageUrl: pageUrlNow(), created: Date.now(), watched: false, alertBelow: null, currency: null, last: null,
      };
    } else if (!isPoll && meta.last && Date.now() - meta.last < settings.passiveMinGapSec * 1000) {
      meta.endpoints = Object.assign({}, meta.endpoints, p.endpoints); // still learn endpoints
      setIndex(idx);
      return; // throttled
    }
    const stats = computeStats(offers, settings.statsTopN);
    meta.currency = offers[0].currency || meta.currency;
    meta.variant = p.variant || commonVariant(offers) || (p.site === 'g2g' ? '' : variantFromUrl(p.rawUrl)) || meta.variant || '';
    if (p.fpFilters) meta.fpFilters = p.fpFilters;
    meta.unit = unitLabel(offers[0].unit) || meta.unit || '';
    meta.endpoints = Object.assign({}, meta.endpoints, p.endpoints);
    if (!isPoll) {
      meta.pagePath = location.pathname + location.search;
      meta.pageUrl = pageUrlNow();
      const pm = GM_getValue('pageMap', {}); // remember page -> API for hard reloads
      pm[pageKey()] = meta.endpoints;
      GM_setValue('pageMap', pm);
    }
    meta.last = stats.t;
    setIndex(idx);

    const pts = getPoints(id);
    pts.push(stats);
    if (pts.length > settings.maxPointsPerSeries) pts.splice(0, pts.length - settings.maxPointsPerSeries);
    setPoints(id, pts);
    LOG('recorded', displayName(meta), stats, 'via', p.source);

    if (meta.alertBelow != null && stats.min <= meta.alertBelow && typeof GM_notification === 'function') {
      GM_notification({
        title: 'Eldorado price alert',
        text: `${displayName(meta)}: ${fmt(stats.min)} ${meta.currency || ''} (≤ ${meta.alertBelow})`,
        timeout: 15000,
        onclick: () => window.open(pageUrlOf(meta), '_blank'),
      });
    }
    listeners.forEach((fn) => { try { fn(id); } catch (e) { console.error(e); } });
  }

  // Old (Eldorado-only) series stored just the path
  const pageUrlOf = (m) => m.pageUrl || 'https://www.eldorado.gg' + (m.pagePath || '/');

  // ---------- network hooks (installed at document-start) ----------
  try {
    const origFetch = W.fetch;
    if (origFetch) {
      W.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const p = origFetch.apply(this, arguments);
        if (looksLikeOffersUrl(url)) {
          p.then((res) => res.clone().json().then((j) => record(url, j, 'fetch')).catch(() => {})).catch(() => {});
        }
        return p;
      };
    }
    const XHR = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
    if (XHR) {
      const origOpen = XHR.open;
      const origSend = XHR.send;
      XHR.open = function (method, url) { this.__eptUrl = String(url); return origOpen.apply(this, arguments); };
      XHR.send = function () {
        const url = this.__eptUrl || '';
        if (looksLikeOffersUrl(url)) {
          this.addEventListener('load', () => {
            try {
              let body = this.response;
              if (this.responseType === '' || this.responseType === 'text') body = JSON.parse(this.responseText);
              if (body && typeof body === 'object') record(this.responseURL || url, body, 'xhr');
            } catch {}
          });
        }
        return origSend.apply(this, arguments);
      };
    }
  } catch (e) { console.error('[EPT] hook failed', e); }

  // ---------- hard page loads ----------
  // Eldorado renders the first view on the server and its ng-state holds NO offer data, so a
  // fresh load / refresh / bookmark makes no offers API call. In that case we ask the API
  // ourselves: first via a remembered page->API mapping, else built from the page URL.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pageKey = () => location.pathname + location.search;
  let lastCaptureAt = 0;
  const _unshift = captureLog.unshift.bind(captureLog);
  captureLog.unshift = (e) => { if (e.n > 0) lastCaptureAt = Date.now(); return _unshift(e); };

  // Same-site requests go through the page's own fetch; other sites (polling a G2G listing from an
  // Eldorado tab, or G2G's API host from www.g2g.com) through the userscript manager.
  function getText(url, accept) {
    const abs = new URL(url, location.href);
    if (abs.origin === location.origin) {
      return fetch(abs.href, { credentials: 'include', headers: { Accept: accept } })
        .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.text(); });
    }
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: 'GET', url: abs.href, headers: { Accept: accept }, timeout: 60000,
      onload: (r) => (r.status >= 200 && r.status < 300 ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status))),
      onerror: () => reject(new Error('network error')), ontimeout: () => reject(new Error('timeout')),
    }));
  }
  const getJson = (url) => getText(url, 'application/json').then((t) => JSON.parse(t));

  async function guessEndpoints() {
    const api = location.origin + '/api/predefinedOffers/augmentedGame/';
    const sp = new URLSearchParams(location.search);
    let m;
    if ((m = /\/g\/(\d+)(?:-|$)/.exec(location.pathname))) {
      // Currency: ?te_v0=EU&te_v1=Area 52&te_v2=Horde -> tradeEnvironmentValue0..2
      const q = new URLSearchParams({ gameId: m[1], category: 'Currency' });
      for (let i = 0; i < 6; i++) if (sp.get('te_v' + i)) q.set('tradeEnvironmentValue' + i, sp.get('te_v' + i));
      q.set('pageIndex', '1'); q.set('pageSize', '150'); q.set('useNewCurrencyScores', 'true');
      return [api + 'offers?' + q];
    }
    if ((m = /\/t\/(\d+)(?:[-/?]|$)/.exec(location.pathname + '?'))) {
      // Top-up: ?attribute_value_id=2400vbucks -> <attributeId>=2400vbucks (attribute id learned from a probe)
      const q = new URLSearchParams({ gameId: m[1], category: 'TopUp' });
      const valueId = sp.get('attribute_value_id');
      if (valueId) {
        const probeUrl = api + 'remainingOffers?' + q + '&pageIndex=1&pageSize=1&useNewTopUpScores=true';
        skipUrls.add(probeUrl);
        const probe = await getJson(probeUrl);
        const attrs = (probe.results && probe.results[0] && probe.results[0].offer.attributes) || [];
        const attr = attrs.find((a) => a.values && a.values.length) || attrs[0];
        if (!attr) return [];
        q.set(attr.id, valueId);
      }
      q.set('useNewTopUpScores', 'true');
      return [api + 'topOffer?' + q + '&pageSize=1', api + 'remainingOffers?' + q + '&pageIndex=1&pageSize=' + WIDE_PAGE];
    }
    return [];
  }

  async function captureCurrentPage() {
    if (SITE === 'funpay') return scheduleFunpay(1500);
    if (SITE !== 'eldorado') return; // G2G loads its offers client-side, the hooks catch them
    const navAt = Date.now();
    await sleep(3000);
    if (lastCaptureAt >= navAt - 2000) return; // the page's own requests already got it
    try {
      const learned = GM_getValue('pageMap', {})[pageKey()];
      const urls = learned ? Object.values(learned) : await guessEndpoints();
      for (const u of urls) record(u, await getJson(u), 'load');
    } catch (e) { LOG('page capture failed', e); }
  }

  // ---------- FunPay ----------
  // A /lots/<id>/ page holds every offer of the category as <a class="tc-item" data-server data-f-...>
  // rows, price in .tc-price[data-s]. FunPay's filters only hide rows, so we read the filter values
  // from its form and apply them ourselves (same rules as the server).
  const isFunpayLots = () => SITE === 'funpay' && /^\/(?:[a-z]{2}\/)?lots\/\d+\/?$/.test(location.pathname);
  const funpayPage = (path) => 'https://funpay.com/en/lots/' + (/lots\/(\d+)/.exec(path) || [])[1] + '/';

  function funpayChosen() {
    const chosen = {}, labels = [];
    document.querySelectorAll('select[name="server"], .lot-field select.lot-field-input, .lot-field input.lot-field-input[name="f-quantity"]').forEach((el) => {
      if (!el.name || !el.value || el.closest('.lot-field.hidden')) return;
      chosen[el.name] = el.value;
      if (el.tagName === 'SELECT') labels.push(el.selectedOptions[0] ? el.selectedOptions[0].textContent.trim() : el.value);
      else labels.push(el.value);
    });
    return { chosen, labels };
  }

  function funpayRows(doc) {
    return [...doc.querySelectorAll('a.tc-item')].map((a) => {
      const pe = a.querySelector('.tc-price');
      if (!pe || !pe.dataset.s) return null;
      const unitText = (pe.querySelector('.unit') || pe).textContent;
      const currency = /€/.test(unitText) ? 'EUR' : /\$/.test(unitText) ? 'USD' : /₽/.test(unitText) ? 'RUB' : null;
      const sel = a.querySelector('.media-user-name');
      return { attrs: Object.fromEntries([...a.attributes].map((x) => [x.name, x.value])), price: parseFloat(pe.dataset.s), currency,
        seller: sel ? sel.textContent.trim() : null, id: a.getAttribute('href') || Math.random().toString(36) };
    }).filter((r) => r && r.price > 0);
  }

  function funpayMatch(row, chosen) {
    for (const [key, want] of Object.entries(chosen)) {
      if (!want) continue;
      const have = row.attrs['data-' + key];
      if (key === 'f-quantity') { // "different amount" offers keep the real number in f-quantity2
        if ((have != null && have.toLowerCase() === String(want).toLowerCase()) || row.attrs['data-f-quantity2'] === String(want)) continue;
        return false;
      }
      if (have == null || have.toLowerCase() !== String(want).toLowerCase()) return false;
    }
    return true;
  }

  const funpayKey = (page, chosen) => page + '#' + new URLSearchParams(Object.entries(chosen).filter(([, v]) => v).sort((a, b) => a[0].localeCompare(b[0])));

  function recordFunpay(page, chosen, variant, doc, source) {
    if (!Object.keys(chosen).some((k) => k.startsWith('f-'))) {
      captureLog.unshift({ t: Date.now(), url: page + ' (pick a FunPay filter to record)', n: 0, source });
      return;
    }
    const rows = funpayRows(doc).filter((r) => funpayMatch(r, chosen));
    const key = funpayKey(page, chosen);
    captureLog.unshift({ t: Date.now(), url: key, n: rows.length, source });
    if (!rows.length) return;
    const offers = rows.map((r) => ({ id: r.id, price: r.price, currency: r.currency, usd: null, qty: null, seller: r.seller, variant: [], unit: null }));
    commit(key, { offers: new Map(offers.map((o) => [o.id, o])), endpoints: { [page]: page }, source, rawUrl: key, site: 'funpay', variant, fpFilters: chosen });
  }

  let fpTimer = null;
  function scheduleFunpay(delay) {
    if (!isFunpayLots()) return;
    clearTimeout(fpTimer);
    fpTimer = setTimeout(() => {
      const { chosen, labels } = funpayChosen();
      recordFunpay(funpayPage(location.pathname), chosen, labels.join(' · '), document, 'page');
      syncPage(true);
    }, delay);
  }
  if (SITE === 'funpay') { // re-record when a FunPay filter changes (selects fire change, the amount buttons are clicks)
    document.addEventListener('change', (e) => { if (e.target.closest && e.target.closest('.showcase-filters, .lot-field, form')) scheduleFunpay(800); }, true);
    document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('.lot-field-radio-box')) scheduleFunpay(800); }, true);
  }

  async function pollFunpay(m) {
    const page = Object.values(m.endpoints || {})[0] || funpayPage(new URL(pageUrlOf(m)).pathname);
    const doc = new DOMParser().parseFromString(await getText(page, 'text/html'), 'text/html');
    recordFunpay(page, m.fpFilters || {}, m.variant, doc, 'poll');
  }

  // ---------- optional sync with your own price-tracker server ----------
  // Off until you enter a server address and its ADMIN_TOKEN (Server sync button). Not included in JSON exports.
  const getServer = () => GM_getValue('server', { url: '', token: '' });
  let serverState = null; // what the server said about the current page: { tracked, trackable, refreshed, listing } | { busy } | { error }
  let lastSync = { page: null, t: 0 };

  function serverCall(path, body) {
    const s = getServer();
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: 'POST', url: s.url + path, data: JSON.stringify(body), timeout: 60000,
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': s.token },
      onload: (r) => {
        let j = {};
        try { j = JSON.parse(r.responseText); } catch {}
        if (r.status >= 200 && r.status < 300) resolve(j); else reject(new Error(j.error || 'HTTP ' + r.status));
      },
      onerror: () => reject(new Error("can't reach the server")),
      ontimeout: () => reject(new Error('the server timed out')),
    }));
  }

  // Pages the server can track: Eldorado currency/top-up, G2G product, FunPay category (+ the chosen filters)
  function syncTarget() {
    if (SITE === 'eldorado' && /\/(g|t)\/\d+/.test(location.pathname)) return { url: location.href };
    if (SITE === 'g2g' && /^\/categories\/[^/]+\/offer\/group\/?$/.test(location.pathname) && /[?&]fa=/.test(location.search)) return { url: location.href };
    if (isFunpayLots()) {
      const { chosen } = funpayChosen();
      if (Object.keys(chosen).some((k) => k.startsWith('f-'))) return { url: location.href, filters: chosen };
    }
    return null;
  }

  async function syncPage(force) {
    const target = syncTarget();
    if (!getServer().url || !target) { serverState = null; return paintServer(); }
    const page = pageKey() + JSON.stringify(target.filters || {});
    if (!force && lastSync.page === page && Date.now() - lastSync.t < 60000) return;
    lastSync = { page, t: Date.now() };
    serverState = { busy: true }; paintServer();
    let res;
    try { res = await serverCall('/api/refresh-page', target); } catch (e) { res = { error: e.message }; }
    if (pageKey() + JSON.stringify((syncTarget() || {}).filters || {}) !== page) return; // navigated on meanwhile; that page's own sync paints
    serverState = res;
    paintServer();
  }

  async function trackOnServer() {
    serverState = { busy: true }; paintServer();
    try { await serverCall('/api/listings', syncTarget() || { url: location.href }); } catch (e) { serverState = { error: e.message }; return paintServer(); }
    syncPage(true);
  }

  function paintServer() {
    const el = root && root.querySelector('.srv');
    if (!el) return;
    const s = serverState;
    let html = '';
    if (s) {
      const name = esc(new URL(getServer().url).host);
      const l = s.listing;
      if (s.busy) html = `${name}: syncing…`;
      else if (s.error) html = `<span class="err">${name}: ${esc(s.error)}</span>`;
      else if (s.tracked) html = `<span title="${esc(l.name)}">${name}: ✓ ${s.refreshed ? 'refreshed' : 'tracked'} · ${l.last ? fmt(l.last.min) + ' ' + esc(l.currency) : 'no price yet'}</span>`;
      else if (s.trackable) html = `${name}: not tracked <button class="b" data-a="track">Track on my server</button>`;
    }
    el.innerHTML = html;
    el.hidden = !html;
  }

  function editServer() {
    const s = getServer();
    const url = prompt('Your own price-tracker server, e.g. https://prices.example.com (empty = sync off).\n' +
      'Only use a server you run: it is told which Eldorado, G2G and FunPay listing pages you open.', s.url);
    if (url === null) return;
    const clean = url.trim().replace(/\/+$/, '');
    if (clean && !/^https?:\/\/[^/?#\s]+$/i.test(clean)) return alert('Enter just the address, like https://prices.example.com');
    let token = '';
    if (clean) {
      const t = prompt(`The server's ADMIN_TOKEN${s.token ? ' (empty = keep the saved one)' : ''}:`, '');
      if (t === null) return;
      token = t.trim() || s.token;
      if (!token) return alert('Sync needs the token: the server only accepts it with ADMIN_TOKEN');
    }
    GM_setValue('server', { url: clean, token });
    syncPage(true);
  }

  // ---------- auto-poll for starred series ----------
  async function pollOnce() {
    const now = Date.now();
    const last = GM_getValue('lastPollAt', 0);
    if (now - last < settings.pollMinutes * 60000) return;
    GM_setValue('lastPollAt', now); // claim the slot so other tabs skip
    const watched = Object.values(getIndex()).filter((m) => m.watched);
    for (const m of watched) {
      if (m.site === 'funpay') {
        try { await pollFunpay(m); } catch (e) { LOG('poll failed', displayName(m), e); }
        await sleep(1500 + Math.random() * 1500);
        continue;
      }
      const urls = m.endpoints ? Object.values(m.endpoints) : [m.apiUrl];
      for (const u of urls) {
        try { record(u, await getJson(u), 'poll'); } catch (e) { LOG('poll failed', displayName(m), e); }
        await sleep(1500 + Math.random() * 1500); // be gentle
      }
    }
  }

  // ---------- helpers ----------
  function fmt(n) {
    if (n == null || !Number.isFinite(n)) return '–';
    const a = Math.abs(n);
    const d = a >= 100 ? 2 : a >= 1 ? 3 : a >= 0.01 ? 4 : 6;
    return n.toFixed(d).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  }
  const fmtTime = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---------- UI ----------
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    .fab { position: fixed; right: 18px; bottom: 18px; z-index: 2147483646; width: 46px; height: 46px; border-radius: 50%;
      border: 1px solid #3a3f4b; background: #171a21; color: #e8eaf0; font-size: 20px; cursor: pointer;
      box-shadow: 0 4px 16px rgba(0,0,0,.35); display: grid; place-items: center; }
    .fab:hover { background: #222632; }
    .fab .dot { position: absolute; top: 6px; right: 6px; width: 8px; height: 8px; border-radius: 50%; background: #4ade80; display: none; }
    .fab.flash .dot { display: block; }
    .panel { position: fixed; right: 18px; bottom: 74px; z-index: 2147483647; width: min(860px, calc(100vw - 36px));
      height: min(560px, calc(100vh - 100px)); background: #12141a; color: #e8eaf0; border: 1px solid #2c303b; border-radius: 12px;
      box-shadow: 0 12px 40px rgba(0,0,0,.5); display: none; grid-template-columns: 260px 1fr; overflow: hidden; font-size: 13px; }
    .panel.open { display: grid; }
    .side { border-right: 1px solid #2c303b; display: flex; flex-direction: column; min-height: 0; }
    .side h2 { margin: 0; padding: 12px 14px 8px; font-size: 14px; font-weight: 600; }
    .list { overflow: auto; flex: 1; }
    .item { padding: 9px 14px; cursor: pointer; border-top: 1px solid #1d2029; }
    .item:hover { background: #1a1d26; }
    .item.sel { background: #1f2430; }
    .item .lbl { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .item .sub { color: #8b91a1; font-size: 11.5px; margin-top: 2px; display: flex; gap: 8px; }
    .up { color: #f87171; } .down { color: #4ade80; }
    .foot { border-top: 1px solid #2c303b; padding: 8px 10px; display: flex; flex-wrap: wrap; gap: 6px; }
    .srv { border-top: 1px solid #2c303b; padding: 8px 12px; font-size: 12px; color: #8b91a1; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .srv[hidden] { display: none; } .srv .err { color: #f87171; }
    button.b { background: #1f2330; color: #e8eaf0; border: 1px solid #343949; border-radius: 6px; padding: 5px 9px; font-size: 12px; cursor: pointer; }
    button.b:hover { background: #2a2f3e; }
    button.b.on { background: #2b3a5c; border-color: #4a6aa8; }
    .main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
    .head { padding: 12px 14px 6px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .head .title { font-weight: 600; font-size: 14px; flex: 1; min-width: 200px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .kpis { display: flex; gap: 18px; padding: 2px 14px 6px; color: #8b91a1; font-size: 12px; flex-wrap: wrap; }
    .kpis b { color: #e8eaf0; font-size: 15px; font-weight: 600; display: block; }
    .chart { flex: 1; min-height: 0; position: relative; padding: 0 8px 4px; }
    svg { width: 100%; height: 100%; display: block; }
    .tip { position: absolute; pointer-events: none; background: #0b0d12; border: 1px solid #343949; border-radius: 6px; padding: 6px 8px;
      font-size: 12px; white-space: nowrap; display: none; }
    .bar { display: flex; gap: 6px; padding: 6px 14px 10px; flex-wrap: wrap; align-items: center; }
    .legend { display: flex; gap: 12px; color: #8b91a1; font-size: 12px; margin-left: auto; }
    .legend span::before { content: ""; display: inline-block; width: 10px; height: 3px; border-radius: 2px; margin-right: 5px; vertical-align: middle; background: var(--c); }
    .badge { display: inline-block; font-size: 10px; font-weight: 700; padding: 0 4px; border-radius: 3px; margin-right: 5px; vertical-align: 1px; }
    .badge.eldorado { background: #3b2f0a; color: #fbbf24; } .badge.g2g { background: #3a1414; color: #f87171; } .badge.funpay { background: #0f2d3a; color: #38bdf8; }
    .empty { color: #8b91a1; padding: 24px; line-height: 1.5; }
    .empty code { background: #1f2330; padding: 1px 5px; border-radius: 4px; }
    .log { font-family: ui-monospace, monospace; font-size: 11px; color: #8b91a1; padding: 0 14px 10px; max-height: 120px; overflow: auto; white-space: pre; }
  `;
  const COLORS = { min: '#60a5fa', avgTop: '#f59e0b', med: '#a78bfa' };
  const badge = (site) => `<span class="badge ${site || 'eldorado'}">${SITE_NAME[site || 'eldorado']}</span>`;

  let host, root, selected = null, range = 7 * 864e5, field = 'native';

  function buildUI() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'ept-root';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${CSS}</style>
      <button class="fab" title="Price tracker (Eldorado · G2G · FunPay)">📈<span class="dot"></span></button>
      <div class="panel">
        <div class="side">
          <h2>Tracked listings</h2>
          <div class="list"></div>
          <div class="srv" hidden></div>
          <div class="foot">
            <button class="b" data-a="exportJson">Export JSON</button>
            <button class="b" data-a="importJson">Import</button>
            <button class="b" data-a="settings">Settings</button>
            <button class="b" data-a="server">Server sync</button>
            <button class="b" data-a="debug">Debug</button>
          </div>
        </div>
        <div class="main"></div>
      </div>`;
    document.documentElement.appendChild(host);
    const fab = root.querySelector('.fab');
    const panel = root.querySelector('.panel');
    fab.onclick = () => { panel.classList.toggle('open'); if (panel.classList.contains('open')) render(); };
    root.querySelector('.foot').onclick = (e) => {
      const a = e.target.dataset && e.target.dataset.a;
      if (a === 'exportJson') exportJson();
      if (a === 'importJson') importJson();
      if (a === 'settings') editSettings();
      if (a === 'server') editServer();
      if (a === 'debug') { selected = '__debug'; render(); }
    };
    root.querySelector('.srv').onclick = (e) => { if (e.target.dataset && e.target.dataset.a === 'track') trackOnServer(); };
    paintServer();
    listeners.add((id) => {
      fab.classList.add('flash'); setTimeout(() => fab.classList.remove('flash'), 1500);
      if (panel.classList.contains('open')) render(id === selected);
    });
  }

  function changePct(pts) {
    if (pts.length < 2) return null;
    const last = pts[pts.length - 1];
    const dayAgo = last.t - 864e5;
    let ref = pts[0];
    for (const p of pts) { if (p.t <= dayAgo) ref = p; else break; }
    return ref.min ? ((last.min - ref.min) / ref.min) * 100 : null;
  }

  function render() {
    if (!root) return;
    const idx = getIndex();
    const items = Object.values(idx).sort((a, b) => (b.watched - a.watched) || (b.last - a.last));
    if (!selected || (!idx[selected] && selected !== '__debug')) selected = items[0] ? items[0].id : null;

    root.querySelector('.list').innerHTML = items.map((m) => {
      const pts = getPoints(m.id);
      const last = pts[pts.length - 1];
      const ch = changePct(pts);
      const chs = ch == null ? '' : `<span class="${ch > 0 ? 'up' : ch < 0 ? 'down' : ''}">${ch > 0 ? '+' : ''}${ch.toFixed(1)}% 24h</span>`;
      return `<div class="item ${m.id === selected ? 'sel' : ''}" data-id="${m.id}">
        <div class="lbl">${m.watched ? '★ ' : ''}${badge(m.site)}${esc(displayName(m))}</div>
        <div class="sub"><span>${last ? fmt(last.min) + ' ' + esc(m.currency || '') : '–'}</span>${chs}<span>${pts.length} pts</span></div>
      </div>`;
    }).join('') || '<div class="empty">Nothing yet. Open an Eldorado listing, a G2G product page, or a FunPay category with a filter picked, and it will appear here.</div>';
    root.querySelectorAll('.item').forEach((el) => { el.onclick = () => { selected = el.dataset.id; render(); }; });

    const main = root.querySelector('.main');
    if (selected === '__debug') return renderDebug(main);
    if (!selected) { main.innerHTML = `<div class="empty">Browse Eldorado, G2G or FunPay normally. Every listing page you open gets a price snapshot (at most one per ${settings.passiveMinGapSec}s per listing). On FunPay, pick at least one filter (e.g. the amount): the snapshot covers the offers matching your filters.<br><br>Star a listing to have it re-checked every <b>${settings.pollMinutes} min</b> while a tab of any of these sites stays open.</div>`; return; }
    renderSeries(main, idx[selected]);
  }

  function renderSeries(main, m) {
    const all = getPoints(m.id);
    const since = range === Infinity ? 0 : Date.now() - range;
    const pts = all.filter((p) => p.t >= since);
    const last = all[all.length - 1];
    const hasUsd = all.some((p) => p.minUsd != null) && m.currency && m.currency !== 'USD';
    const lo = pts.length ? Math.min(...pts.map((p) => p.min)) : null;
    const hi = pts.length ? Math.max(...pts.map((p) => p.min)) : null;

    main.innerHTML = `
      <div class="head">
        <div class="title" title="${esc(m.apiUrl)}">${badge(m.site)}${esc(displayName(m))}</div>
        <button class="b ${m.watched ? 'on' : ''}" data-a="watch">${m.watched ? '★ Watching' : '☆ Watch'}</button>
        <button class="b" data-a="alert">${m.alertBelow != null ? 'Alert ≤ ' + fmt(m.alertBelow) : 'Set alert'}</button>
        <button class="b" data-a="open">Open page</button>
        <button class="b" data-a="rename">Rename</button>
        <button class="b" data-a="csv">CSV</button>
        <button class="b" data-a="del">Delete</button>
      </div>
      <div class="kpis">
        <div><b>${last ? fmt(last.min) : '–'}</b>cheapest now (${esc(m.currency || '?')})</div>
        <div><b>${last ? fmt(last.avgTop) : '–'}</b>avg cheapest ${settings.statsTopN}</div>
        <div><b>${fmt(lo)} – ${fmt(hi)}</b>low – high in range</div>
        <div><b>${last ? last.count : '–'}</b>offers checked</div>
        <div><b>${last ? fmtTime(last.t) : '–'}</b>last snapshot</div>
      </div>
      <div class="chart"><div class="tip"></div></div>
      <div class="bar">
        ${[['24h', 864e5], ['7d', 7 * 864e5], ['30d', 30 * 864e5], ['All', Infinity]].map(([l, v]) =>
          `<button class="b ${range === v ? 'on' : ''}" data-r="${v}">${l}</button>`).join('')}
        ${hasUsd ? `<button class="b ${field === 'usd' ? 'on' : ''}" data-a="usd">USD (min only)</button>` : ''}
        <div class="legend">
          <span style="--c:${COLORS.min}">cheapest</span>
          ${field === 'native' ? `<span style="--c:${COLORS.avgTop}">avg top ${settings.statsTopN}</span><span style="--c:${COLORS.med}">median p1</span>` : ''}
        </div>
      </div>`;

    main.querySelectorAll('[data-r]').forEach((b) => { b.onclick = () => { range = Number(b.dataset.r); render(); }; });
    main.querySelector('.head').onclick = (e) => {
      const a = e.target.dataset && e.target.dataset.a;
      if (!a) return;
      const idx = getIndex(); const mm = idx[m.id];
      if (a === 'watch') { mm.watched = !mm.watched; setIndex(idx); if (mm.watched) GM_setValue('lastPollAt', 0); }
      if (a === 'alert') {
        const v = prompt(`Notify when cheapest price ≤ (${mm.currency || ''}). Empty = off.`, mm.alertBelow ?? '');
        if (v === null) return;
        mm.alertBelow = v.trim() === '' ? null : Number(v.replace(',', '.'));
        if (mm.alertBelow != null && !Number.isFinite(mm.alertBelow)) return alert('Not a number');
        setIndex(idx);
      }
      if (a === 'open') window.open(pageUrlOf(mm), '_blank');
      if (a === 'rename') { const v = prompt('Name (empty = automatic)', displayName(mm)); if (v !== null) { mm.customLabel = v.trim() || null; setIndex(idx); } }
      if (a === 'csv') exportCsv(mm);
      if (a === 'del') { if (!confirm(`Delete "${displayName(mm)}" and its ${getPoints(m.id).length} points?`)) return; delete idx[m.id]; setIndex(idx); GM_deleteValue('pts:' + m.id); selected = null; }
      render();
    };
    const usdBtn = main.querySelector('[data-a="usd"]');
    if (usdBtn) usdBtn.onclick = () => { field = field === 'usd' ? 'native' : 'usd'; render(); };

    drawChart(main.querySelector('.chart'), pts);
  }

  function drawChart(box, pts) {
    const tip = box.querySelector('.tip');
    const series = field === 'usd' ? [['minUsd', COLORS.min]] : [['min', COLORS.min], ['avgTop', COLORS.avgTop], ['med', COLORS.med]];
    const usable = pts.filter((p) => Number.isFinite(p[series[0][0]]));
    if (usable.length === 0) { box.insertAdjacentHTML('beforeend', '<div class="empty">No snapshots in this range.</div>'); return; }

    const W_ = box.clientWidth - 16 || 560, H_ = box.clientHeight - 4 || 300;
    const pad = { l: 58, r: 12, t: 10, b: 26 };
    const vals = usable.flatMap((p) => series.map(([k]) => p[k]).filter(Number.isFinite));
    let y0 = Math.min(...vals), y1 = Math.max(...vals);
    if (y0 === y1) { y0 *= 0.95; y1 *= 1.05; if (y0 === 0 && y1 === 0) y1 = 1; }
    const span = y1 - y0; y0 -= span * 0.06; y1 += span * 0.06;
    let t0 = usable[0].t, t1 = usable[usable.length - 1].t;
    if (t0 === t1) { t0 -= 36e5; t1 += 36e5; }
    const X = (t) => pad.l + ((t - t0) / (t1 - t0)) * (W_ - pad.l - pad.r);
    const Y = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * (H_ - pad.t - pad.b);

    const yTicks = 5, xTicks = Math.max(2, Math.min(6, Math.floor(W_ / 120)));
    let g = '';
    for (let i = 0; i <= yTicks; i++) {
      const v = y0 + (i / yTicks) * (y1 - y0), y = Y(v);
      g += `<line x1="${pad.l}" x2="${W_ - pad.r}" y1="${y}" y2="${y}" stroke="#232733"/>`;
      g += `<text x="${pad.l - 8}" y="${y + 4}" fill="#8b91a1" font-size="11" text-anchor="end">${fmt(v)}</text>`;
    }
    const multiDay = t1 - t0 > 2 * 864e5;
    for (let i = 0; i <= xTicks; i++) {
      const t = t0 + (i / xTicks) * (t1 - t0);
      const lbl = multiDay ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
        : new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      g += `<text x="${X(t)}" y="${H_ - 6}" fill="#8b91a1" font-size="11" text-anchor="middle">${lbl}</text>`;
    }
    // Break lines across gaps > 3x poll interval so "no data" isn't drawn as a flat line
    const gap = Math.max(settings.pollMinutes * 60000 * 3, 3 * 36e5);
    const paths = series.map(([k, c], i) => {
      let d = '', prev = null;
      for (const p of usable) {
        if (!Number.isFinite(p[k])) continue;
        d += (prev && p.t - prev.t <= gap ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(p[k]).toFixed(1);
        prev = p;
      }
      return `<path d="${d}" fill="none" stroke="${c}" stroke-width="${i === 0 ? 2 : 1.4}" stroke-linejoin="round" ${i ? 'opacity=".85"' : ''}/>`;
    }).join('');
    const dots = usable.length <= 60 ? usable.map((p) => `<circle cx="${X(p.t)}" cy="${Y(p[series[0][0]])}" r="2.5" fill="${COLORS.min}"/>`).join('') : '';

    box.insertAdjacentHTML('beforeend', `<svg viewBox="0 0 ${W_} ${H_}" preserveAspectRatio="none">${g}${paths}${dots}
      <line class="cross" y1="${pad.t}" y2="${H_ - pad.b}" stroke="#4b5263" stroke-dasharray="3 3" style="display:none"/></svg>`);
    const svg = box.querySelector('svg');
    const cross = svg.querySelector('.cross');
    svg.onmousemove = (e) => {
      const r = svg.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * W_;
      const t = t0 + ((x - pad.l) / (W_ - pad.l - pad.r)) * (t1 - t0);
      let best = usable[0];
      for (const p of usable) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
      const cx = X(best.t);
      cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.style.display = '';
      tip.style.display = 'block';
      tip.innerHTML = `<div style="color:#8b91a1">${fmtTime(best.t)}</div>` +
        (field === 'usd' ? `cheapest: <b>${fmt(best.minUsd)} USD</b>` :
          `cheapest: <b>${fmt(best.min)}</b>${best.cheapestSeller ? ' <span style="color:#8b91a1">(' + esc(best.cheapestSeller) + ')</span>' : ''}<br>avg top ${settings.statsTopN}: ${fmt(best.avgTop)}<br>median: ${fmt(best.med)}<br>offers: ${best.count}`);
      const px = (cx / W_) * r.width;
      tip.style.left = Math.min(px + 14, r.width - tip.offsetWidth) + 'px';
      tip.style.top = '8px';
    };
    svg.onmouseleave = () => { tip.style.display = 'none'; cross.style.display = 'none'; };
  }

  function renderDebug(main) {
    main.innerHTML = `<div class="head"><div class="title">Debug: recent captures in this tab (${SITE_NAME[SITE]})</div></div>
      <div class="empty" style="padding:6px 14px">If listings never show up, the site probably changed its API paths or page layout. Captures with <code>n=0</code> mean the URL matched but no prices were found in the JSON.<br>Poll interval: ${settings.pollMinutes} min · last poll: ${GM_getValue('lastPollAt', 0) ? fmtTime(GM_getValue('lastPollAt', 0)) : 'never'}</div>
      <div class="log">${captureLog.map((c) => `${new Date(c.t).toLocaleTimeString()}  ${c.source.padEnd(5)} n=${String(c.n).padEnd(4)} ${esc(c.url)}`).join('\n') || '(nothing captured in this tab yet; reload a listing page)'}</div>`;
  }

  function exportCsv(m) {
    const rows = [['time_iso', 'cheapest', 'avg_top' + settings.statsTopN, 'median_page1', 'max_page1', 'cheapest_usd', 'offers_page1', 'total_qty_page1', 'cheapest_seller']];
    for (const p of getPoints(m.id)) rows.push([new Date(p.t).toISOString(), p.min, p.avgTop, p.med, p.max, p.minUsd ?? '', p.count, p.qty ?? '', p.cheapestSeller ?? '']);
    const csv = rows.map((r) => r.map((v) => /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : v).join(',')).join('\n');
    download(`${m.site || 'eldorado'}-${displayName(m).replace(/[^\w-]+/g, '_').slice(0, 40)}.csv`, csv, 'text/csv');
  }

  function exportJson() {
    const idx = getIndex();
    const out = { version: 1, exported: new Date().toISOString(), settings, series: Object.values(idx).map((m) => ({ meta: m, points: getPoints(m.id) })) };
    download(`game-prices-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out), 'application/json');
  }

  function importJson() {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'application/json,.json';
    inp.onchange = async () => {
      try {
        const data = JSON.parse(await inp.files[0].text());
        const idx = getIndex();
        let added = 0;
        for (const { meta, points } of data.series || []) {
          if (!meta || !meta.id) continue;
          const merged = new Map(getPoints(meta.id).map((p) => [p.t, p]));
          for (const p of points || []) if (!merged.has(p.t)) { merged.set(p.t, p); added++; }
          setPoints(meta.id, [...merged.values()].sort((a, b) => a.t - b.t));
          idx[meta.id] = Object.assign({}, meta, idx[meta.id] || {}, { last: Math.max(meta.last || 0, (idx[meta.id] || {}).last || 0) });
        }
        setIndex(idx);
        alert(`Imported ${added} new points.`);
        render();
      } catch (e) { alert('Import failed: ' + e.message); }
    };
    inp.click();
  }

  function editSettings() {
    const v = prompt('Auto-poll interval for starred listings, in minutes (min 10). Polls use your logins on these sites, so keep this gentle:', settings.pollMinutes);
    if (v === null) return;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 10) return alert('Use a number ≥ 10');
    settings.pollMinutes = n;
    const g = prompt('Min seconds between passive snapshots of the same listing:', settings.passiveMinGapSec);
    if (g !== null && Number.isFinite(Number(g)) && Number(g) >= 0) settings.passiveMinGapSec = Number(g);
    saveSettings();
    render();
  }

  // ---------- migrate v1.0 data (split top-up endpoints, ranking params in the key) ----------
  function migrate() {
    if (GM_getValue('schema', 1) >= 2) return;
    const idx = getIndex();
    const groups = {};
    for (const m of Object.values(idx)) {
      const key = normaliseApiUrl(m.apiUrl);
      if (!key || key === m.apiUrl) continue;
      (groups[key] = groups[key] || []).push(m);
    }
    for (const [key, metas] of Object.entries(groups)) {
      const id = hash(key);
      const all = [...getPoints(id)];
      metas.forEach((m) => all.push(...getPoints(m.id).map((p) => Object.assign({ _src: m.id }, p))));
      all.sort((a, b) => a.t - b.t);
      // snapshots from the split endpoints landed seconds apart: fold them together
      const merged = [];
      for (const p of all) {
        const prev = merged[merged.length - 1];
        if (prev && p.t - prev.t < 10000 && prev._src !== p._src) {
          const big = p.count > prev.count ? p : prev;
          const minP = p.min < prev.min ? p : prev;
          Object.assign(prev, { min: minP.min, cheapestSeller: minP.cheapestSeller, max: Math.max(p.max, prev.max),
            avgTop: big.avgTop, med: big.med, count: p.count + prev.count, _src: p._src,
            minUsd: [p.minUsd, prev.minUsd].filter((x) => x > 0).sort((a, b) => a - b)[0] ?? null });
        } else merged.push(Object.assign({}, p));
      }
      merged.forEach((p) => delete p._src);
      const base = metas.find((m) => /remainingOffers|\/offers/i.test(m.apiUrl)) || metas[0];
      idx[id] = Object.assign({}, base, idx[id] || {}, {
        id, apiUrl: key, watched: metas.some((m) => m.watched),
        endpoints: Object.fromEntries(metas.map((m) => [m.apiUrl, m.apiUrl])),
      });
      setPoints(id, merged);
      metas.forEach((m) => { if (m.id !== id) { delete idx[m.id]; GM_deleteValue('pts:' + m.id); } });
    }
    setIndex(idx);
    GM_setValue('schema', 2);
  }

  // v2.0: series know their site and full page URL (older ones are all Eldorado)
  function migrateSites() {
    if (GM_getValue('schema', 1) >= 3) return;
    const idx = getIndex();
    for (const m of Object.values(idx)) { m.site = m.site || 'eldorado'; m.pageUrl = m.pageUrl || 'https://www.eldorado.gg' + (m.pagePath || '/'); }
    setIndex(idx);
    GM_setValue('schema', 3);
  }

  // ---------- boot ----------
  try { migrate(); migrateSites(); } catch (e) { console.error('[EPT] migrate failed', e); }
  function onReady() {
    buildUI();
    captureCurrentPage();
    syncPage();
    let href = location.href; // SPA navigation: re-check after each URL change
    setInterval(() => { if (location.href !== href) { href = location.href; captureCurrentPage(); syncPage(); } }, 1000);
    setTimeout(pollOnce, 5000);
    setInterval(pollOnce, 60000);
    let resizeT;
    window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (root && root.querySelector('.panel.open')) render(); }, 200); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady);
  else onReady();

  // exposed for testing
  W.__EPT = { extractOffers, extractG2G, computeStats, normaliseApiUrl, record, funpayChosen, funpayRows, funpayMatch, scheduleFunpay };
})();

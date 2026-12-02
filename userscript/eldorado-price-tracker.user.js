// ==UserScript==
// @name         Eldorado.gg Price Tracker
// @namespace    https://github.com/local/eldorado-price-tracker
// @version      2.1.0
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
      else if (s.tracked) html = `<span title="${esc(l.name)}">${name}: ✓ ${s.refreshed ? 'refreshed' : 'tracked'}, ${l.last ? fmt(l.last.min) + ' ' + esc(l.currency) : 'no price yet'}</span>`;
      else if (s.trackable) html = `${name}: not tracked <button class="b" data-a="track">Track on my server</button>`;
    }
    el.innerHTML = html;
    el.hidden = !html;
  }

  async function editServer() {
    const s = getServer();
    const address = (v) => v.url.trim().replace(/\/+$/, '');
    const v = await ask({
      title: 'Server sync', ok: 'Save',
      text: 'Your own price-tracker server. Only use one you run: it is told which Eldorado, G2G and FunPay listing pages you open.',
      fields: [
        { name: 'url', label: 'Server address', value: s.url, placeholder: 'https://prices.example.com', help: 'Leave it empty to switch sync off.' },
        { name: 'token', label: 'Admin token', type: 'password', help: `The server's ADMIN_TOKEN.${s.token ? ' Leave it empty to keep the saved one.' : ''}` },
      ],
      check: (x) => !address(x) ? null
        : !/^https?:\/\/[^/?#\s]+$/i.test(address(x)) ? 'Enter just the address, like https://prices.example.com'
        : !(x.token.trim() || s.token) ? 'Sync needs the token: the server only accepts it with ADMIN_TOKEN.' : null,
    });
    if (!v) return;
    const url = address(v);
    GM_setValue('server', { url, token: url ? v.token.trim() || s.token : '' });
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
    const a = Math.abs(n), d = a >= 1000 ? 0 : a >= 100 ? 1 : a >= 1 ? 2 : a >= 0.01 ? 4 : 6;
    return n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: d });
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
  // Same rules as the server's page: a filled --tag label is the cheapest price, green/red text is price
  // down/up and always has an arrow, and a site has one colour and one shape everywhere.
  const CSS = `
    :host { all: initial; color-scheme: light dark;
      --ground:#dfe4de; --hover:#d3dad2; --surface:#f7f9f6; --sunk:#eaeee9; --ink:#171c18; --muted:#4f5952;
      --line:#cbd2ca; --ctl:#7f8a82; --grid:#e2e7e1; --tag:#ffd60a; --on-tag:#171c18; --good:#00661a; --bad:#b3261e;
      --eldorado:#dcab00; --g2g:#d92b2b; --funpay:#257de0; --median:#00957a; --other:#6f7a72; }
    @media (prefers-color-scheme: dark) { :host {
      --ground:#202622; --hover:#2b332e; --surface:#2a312c; --sunk:#353d37; --ink:#eaefeb; --muted:#adb7b0;
      --line:#3f4842; --ctl:#79847c; --grid:#38403a; --good:#6fd47b; --bad:#ff9587;
      --eldorado:#dfb01c; --g2g:#eb5557; --funpay:#338ced; --median:#00a888; --other:#8f9a92; } }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .fab, .panel, dialog, .toast { font: 14px/1.4 "Sofia Sans Semi Condensed", "Segoe UI", system-ui, -apple-system, sans-serif; color: var(--ink); }
    button, input { font: inherit; color: inherit; }
    :focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
    .muted { color: var(--muted); } .up, .err { color: var(--bad); } .down { color: var(--good); }
    .vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

    .fab { position: fixed; right: 18px; bottom: 18px; z-index: 2147483646; width: 48px; height: 48px; padding: 0; border-radius: 8px;
      border: 1px solid var(--ctl); background: var(--surface); cursor: pointer; box-shadow: 0 4px 16px rgb(10 20 12 / .3); display: grid; place-items: center; }
    .fab:hover { background: var(--sunk); }
    .fab > svg { width: 28px; height: 22px; }
    .fab .dot { position: absolute; top: -4px; right: -4px; width: 12px; height: 12px; border-radius: 50%; background: var(--good); border: 2px solid var(--surface); display: none; }
    .fab.flash .dot { display: block; }

    .panel { position: fixed; right: 18px; bottom: 78px; z-index: 2147483647; width: min(980px, calc(100vw - 36px)); height: min(660px, calc(100vh - 96px));
      background: var(--ground); border: 1px solid var(--ctl); border-radius: 8px; box-shadow: 0 12px 50px rgb(10 20 12 / .35);
      display: none; grid-template-columns: 296px minmax(0, 1fr); overflow: hidden; }
    .panel.open { display: grid; }
    .side { display: flex; flex-direction: column; min-height: 0; }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 52px; padding: 8px 14px; }
    .top h2 { margin: 0; font-size: 16px; line-height: 1.2; font-weight: 700; }
    .list { overflow: auto; flex: 1; min-height: 0; padding: 0 0 8px 8px; scrollbar-width: thin; }
    .item { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; gap: 0 7px; align-items: center; width: 100%; text-align: left;
      background: none; border: 0; border-radius: 6px 0 0 6px; padding: 7px 12px 7px 8px; cursor: pointer; }
    .item:hover { background: var(--hover); }
    .item.sel { background: var(--surface); }
    .item:focus-visible { outline-offset: -2px; }
    .item .lbl { grid-column: 2/4; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
    .item .price { grid-column: 2; font-variant-numeric: tabular-nums; }
    .item .sub { grid-column: 2; min-width: 0; font-size: 13px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .item .spark { grid-column: 3; grid-row: 2/4; width: 72px; height: 22px; overflow: visible; }
    .glyph { width: 13px; height: 13px; flex: none; overflow: visible; }
    .srv { border-top: 1px solid var(--line); padding: 8px 14px; font-size: 13px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; overflow-wrap: anywhere; }
    .foot { border-top: 1px solid var(--line); padding: 10px 14px 12px; display: flex; flex-wrap: wrap; gap: 6px; }

    .b { background: transparent; border: 1px solid var(--ctl); border-radius: 4px; padding: 4px 9px; font-size: 13px; line-height: 1.3; cursor: pointer; white-space: nowrap; }
    .b:hover { background: var(--hover); }
    .main .b:hover, dialog .b:hover { background: var(--sunk); }
    .b.on, .main .b.on:hover, .b.primary, dialog .b.primary:hover { background: var(--ink); border-color: var(--ink); color: var(--surface); font-weight: 600; }
    .b.danger, dialog .b.danger:hover { background: var(--bad); border-color: var(--bad); color: var(--surface); font-weight: 600; }
    .seg { display: inline-flex; border: 1px solid var(--ctl); border-radius: 4px; overflow: hidden; }
    .seg button { border: 0; background: none; padding: 3px 10px; font-size: 13px; line-height: 1.4; cursor: pointer; }
    .seg button + button { border-left: 1px solid var(--ctl); }
    .seg button:hover { background: var(--hover); }
    .seg button[aria-pressed=true] { background: var(--ink); color: var(--surface); font-weight: 600; }
    .seg button:focus-visible { outline-offset: -4px; outline-color: currentColor; }

    .main { background: var(--surface); display: flex; flex-direction: column; gap: 12px; min-width: 0; min-height: 0; overflow: auto; padding: 14px 20px 14px; }
    .main > * { flex: none; }
    .title { margin: 0; font-size: 19px; line-height: 1.2; font-weight: 700; overflow-wrap: anywhere; }
    .title .glyph { width: 15px; height: 15px; margin-right: 7px; vertical-align: -1px; }
    .head { display: flex; gap: 8px 14px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
    .actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .answer { display: flex; gap: 10px 18px; align-items: center; flex-wrap: wrap; }
    .label { background: var(--tag); color: var(--on-tag); border-radius: 4px; padding: 9px 15px 8px 14px; min-width: 150px; }
    .label .amt { display: flex; align-items: flex-start; font-size: 46px; font-weight: 800; line-height: .9; letter-spacing: -.02em; }
    .label .cur { font-size: 16px; font-weight: 700; line-height: 1; margin: 3px 0 0 5px; letter-spacing: 0; }
    .label .what { font-weight: 600; line-height: 1.2; margin-top: 6px; }
    .verdict { flex: 1 1 260px; max-width: 420px; }
    .verdict h3 { margin: 0; font-size: 16px; line-height: 1.3; font-weight: 700; }
    .where { margin-top: 8px; font-size: 13px; font-variant-numeric: tabular-nums; }
    .where .track { position: relative; height: 16px; margin: 0 7px; }
    .where .track::before { content: ""; position: absolute; inset: 5px -7px; border-radius: 3px; background: var(--c); opacity: .28; }
    .where .glyph { position: absolute; top: 50%; width: 15px; height: 15px; transform: translate(-50%, -50%); stroke: var(--surface); stroke-width: 2px; paint-order: stroke; }
    .where .ends { display: flex; justify-content: space-between; gap: 16px; }
    .facts { display: flex; gap: 8px 24px; margin: 0; flex-wrap: wrap; }
    .facts dt { color: var(--muted); font-size: 13px; } .facts dd { margin: 0; font-size: 15px; font-weight: 600; }

    figure { margin: 0; display: flex; flex-direction: column; gap: 4px; }
    .main > figure { flex: 1 0 auto; min-height: 270px; }
    figcaption { display: flex; align-items: baseline; justify-content: space-between; gap: 4px 14px; flex-wrap: wrap; }
    figcaption > span { font-weight: 600; font-size: 15px; }
    .plain { background: none; border: 0; padding: 2px 0; cursor: pointer; text-decoration: underline; text-decoration-color: var(--ctl); text-underline-offset: 3px; }
    .plain:hover { text-decoration-color: currentColor; }
    .legend { display: flex; gap: 2px 4px; flex-wrap: wrap; margin-left: -6px; }
    .legend button { display: inline-flex; align-items: center; gap: 6px; background: none; border: 0; border-radius: 4px; padding: 2px 6px; cursor: pointer; color: var(--muted); font-size: 13px; }
    .legend button:hover { background: var(--sunk); color: var(--ink); }
    .legend button[aria-pressed=false] { text-decoration: line-through; } .legend button[aria-pressed=false] svg { opacity: .35; }
    .legend svg { width: 24px; height: 14px; flex: none; overflow: visible; }
    .chart { position: relative; flex: 1; min-height: 200px; }
    .chart > svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; overflow: visible; touch-action: pan-y; }
    .chart text { fill: var(--muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
    .chart text.end { fill: var(--ink); }
    .tip { position: absolute; z-index: 2; pointer-events: none; background: var(--surface); border: 1px solid var(--ctl); border-radius: 4px; padding: 6px 9px; font-size: 13px; line-height: 1.35; max-width: min(300px, 100%); }
    .tip .time { color: var(--muted); }
    .tip .r { display: grid; grid-template-columns: 12px auto minmax(0, 1fr); gap: 0 7px; align-items: baseline; }
    .tip .r i { width: 12px; border-top: 2px solid var(--k, transparent); align-self: center; }
    .tip .r b { font-variant-numeric: tabular-nums; white-space: nowrap; } .tip .r span { color: var(--muted); overflow-wrap: anywhere; }
    .scroll { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; }
    th { text-align: left; font-weight: 400; color: var(--muted); font-size: 13px; white-space: nowrap; padding: 0 16px 4px 0; }
    td { border-top: 1px solid var(--line); padding: 4px 16px 4px 0; white-space: nowrap; font-variant-numeric: tabular-nums; }
    th.r, td.r { text-align: right; } th:last-child, td:last-child { padding-right: 0; }
    .empty { color: var(--muted); line-height: 1.5; max-width: 60ch; } .list .empty { padding: 4px 14px 0 8px; } .empty p { margin: 0 0 8px; }
    .empty b { color: var(--ink); } .empty .title { color: var(--ink); margin-bottom: 8px; }

    dialog { border: 0; border-radius: 8px; padding: 20px 22px; width: min(420px, calc(100vw - 32px)); background: var(--surface); box-shadow: 0 12px 50px rgb(10 20 12 / .35); }
    dialog::backdrop { background: rgb(15 22 17 / .5); }
    dialog h2 { margin: 0 0 6px; font-size: 18px; line-height: 1.2; overflow-wrap: anywhere; } dialog p { margin: 0 0 12px; color: var(--muted); }
    dialog label { display: grid; gap: 4px; font-weight: 600; margin-top: 12px; } dialog label small { font-size: 13px; font-weight: 400; color: var(--muted); }
    dialog input { background: var(--surface); border: 1px solid var(--ctl); border-radius: 4px; padding: 6px 9px; width: 100%; font-weight: 400; }
    dialog .err { margin: 12px 0 0; color: var(--bad); }
    dialog .end { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; } dialog .b { padding: 6px 12px; font-size: 14px; }
    .toast { position: fixed; right: 80px; bottom: 24px; z-index: 2147483647; max-width: min(420px, calc(100vw - 110px)); background: var(--ink); color: var(--surface); border-radius: 4px; padding: 8px 14px; }
    @media (max-width: 720px) {
      .panel { right: 8px; width: calc(100vw - 16px); grid-template-columns: none; grid-template-rows: minmax(0, 42%) minmax(0, 1fr); }
      .item { border-radius: 6px; } .list { padding-right: 8px; } .foot { padding: 8px 12px; } .main { padding: 14px; }
    }
  `;

  // ---------- site marks ----------
  const SHAPE = { eldorado: 'M0-6.4 6.4 0 0 6.4-6.4 0Z', g2g: 'M-4.9-4.9H4.9V4.9H-4.9Z', funpay: 'M0-5.5A5.5 5.5 0 1 1 0 5.5 5.5 5.5 0 1 1 0-5.5Z' };
  const siteKey = (m) => (SHAPE[m.site] ? m.site : 'eldorado');
  const siteColor = (m) => `var(--${siteKey(m)})`;
  const glyph = (m) => `<svg class="glyph" viewBox="-7 -7 14 14" role="img" aria-label="${SITE_NAME[siteKey(m)]}"><path d="${SHAPE[siteKey(m)]}" fill="${siteColor(m)}"/></svg>`;
  const TAG_ICON = '<svg viewBox="0 0 28 22" aria-hidden="true"><rect x="1" y="1" width="26" height="20" rx="2" fill="#ffd60a"/><path d="M6 6h4.5v10H6zM14 6h8v10h-8z" fill="#171c18"/></svg>';

  let host, root, selected = null, range = 7 * 864e5, asTable = false, redraw = null;
  let field = GM_getValue('showUsd', false) ? 'usd' : 'native'; // one currency for the whole panel
  const hiddenLines = new Set(GM_getValue('hiddenLines', ['med'])); // the median is often far above the cheapest and flattens the line that matters
  const hasUsd = (m, last) => !!(m.currency && m.currency !== 'USD' && last && last.minUsd > 0);
  const shown = (m, last) => (field === 'usd' && hasUsd(m, last) ? `${fmt(last.minUsd)} USD` : `${fmt(last.min)} ${m.currency || ''}`);

  const RANGES = [['24h', 864e5, 'the last 24 hours'], ['7d', 7 * 864e5, 'the last 7 days'], ['30d', 30 * 864e5, 'the last 30 days'], ['All', Infinity, 'the whole history']];
  const rangeText = () => RANGES.find((r) => r[1] === range)[2];
  const minOf = (arr) => arr.reduce((a, b) => (b < a ? b : a), Infinity);
  const maxOf = (arr) => arr.reduce((a, b) => (b > a ? b : a), -Infinity);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  let toastT;
  function say(text) {
    const el = root.querySelector('.toast');
    el.textContent = text; el.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { el.hidden = true; }, 6000);
  }

  // One dialog instead of the browser's prompts. Resolves to { name: value }, or null when cancelled.
  // check(values) may return an error text to show instead of closing.
  function ask({ title, text = '', fields = [], ok, danger, check }) {
    return new Promise((resolve) => {
      const d = document.createElement('dialog');
      d.setAttribute('aria-label', title);
      d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ''}
        ${fields.map((f) => `<label>${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" autocomplete="off" placeholder="${esc(f.placeholder || '')}">${f.help ? `<small>${esc(f.help)}</small>` : ''}</label>`).join('')}
        <p class="err" role="alert" hidden></p><div class="end"><button type="button" class="b" data-cancel>Cancel</button><button class="b ${danger ? 'danger' : 'primary'}">${esc(ok)}</button></div></form>`;
      const inputs = [...d.querySelectorAll('input')];
      inputs.forEach((el, i) => { el.value = fields[i].value ?? ''; });
      let result = null;
      d.querySelector('form').onsubmit = (e) => {
        e.preventDefault();
        const values = Object.fromEntries(inputs.map((el) => [el.name, el.value]));
        const problem = check && check(values);
        const err = d.querySelector('.err');
        err.textContent = problem || ''; err.hidden = !problem;
        if (!problem) { result = values; d.close(); }
      };
      d.querySelector('[data-cancel]').onclick = () => d.close();
      d.onclose = () => { d.remove(); resolve(result); };
      root.appendChild(d);
      d.showModal();
      if (inputs[0]) inputs[0].select(); else d.querySelector('[data-cancel]').focus();
    });
  }

  function buildUI() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'ept-root';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${CSS}</style>
      <button class="fab" title="Price tracker for Eldorado, G2G and FunPay" aria-label="Price tracker" aria-expanded="false">${TAG_ICON}<span class="dot"></span></button>
      <div class="panel" role="region" aria-label="Price tracker">
        <div class="side">
          <div class="top"><h2>Tracked listings</h2><div class="seg" id="cur" role="group" aria-label="Show prices in" hidden></div></div>
          <div class="list"></div>
          <div class="srv" role="status" hidden></div>
          <div class="foot">
            <button class="b" data-a="exportJson">Export JSON</button>
            <button class="b" data-a="importJson">Import</button>
            <button class="b" data-a="settings">Settings</button>
            <button class="b" data-a="server">Server sync</button>
            <button class="b" data-a="debug">Debug</button>
          </div>
        </div>
        <div class="main"></div>
      </div>
      <div class="toast" role="status" hidden></div>`;
    document.documentElement.appendChild(host);
    // typing in the panel must not trigger the site's own keyboard shortcuts
    for (const type of ['keydown', 'keypress', 'keyup']) host.addEventListener(type, (e) => e.stopPropagation());
    const fab = root.querySelector('.fab');
    const panel = root.querySelector('.panel');
    fab.onclick = () => { const open = panel.classList.toggle('open'); fab.setAttribute('aria-expanded', open); if (open) render(); };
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
  const changeHtml = (ch) => (ch == null ? '' : Math.abs(ch) < 0.05 ? 'no change in 24 h, ' : `<span class="${ch > 0 ? 'up' : 'down'}">${ch > 0 ? '▲' : '▼'} ${Math.abs(ch).toFixed(1)}%</span> in 24 h, `);
  const count = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

  function spark(all, m) {
    const since = Date.now() - 7 * 864e5, pts = all.filter((p) => p.t >= since).slice(-200);
    if (pts.length < 2) return '';
    const ys = pts.map((p) => p.min), y0 = minOf(ys), y1 = maxOf(ys), t0 = pts[0].t, t1 = pts[pts.length - 1].t;
    const X = (t) => (t - t0) / (t1 - t0 || 1) * 62 + 1, Y = (v) => 19 - (v - y0) / (y1 - y0 || 1) * 16, e = pts[pts.length - 1];
    return `<svg class="spark" viewBox="0 0 72 22" aria-hidden="true"><path d="${pts.map((p, i) => (i ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(p.min).toFixed(1)).join('')}" fill="none" stroke="var(--ctl)" stroke-width="1.25" stroke-linejoin="round"/><path d="${SHAPE[siteKey(m)]}" transform="translate(${X(e.t)} ${Y(e.min)}) scale(.72)" fill="${siteColor(m)}"/></svg>`;
  }

  // Redrawing replaces the markup: put keyboard focus back on the same control afterwards.
  function keepFocus(draw) {
    const a = root.activeElement, key = a && a.dataset && a.dataset.k;
    draw();
    if (key) { const el = [...root.querySelectorAll('[data-k]')].find((x) => x.dataset.k === key); if (el) el.focus({ preventScroll: true }); }
  }
  function render() { if (root) keepFocus(renderAll); }
  function renderAll() {
    const idx = getIndex();
    const items = Object.values(idx).sort((a, b) => (b.watched - a.watched) || (b.last - a.last));
    if (!selected || (!idx[selected] && selected !== '__debug')) selected = items[0] ? items[0].id : null;

    const native = new Set();
    let anyUsd = false;
    root.querySelector('.list').innerHTML = items.map((m) => {
      const pts = getPoints(m.id);
      const last = pts[pts.length - 1];
      if (m.currency && m.currency !== 'USD') native.add(m.currency);
      if (hasUsd(m, last)) anyUsd = true;
      return `<button class="item ${m.id === selected ? 'sel' : ''}" data-id="${esc(m.id)}" data-k="i:${esc(m.id)}" ${m.id === selected ? 'aria-current="true"' : ''} title="${esc(displayName(m))}">
        ${glyph(m)}<span class="lbl">${m.watched ? '<span title="Watched">★</span> ' : ''}${esc(displayName(m))}</span>
        <span class="price">${last ? esc(shown(m, last)) : '–'}</span>
        <span class="sub">${changeHtml(changePct(pts))}${count(pts.length, 'point')}</span>${spark(pts, m)}</button>`;
    }).join('') || '<div class="empty">Nothing yet. Open an Eldorado listing, a G2G product page, or a FunPay category with a filter picked, and it will appear here.</div>';
    root.querySelectorAll('.item').forEach((el) => { el.onclick = () => { selected = el.dataset.id; render(); }; });

    const cur = root.querySelector('#cur');
    cur.hidden = !anyUsd;
    cur.innerHTML = [['native', native.size === 1 ? [...native][0] : 'Local'], ['usd', 'USD']].map(([f, text]) => `<button data-f="${f}" data-k="c:${f}" aria-pressed="${field === f}">${esc(text)}</button>`).join('');
    cur.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { field = b.dataset.f; GM_setValue('showUsd', field === 'usd'); render(); }; });

    const main = root.querySelector('.main');
    redraw = null;
    if (selected === '__debug') return renderDebug(main);
    if (!selected) { main.innerHTML = `<div class="empty"><h2 class="title">Nothing recorded yet</h2><p>Browse Eldorado, G2G or FunPay normally. Every listing page you open gets a price snapshot, at most one per ${settings.passiveMinGapSec} seconds for each listing. On FunPay, pick at least one filter (e.g. the amount): the snapshot covers the offers matching your filters.</p><p>Watch a listing to have it re-checked every <b>${settings.pollMinutes} min</b> while a tab of any of these sites stays open.</p></div>`; return; }
    renderSeries(main, idx[selected]);
  }

  function renderSeries(main, m) {
    const all = getPoints(m.id);
    const since = range === Infinity ? 0 : Date.now() - range;
    const pts = all.filter((p) => p.t >= since);
    const last = all[all.length - 1];
    const usd = field === 'usd' && hasUsd(m, last), noUsd = field === 'usd' && !usd && m.currency && m.currency !== 'USD';
    const key = usd ? 'minUsd' : 'min', cur = usd ? 'USD' : m.currency || '';
    const vals = pts.map((p) => p[key]).filter(Number.isFinite);
    const lo = vals.length ? minOf(vals) : null, hi = vals.length ? maxOf(vals) : null, now = last ? last[key] : null;
    const verdict = now == null ? 'No price yet.' : lo == null ? `No snapshots in ${rangeText()}.` : now <= lo * 1.0005 ? `This is its lowest price in ${rangeText()}.` : `${((now / lo - 1) * 100).toFixed(1)}% above its low in ${rangeText()}.`;
    const N = settings.statsTopN, medLabel = siteKey(m) === 'funpay' ? 'Median' : 'Median of page 1';

    main.innerHTML = `
      <h2 class="title" title="${esc(m.apiUrl)}">${glyph(m)}${esc(displayName(m))}</h2>
      <div class="head">
        <div class="seg" role="group" aria-label="Time range">${RANGES.map(([l, v, t]) => `<button data-r="${v}" data-k="r:${l}" aria-pressed="${range === v}" title="Show ${t}">${l}</button>`).join('')}</div>
        <div class="actions">
          <button class="b ${m.watched ? 'on' : ''}" data-a="watch" data-k="a:watch" aria-pressed="${!!m.watched}">${m.watched ? '★ Watching' : '☆ Watch'}</button>
          <button class="b" data-a="alert" data-k="a:alert">${m.alertBelow != null ? 'Alert ≤ ' + m.alertBelow.toLocaleString('en-US', { maximumFractionDigits: 8 }) : 'Set alert'}</button>
          <button class="b" data-a="open" data-k="a:open">Open page</button>
          <button class="b" data-a="rename" data-k="a:rename">Rename</button>
          <button class="b" data-a="csv" data-k="a:csv">CSV</button>
          <button class="b" data-a="del" data-k="a:del">Delete</button>
        </div>
      </div>
      <div class="answer">
        <div class="label"><div class="amt">${fmt(now)}<span class="cur">${esc(cur)}</span></div><div class="what">Cheapest now${m.unit ? ', ' + esc(m.unit) : ''}</div></div>
        <div class="verdict"><h3>${esc(verdict)}</h3>${noUsd ? `<div class="muted">No USD price recorded, shown in ${esc(m.currency)}.</div>` : ''}
          ${now != null && hi > lo ? `<div class="where"><div class="track">${glyph(m)}</div><div class="ends"><span><span class="muted">Low</span> ${fmt(lo)}</span><span><span class="muted">High</span> ${fmt(hi)}</span></div></div>` : ''}</div>
      </div>
      <dl class="facts">
        <div><dt>Average of ${N} cheapest</dt><dd>${last ? `${fmt(last.avgTop)} ${esc(m.currency || '')}` : '–'}</dd></div>
        <div><dt>Low to high in range</dt><dd>${fmt(lo)} to ${fmt(hi)} ${esc(cur)}</dd></div>
        <div><dt>Offers checked</dt><dd>${last ? last.count : '–'}</dd></div>
        <div><dt>Last snapshot</dt><dd>${last ? fmtTime(last.t) : '–'}</dd></div>
      </dl>
      <figure><figcaption><span>${usd ? 'Cheapest price' : 'Prices'} in ${rangeText()}, ${esc([cur, m.unit].filter(Boolean).join(' '))}</span><button class="plain" data-table data-k="table"></button></figcaption><div class="legend"></div><div class="plot" style="display:contents"></div></figure>`;
    const where = main.querySelector('.where');
    if (where) { where.style.setProperty('--c', siteColor(m)); where.querySelector('.glyph').style.left = clamp((now - lo) / (hi - lo) * 100, 0, 100) + '%'; }

    main.querySelectorAll('[data-r]').forEach((b) => { b.onclick = () => { range = Number(b.dataset.r); render(); }; });
    main.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => seriesAction(b.dataset.a, m.id); });

    // emphasis: the cheapest price carries the site's colour, the average stays grey context
    const series = (usd ? [['minUsd', 'Cheapest', siteColor(m)]] : [['min', 'Cheapest', siteColor(m)], ['avgTop', `Average of ${N}`, 'var(--other)'], ['med', medLabel, 'var(--median)']])
      .map(([k, label, color], i) => ({ k, label, color, shape: i ? null : SHAPE[siteKey(m)], pts: pts.filter((p) => Number.isFinite(p[k])).map((p) => ({ t: p.t, v: p[k], p })) }));
    mountFigure(main.querySelector('figure'), series, {
      tip: (p) => (usd ? [[siteColor(m), `${fmt(p.minUsd)} USD`, 'cheapest']] : [[siteColor(m), `${fmt(p.min)} ${m.currency || ''}`, 'cheapest' + (p.cheapestSeller ? `, from ${p.cheapestSeller}` : '')],
        ['var(--other)', fmt(p.avgTop), `average of ${N} cheapest`], ['var(--median)', fmt(p.med), medLabel.toLowerCase()], [null, String(p.count), 'offers']]),
      head: ['Time', ...(usd ? ['Cheapest (USD)'] : [`Cheapest (${m.currency || '?'})`, `Average of ${N}`, medLabel]), 'Offers', 'Cheapest seller'],
      row: (p) => [fmtTime(p.t), ...(usd ? [fmt(p.minUsd)] : [fmt(p.min), fmt(p.avgTop), fmt(p.med)]), p.count, p.cheapestSeller || ''],
      rows: pts, unit: cur,
    });
  }

  async function seriesAction(a, id) {
    let m = getIndex()[id];
    if (!m) return render();
    // storage may change while a dialog is open (another tab, a new snapshot): re-read before writing
    const update = (change) => { const idx = getIndex(); if (!idx[id]) return; change(idx[id]); setIndex(idx); };
    if (a === 'watch') { const on = !m.watched; update((x) => { x.watched = on; }); if (on) GM_setValue('lastPollAt', 0); }
    if (a === 'alert') {
      const v = await ask({ title: 'Price alert', text: 'You get a notification when the cheapest price is at or below this. Leave it empty to switch the alert off.', ok: 'Save alert',
        fields: [{ name: 'below', label: `Alert at or below${m.currency ? ` (${m.currency})` : ''}`, value: m.alertBelow ?? '' }],
        check: (x) => (Number.isFinite(Number(x.below.trim().replace(',', '.'))) ? null : 'Enter a number, like 2900 or 0.031.') });
      if (!v) return;
      const below = v.below.trim();
      update((x) => { x.alertBelow = below === '' ? null : Number(below.replace(',', '.')); });
    }
    if (a === 'open') { window.open(pageUrlOf(m), '_blank'); return; }
    if (a === 'rename') {
      const v = await ask({ title: 'Rename listing', text: 'Leave it empty to go back to the automatic name.', ok: 'Rename', fields: [{ name: 'name', label: 'Name', value: displayName(m) }] });
      if (!v) return;
      update((x) => { x.customLabel = v.name.trim() || null; });
    }
    if (a === 'csv') { exportCsv(m); return; }
    if (a === 'del') {
      if (!await ask({ title: `Delete "${displayName(m)}"?`, text: `This also deletes its ${count(getPoints(id).length, 'point')}. It can't be undone.`, ok: 'Delete', danger: true })) return;
      const idx = getIndex(); delete idx[id]; setIndex(idx); GM_deleteValue('pts:' + id); selected = null;
    }
    render();
  }

  // ---------- charts ----------
  const TABLE_ROWS = 500;
  function mountFigure(fig, series, cfg) {
    const plot = fig.querySelector('.plot'), legend = fig.querySelector('.legend'), btn = fig.querySelector('[data-table]');
    const paint = () => keepFocus(() => {
      btn.textContent = asTable ? 'Show as chart' : 'Show as table';
      legend.hidden = asTable || series.length < 2; // one line is named by the title
      legend.replaceChildren(...series.map((s) => {
        const b = document.createElement('button');
        b.dataset.k = 'lg:' + s.k; b.title = 'Show or hide this line'; b.setAttribute('aria-pressed', !hiddenLines.has(s.k));
        b.innerHTML = `<svg viewBox="-12 -7 24 14" aria-hidden="true"><path d="M-12 0H12" stroke="${s.color}" stroke-width="2"/>${s.shape ? `<path d="${s.shape}" fill="${s.color}" stroke="var(--surface)" stroke-width="2" paint-order="stroke"/>` : ''}</svg>`;
        b.append(s.label);
        b.onclick = () => { hiddenLines.has(s.k) ? hiddenLines.delete(s.k) : hiddenLines.add(s.k); GM_setValue('hiddenLines', [...hiddenLines]); paint(); };
        return b;
      }));
      plot.replaceChildren();
      const box = document.createElement('div');
      plot.append(box);
      if (asTable) { box.className = 'scroll'; return dataTable(box, cfg); }
      box.className = 'chart';
      drawChart(box, series, cfg);
    });
    btn.onclick = () => { asTable = !asTable; paint(); };
    redraw = () => { if (fig.isConnected && !asTable) paint(); };
    paint();
  }

  function dataTable(box, { head, row, rows }) {
    if (!rows.length) { box.innerHTML = '<div class="empty">No snapshots in this range.</div>'; return; }
    const cls = (i) => (i > 0 && i < head.length - 1 ? ' class="r"' : '');
    box.innerHTML = `<table><thead><tr>${head.map((h, i) => `<th${cls(i)}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.slice(-TABLE_ROWS).reverse().map((p) => `<tr>${row(p).map((c, i) => `<td${cls(i)}>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>
      ${rows.length > TABLE_ROWS ? `<p class="muted">Showing the newest ${TABLE_ROWS} of ${rows.length.toLocaleString('en-US')} rows. The CSV has all of them.</p>` : ''}`;
  }

  function niceTicks(lo, hi, n) {
    const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((x) => x * mag).find((s) => s >= raw * .999);
    const out = []; for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9; i++) out.push(+(i * step).toPrecision(12));
    return out;
  }
  // Ticks on round local minutes, hours or midnights
  function timeTicks(t0, t1, n) {
    const span = t1 - t0, M = 6e4, H = 36e5, D = 864e5;
    const step = [M, 2 * M, 5 * M, 10 * M, 15 * M, 30 * M, H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 4 * D, 7 * D, 14 * D, 30 * D, 60 * D, 90 * D, 180 * D, 365 * D].find((s) => span / s <= n) || 730 * D;
    const d = new Date(t0), out = []; d.setHours(0, 0, 0, 0);
    while (+d <= t1) { if (+d >= t0) out.push(+d); if (step < H) d.setMinutes(d.getMinutes() + step / M); else if (step < D) d.setHours(d.getHours() + step / H); else d.setDate(d.getDate() + step / D); }
    return { ticks: out, days: step >= D };
  }
  const nearest = (arr, t, get) => { let a = 0, b = arr.length - 1; while (b - a > 1) { const i = (a + b) >> 1; if (get(arr[i]) < t) a = i; else b = i; } return Math.abs(get(arr[b]) - t) < Math.abs(get(arr[a]) - t) ? b : a; };

  function drawChart(box, every, { tip: tipRows, unit }) {
    const series = every.filter((s) => every.length < 2 || !hiddenLines.has(s.k)), all = series.flatMap((s) => s.pts);
    if (!all.length) { box.innerHTML = `<div class="empty">${series.length ? 'No snapshots in this range. Pick a longer one.' : 'Every line is hidden. Choose one in the legend above.'}</div>`; return; }
    const w = box.clientWidth || 560, h = box.clientHeight || 260, vs = all.map((x) => x.v), ts = all.map((x) => x.t);
    let y0 = minOf(vs), y1 = maxOf(vs);
    if (y0 === y1) { y0 *= 0.95; y1 *= 1.05; }
    const span = y1 - y0; y0 -= span * 0.06; y1 += span * 0.06;
    let t0 = minOf(ts), t1 = maxOf(ts);
    if (t0 === t1) { t0 -= 36e5; t1 += 36e5; }
    const pen = document.createElement('canvas').getContext('2d');
    pen.font = `12.5px ${getComputedStyle(box).fontFamily}`;
    const tw = (s) => pen.measureText(s).width;
    const yt = niceTicks(y0, y1, clamp(Math.floor(h / 60), 3, 6));
    const ends = w >= 460 ? series.filter((s) => s.pts.length).map((s) => { const e = s.pts[s.pts.length - 1]; return { e, text: series.length > 1 ? `${s.label} ${fmt(e.v)}` : fmt(e.v) }; }) : [];
    const pad = { l: Math.ceil(maxOf(yt.map((v) => tw(fmt(v))))) + 13, r: ends.length ? Math.ceil(maxOf(ends.map((x) => tw(x.text)))) + 24 : 12, t: 8, b: 25 };
    const X = (t) => pad.l + (t - t0) / (t1 - t0) * (w - pad.l - pad.r), Y = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * (h - pad.t - pad.b);
    const f1 = (v) => v.toFixed(1);
    let g = yt.map((v) => `<line x1="${pad.l}" x2="${w - pad.r}" y1="${f1(Y(v))}" y2="${f1(Y(v))}" stroke="var(--grid)"/><text x="${pad.l - 9}" y="${f1(Y(v) + 4)}" text-anchor="end">${fmt(v)}</text>`).join('');
    const { ticks, days } = timeTicks(t0, t1, Math.max(2, Math.floor((w - pad.l - pad.r) / 68)));
    for (const t of ticks) {
      const d = new Date(t), text = days || (!d.getHours() && !d.getMinutes() && t1 - t0 > 7.8e7) ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const half = tw(text) / 2;
      g += `<text x="${f1(clamp(X(t), pad.l - 6 + half, w - 4 - half))}" y="${h - 5}" text-anchor="middle">${esc(text)}</text>`;
    }
    g += `<line x1="${pad.l}" x2="${w - pad.r}" y1="${h - pad.b}" y2="${h - pad.b}" stroke="var(--ctl)"/>`;
    // Break lines across gaps > 3x poll interval so "no data" isn't drawn as a flat line
    const gap = Math.max(settings.pollMinutes * 60000 * 3, 3 * 36e5);
    const mark = (s, x, y) => (s.shape ? `<path d="${s.shape}" transform="translate(${f1(x)} ${f1(y)})"` : `<circle cx="${f1(x)}" cy="${f1(y)}" r="4"`) + ` fill="${s.color}" stroke="var(--surface)" stroke-width="4" paint-order="stroke"/>`;
    const back = [...series].reverse(); // the line that matters goes on top
    const lines = back.map((s) => {
      let d = '', dots = ''; const P = s.pts;
      P.forEach((x, i) => {
        const a = i && x.t - P[i - 1].t <= gap, b = i < P.length - 1 && P[i + 1].t - x.t <= gap;
        d += (a ? 'L' : 'M') + f1(X(x.t)) + ',' + f1(Y(x.v));
        if (!a && !b && i < P.length - 1) dots += `<circle cx="${f1(X(x.t))}" cy="${f1(Y(x.v))}" r="4" fill="${s.color}"/>`; // a lone snapshot has no line to show it
      });
      return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${dots}`;
    }).join('');
    const marks = back.filter((s) => s.pts.length).map((s) => { const e = s.pts[s.pts.length - 1]; return mark(s, X(e.t), Y(e.v)); }).join('');
    // keep the end labels apart; a leader line ties a moved one to its line
    ends.sort((a, b) => b.e.v - a.e.v).forEach((x) => { x.y = Y(x.e.v); });
    ends.forEach((x, i) => { if (i) x.y = Math.max(x.y, ends[i - 1].y + 16); });
    let floor = h - pad.b - 3; for (let i = ends.length - 1; i >= 0; i--) { ends[i].y = Math.min(ends[i].y, floor); floor = ends[i].y - 16; }
    const labels = ends.map((x) => `${Math.abs(x.y - Y(x.e.v)) > 3 ? `<path d="M${f1(X(x.e.t) + 8)},${f1(Y(x.e.v))}L${w - pad.r + 15},${f1(x.y)}" fill="none" stroke="var(--ctl)"/>` : ''}<text class="end" x="${w - pad.r + 18}" y="${f1(x.y + 4)}">${esc(x.text)}</text>`).join('');
    box.innerHTML = `<svg viewBox="0 0 ${w} ${h}" tabindex="0" role="img" data-k="chart" aria-label="${esc(`Line chart, ${unit}. ${series.filter((s) => s.pts.length).map((s) => `${s.label}: ${fmt(s.pts[s.pts.length - 1].v)}`).join('. ')}. Arrow keys step through the snapshots.`)}">${g}${lines}<line class="cross" y1="${pad.t}" y2="${h - pad.b}" stroke="var(--ctl)" visibility="hidden"/>${marks}${labels}<g class="hot"></g></svg><div class="tip" hidden></div>`;

    const svg = box.querySelector('svg'), tip = box.querySelector('.tip'), cross = box.querySelector('.cross'), hot = box.querySelector('.hot');
    const points = series.reduce((a, s) => (s.pts.length > a.length ? s.pts : a), []);
    let at = null;
    const hide = () => { at = null; tip.hidden = true; cross.setAttribute('visibility', 'hidden'); hot.innerHTML = ''; };
    const show = (i) => {
      at = i; const { t, p } = points[i], x = X(t);
      cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible');
      hot.innerHTML = series.map((s) => (Number.isFinite(p[s.k]) ? mark(s, x, Y(p[s.k])) : '')).join('');
      // seller names come from the sites: text nodes only
      const add = (to, tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; to.append(e); return e; };
      tip.replaceChildren(); add(tip, 'div', fmtTime(t), 'time');
      for (const [color, value, label] of tipRows(p)) { const r = add(tip, 'div', null, 'r'), k = add(r, 'i'); if (color) k.style.setProperty('--k', color); add(r, 'b', value); add(r, 'span', label); }
      tip.hidden = false; tip.style.left = '0px'; tip.style.top = '6px';
      const tipW = tip.offsetWidth; tip.style.left = (x + 14 + tipW <= w ? x + 14 : Math.max(0, x - 14 - tipW)) + 'px';
    };
    svg.onpointermove = svg.onpointerdown = (e) => { const r = svg.getBoundingClientRect(); show(nearest(points, t0 + (e.clientX - r.left - pad.l) / (w - pad.l - pad.r) * (t1 - t0), (x) => x.t)); };
    svg.onpointerleave = (e) => { if (e.pointerType === 'mouse') hide(); };
    svg.onblur = hide;
    svg.onfocus = () => { if (svg.matches(':focus-visible')) show(points.length - 1); };
    svg.onkeydown = (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1, PageUp: -12, PageDown: 12 }[e.key], i = at ?? points.length - 1;
      if (step) show(clamp(i + step, 0, points.length - 1)); else if (e.key === 'Home') show(0); else if (e.key === 'End') show(points.length - 1); else if (e.key === 'Escape') hide(); else return;
      e.preventDefault();
    };
  }

  function renderDebug(main) {
    const polled = GM_getValue('lastPollAt', 0);
    main.innerHTML = `<h2 class="title">Debug: recent captures in this tab (${SITE_NAME[SITE]})</h2>
      <div class="empty"><p>If listings never show up, the site probably changed its API paths or page layout. Captures with <b>0 prices</b> mean the address matched but no prices were found in it.</p><p>Poll interval: ${settings.pollMinutes} min. Last poll: ${polled ? fmtTime(polled) : 'never'}.</p></div>
      ${captureLog.length ? `<div class="scroll"><table><thead><tr><th>Time</th><th>Source</th><th class="r">Prices</th><th>Address</th></tr></thead><tbody>${captureLog.map((c) => `<tr><td>${new Date(c.t).toLocaleTimeString()}</td><td>${esc(c.source)}</td><td class="r">${c.n}</td><td>${esc(c.url)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">Nothing captured in this tab yet. Reload a listing page.</div>'}`;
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
        say(`Imported ${count(added, 'new point')}.`);
        render();
      } catch (e) { say('Import failed: ' + e.message); }
    };
    inp.click();
  }

  async function editSettings() {
    const v = await ask({
      title: 'Settings', ok: 'Save',
      fields: [
        { name: 'poll', label: 'Re-check watched listings every (minutes)', value: settings.pollMinutes, help: 'At least 10. Re-checks use your logins on these sites, so keep this gentle.' },
        { name: 'gap', label: 'Seconds between snapshots of the same listing', value: settings.passiveMinGapSec, help: 'For pages you open yourself.' },
      ],
      check: (x) => !(Number(x.poll) >= 10 && Number.isFinite(Number(x.poll))) ? 'Minutes must be a number, 10 or more.'
        : x.gap.trim() === '' || !(Number(x.gap) >= 0 && Number.isFinite(Number(x.gap))) ? 'Seconds must be a number, 0 or more.' : null,
    });
    if (!v) return;
    settings.pollMinutes = Number(v.poll);
    settings.passiveMinGapSec = Number(v.gap);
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
    window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (root && root.querySelector('.panel.open') && redraw) redraw(); }, 200); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady);
  else onReady();

  // exposed for testing
  W.__EPT = { extractOffers, extractG2G, computeStats, normaliseApiUrl, record, funpayChosen, funpayRows, funpayMatch, scheduleFunpay };
})();

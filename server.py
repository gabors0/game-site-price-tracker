#!/usr/bin/env python3
"""
Shared game-marketplace price tracker (Eldorado.gg + G2G + FunPay) - self-hosted, zero dependencies (Python 3.9+ stdlib only).

Whenever someone opens the site, listings whose newest snapshot is older than
REFRESH_MINUTES are re-fetched from Eldorado in the background, so every visit
adds data points (rate-limited, so 100 visitors != 100 requests to Eldorado).
Optionally BACKGROUND_MINUTES>0 also collects with nobody visiting, and anyone
can force a full refresh from the page at most every REFRESH_COOLDOWN_MINUTES.

Environment variables:
  PORT=8080  HOST=0.0.0.0  DB_PATH=./data/prices.db
  CURRENCY=HUF            currency Eldorado should quote prices in
  REFRESH_MINUTES=10      a visit refreshes listings older than this
  BACKGROUND_MINUTES=0    >0: also refresh on a timer without visitors
  REFRESH_COOLDOWN_MINUTES=5   the page's Refresh button works at most this often (shared by everyone)
  ADMIN_TOKEN=            if set, required to add/rename/delete listings
  MAX_LISTINGS=50
  G2G_COUNTRY=HU          country G2G uses for availability
  ELDORADO_BASE=https://www.eldorado.gg   G2G_API=https://sls.g2g.com   FUNPAY_BASE=https://funpay.com
  ECB_RATES=... CBR_RATES=...   (override only for testing)
"""
import csv
import html as htmllib
import io
import json
import math
import os
import re
import sqlite3
import statistics
import threading
import time
import random
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
PORT = int(os.environ.get("PORT", "8080"))
HOST = os.environ.get("HOST", "0.0.0.0")
DB_PATH = os.environ.get("DB_PATH", str(HERE / "data" / "prices.db"))
CURRENCY = os.environ.get("CURRENCY", "HUF").upper()
REFRESH_MINUTES = float(os.environ.get("REFRESH_MINUTES", "10"))
BACKGROUND_MINUTES = float(os.environ.get("BACKGROUND_MINUTES", "0"))
REFRESH_COOLDOWN_MINUTES = float(os.environ.get("REFRESH_COOLDOWN_MINUTES", "5"))
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "")
MAX_LISTINGS = int(os.environ.get("MAX_LISTINGS", "50"))
BASE = os.environ.get("ELDORADO_BASE", "https://www.eldorado.gg").rstrip("/")
API = BASE + "/api/predefinedOffers/augmentedGame/"
G2G_API = os.environ.get("G2G_API", "https://sls.g2g.com").rstrip("/")
G2G_SITE = "https://www.g2g.com"
G2G_COUNTRY = os.environ.get("G2G_COUNTRY", "HU").upper()
FUNPAY_BASE = os.environ.get("FUNPAY_BASE", "https://funpay.com").rstrip("/")
ECB_RATES = os.environ.get("ECB_RATES", "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml")
CBR_RATES = os.environ.get("CBR_RATES", "https://www.cbr-xml-daily.ru/daily_json.js")
TOP_N = 5
WIDE_PAGE = 50  # top-up pages only show ~6 offers ranked by score; look at more to find the real minimum


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, flush=True)


# ---------------------------------------------------------------- database
Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)
_db_lock = threading.Lock()
_db = sqlite3.connect(DB_PATH, check_same_thread=False)
_db.row_factory = sqlite3.Row
_db.executescript(
    """
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS listings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page_url TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      custom_name TEXT,
      variant TEXT DEFAULT '',
      unit TEXT DEFAULT '',
      currency TEXT DEFAULT '',
      endpoints TEXT NOT NULL,
      created REAL NOT NULL,
      last_fetch REAL DEFAULT 0,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
      t REAL NOT NULL,
      min REAL, avg_top REAL, med REAL, max REAL, min_usd REAL,
      count INTEGER, qty REAL, cheapest_seller TEXT, trigger TEXT
    );
    CREATE INDEX IF NOT EXISTS snap_idx ON snapshots(listing_id, t);
    """
)
_cols = {r[1] for r in _db.execute("PRAGMA table_info(listings)")}
if "site" not in _cols:
    _db.execute("ALTER TABLE listings ADD COLUMN site TEXT DEFAULT 'eldorado'")
if "compare_group" not in _cols:
    _db.execute("ALTER TABLE listings ADD COLUMN compare_group TEXT")
if "params" not in _cols:  # FunPay: the chosen filters
    _db.execute("ALTER TABLE listings ADD COLUMN params TEXT")
_db.commit()


def q(sql, args=(), one=False):
    with _db_lock:
        cur = _db.execute(sql, args)
        rows = cur.fetchall()
        _db.commit()
        if one:
            return rows[0] if rows else None
        return rows


def execute(sql, args=()):
    with _db_lock:
        cur = _db.execute(sql, args)
        _db.commit()
        return cur.lastrowid


# ---------------------------------------------------------------- Eldorado client
HEADERS = {
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    "Cookie": f"eldoradogg_currencyPreference={CURRENCY}; eldoradogg_locale=en-US",
}


G2G_HEADERS = {
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": HEADERS["User-Agent"],
    "Origin": G2G_SITE,
    "Referer": G2G_SITE + "/",
}


def get_json(url):
    is_g2g = url.startswith(G2G_API)
    hdrs = G2G_HEADERS if is_g2g else {**HEADERS, "Referer": BASE + "/"}
    site = "G2G" if is_g2g else "Eldorado"
    req = urllib.request.Request(url, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        hint = " (blocked by Cloudflare?)" if e.code in (403, 429, 503) else ""
        raise RuntimeError(f"{site} answered HTTP {e.code}{hint}") from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"Can't reach {site}: {e.reason}") from None


def money(v):
    if isinstance(v, (int, float)):
        return float(v), None
    if isinstance(v, dict) and isinstance(v.get("amount"), (int, float)):
        return float(v["amount"]), v.get("currency")
    return None


def variant_parts(offer):
    parts = [str(t["value"]) for t in offer.get("tradeEnvironmentValues") or [] if t and t.get("value")]
    for a in offer.get("attributes") or []:
        for v in (a or {}).get("values") or []:
            if v and v.get("name"):
                parts.append(str(v["name"]))
    return parts


def extract_offers(payload):
    """Find offers in any of Eldorado's response shapes ({results:[{offer,user}]}, {offer,user}, ...)."""
    found = {}

    def walk(node, depth=0):
        if depth > 8 or node is None:
            return
        if isinstance(node, list):
            for n in node:
                walk(n, depth + 1)
            return
        if not isinstance(node, dict):
            return
        offer = node["offer"] if isinstance(node.get("offer"), dict) else node
        native = money(offer.get("pricePerUnitWithDiscount")) or money(offer.get("pricePerUnit")) or money(offer.get("price"))
        usd = money(offer.get("pricePerUnitInUSD"))
        if native or usd:
            price, cur = native if native else (usd[0], "USD")
            oid = offer.get("id") or f"{price}-{offer.get('quantity')}"
            if price and price > 0 and oid not in found:
                user = node.get("user") or {}
                found[oid] = {
                    "price": price, "currency": cur, "usd": usd[0] if usd and usd[0] > 0 else None,
                    "qty": offer.get("quantity") if isinstance(offer.get("quantity"), (int, float)) else None,
                    "seller": user.get("username"), "variant": variant_parts(offer), "unit": offer.get("unitSystem"),
                }
            return
        for v in node.values():
            walk(v, depth + 1)

    walk(payload)
    return list(found.values())


def unit_label(unit):
    g = re.match(r"^\s*([KMB])\s+\S", unit or "")  # G2G: "K Gold" = price per 1,000
    if g:
        return "per 1" + g.group(1)
    m = re.match(r"^Unit(\d+)$", unit or "", re.I)
    if not m or m.group(1) == "1":
        return ""
    n = int(m.group(1))
    for div, suf in ((10**9, "B"), (10**6, "M"), (10**3, "K")):
        if n >= div:
            return f"per {n // div}{suf}"
    return f"per {n}"


def common_variant(offers):
    if not offers:
        return ""
    common = list(offers[0]["variant"])
    for o in offers[1:]:
        common = [p for p in common if p in o["variant"]]
    return " · ".join(dict.fromkeys(common))


def compute_stats(offers):
    prices = sorted(o["price"] for o in offers)
    cheapest = min(offers, key=lambda o: o["price"])
    usd = sorted(o["usd"] for o in offers if o["usd"])
    qtys = [o["qty"] for o in offers if o["qty"] is not None]
    top = prices[:TOP_N]
    return {
        "min": prices[0], "avg_top": sum(top) / len(top), "med": statistics.median(prices), "max": prices[-1],
        "min_usd": usd[0] if usd else None, "count": len(prices), "qty": sum(qtys) if qtys else None,
        "cheapest_seller": cheapest["seller"],
    }


def resolve_page(page_url):
    """Marketplace page URL -> (site, canonical page url, [API endpoints], base name)."""
    u = urllib.parse.urlparse(page_url.strip())
    host = (u.netloc or "").lower()
    if re.search(r"(^|\.)eldorado\.gg$", host):
        return ("eldorado",) + resolve_eldorado(u)
    if re.search(r"(^|\.)g2g\.com$", host):
        return ("g2g",) + resolve_g2g(u)
    if re.search(r"(^|\.)funpay\.com$", host):
        raise ValueError("FunPay links need filters - use the add form on the page")
    raise ValueError("Paste a link from eldorado.gg, g2g.com or funpay.com")


def resolve_g2g(u):
    """G2G product card: /categories/<seo>/offer/group?fa=<attrs>&region_id=<id>."""
    m = re.match(r"^/categories/([^/]+)/offer/group/?$", u.path)
    sp = urllib.parse.parse_qs(u.query)
    fa = (sp.get("fa") or [""])[0]
    if not m or not fa:
        raise ValueError("Open a specific product on G2G first (click a card such as '2,400 V-Bucks' or a server), "
                         "then copy that link - it contains /offer/group?fa=...")
    seo = m.group(1)
    region = (sp.get("region_id") or [""])[0]
    params = {"seo_term": seo, "filter_attr": fa}
    if region:
        params["region_id"] = region
    params.update(page_size=20, group=0, currency=CURRENCY, country=G2G_COUNTRY, sort="lowest_price", v="v2")
    endpoints = [G2G_API + "/v3/offer/search?" + urllib.parse.urlencode(params)]
    name = seo.replace("-", " ").title()
    try:
        info = get_json(G2G_API + "/v3/offer/product/seo_info?" + urllib.parse.urlencode({"seo_term": seo, "tree_version": "v2"}))
        title = (((info.get("payload") or {}).get("seo_meta") or {}).get("meta_title") or {}).get("en") or ""
        title = re.split(r"\s+[-|]\s+", title)[0].strip()  # "Buy WoW Gold - Cheap ..." -> "Buy WoW Gold"
        if title:
            name = re.sub(r"^buy\s+", "", title, flags=re.I)
    except Exception as e:
        log("g2g seo lookup failed:", e)
    keep = {"fa": fa, **({"region_id": region} if region else {})}
    canonical = f"{G2G_SITE}{u.path}?" + urllib.parse.urlencode(keep)
    return canonical, endpoints, name


def extract_g2g(payload):
    out = []
    for r in ((payload or {}).get("payload") or {}).get("results") or []:
        price = r.get("converted_unit_price")
        if not isinstance(price, (int, float)) or price <= 0:
            continue
        usd = r.get("unit_price_in_usd")
        out.append({
            "price": float(price), "currency": r.get("display_currency") or CURRENCY,
            "usd": float(usd) if isinstance(usd, (int, float)) and usd > 0 else None,
            "qty": r.get("available_qty") if isinstance(r.get("available_qty"), (int, float)) else None,
            "seller": r.get("username"), "variant": [r["title"]] if r.get("title") else [], "unit": r.get("unit_name"),
        })
    return out


# ---------------------------------------------------------------- exchange rates
_rates = {"t": 0.0, "eur": {}, "rub": {}}
_rates_lock = threading.Lock()


def fetch_text(url, headers=None, timeout=30):
    req = urllib.request.Request(url, headers=headers or {"User-Agent": HEADERS["User-Agent"]})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        host = urllib.parse.urlparse(url).netloc
        hint = " (blocked by Cloudflare?)" if e.code in (403, 429, 503) else ""
        raise RuntimeError(f"{host} answered HTTP {e.code}{hint}") from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"Can't reach {urllib.parse.urlparse(url).netloc}: {e.reason}") from None


def rate(src, dst):
    """How many dst for 1 src. ECB daily rates (EUR/USD/HUF/...), Bank of Russia for RUB. Cached 6 h."""
    src, dst = src.upper(), dst.upper()
    if src == dst:
        return 1.0
    need_rub = "RUB" in (src, dst)
    with _rates_lock:
        stale = time.time() - _rates["t"] > 6 * 3600
        try:
            if stale or not _rates["eur"]:
                xml = fetch_text(ECB_RATES)
                eur = {"EUR": 1.0}
                eur.update({c: float(v) for c, v in re.findall(r"currency='([A-Z]{3})'\s+rate='([\d.]+)'", xml)})
                _rates.update(t=time.time(), eur=eur)
                if stale:
                    _rates["rub"] = {}
            if need_rub and not _rates["rub"]:  # ECB has published no RUB rate since 2022
                data = json.loads(fetch_text(CBR_RATES))
                _rates["rub"] = {c: v["Value"] / v["Nominal"] for c, v in data["Valute"].items()}  # RUB per 1 unit
        except Exception as e:
            if not _rates["eur"] or (need_rub and not _rates["rub"]):
                raise RuntimeError(f"Exchange rates unavailable: {e}") from None
            log("rate refresh failed, using cached rates:", e)
        eur, rub = _rates["eur"], _rates["rub"]
    if need_rub:
        to_rub = lambda c: 1.0 if c == "RUB" else rub[c]
        if any(c != "RUB" and c not in rub for c in (src, dst)):
            raise RuntimeError(f"No exchange rate for {src}->{dst}")
        return to_rub(src) / to_rub(dst)
    if src not in eur or dst not in eur:
        raise RuntimeError(f"No exchange rate for {src}->{dst}")
    return eur[dst] / eur[src]


# ---------------------------------------------------------------- FunPay
# FunPay sends every offer of a category in one HTML page; its filters only hide rows in the
# browser. Each row carries its filter values as data-* attributes and its price in data-s.
FUNPAY_SYMBOLS = {"€": "EUR", "$": "USD", "₽": "RUB"}
_page_cache = {}
_page_lock = threading.Lock()


def funpay_html(url):
    """One download per page per 2 minutes, shared by every listing on that page (~4 MB each)."""
    with _page_lock:
        hit = _page_cache.get(url)
        if hit and time.time() - hit[0] < 120:
            return hit[1]
    html = fetch_text(url, {"User-Agent": HEADERS["User-Agent"], "Accept": "text/html", "Accept-Language": "en-US,en;q=0.9"}, timeout=60)
    if 'class="tc-item' not in html and "showcase" not in html:
        raise RuntimeError("FunPay returned a page without offers (blocked, or the layout changed)")
    with _page_lock:
        _page_cache.clear()  # keep memory small: only the latest page
        _page_cache[url] = (time.time(), html)
    return html


_attr_re = re.compile(r'([\w:-]+)="([^"]*)"')
_tag_re = re.compile(r"<[^>]+>")


def parse_funpay(html):
    title = htmllib.unescape((re.search(r"<title>([^<]*)</title>", html) or [None, ""])[1])
    name = re.split(r"\s+-\s+|\s+/\s+", title)[0].strip() or "FunPay"
    filters = []
    m = re.search(r'<select[^>]*name="server"[^>]*>(.*?)</select>', html, re.S)
    if m:
        opts = re.findall(r'<option value="([^"]*)"[^>]*>([^<]*)</option>', m.group(1))
        filters.append({"key": "server", "label": htmllib.unescape(opts[0][1].strip()) if opts and not opts[0][0] else "Server",
                        "options": [{"value": htmllib.unescape(v), "label": htmllib.unescape(t.strip())} for v, t in opts if v]})
    blocks = list(re.finditer(r'<div class="form-group lot-field[^"]*" data-id="([^"]+)">', html))
    for bi, bm in enumerate(blocks):
        fid = bm.group(1)
        body = html[bm.end(): blocks[bi + 1].start() if bi + 1 < len(blocks) else bm.end() + 8000]
        key = "f-" + fid
        sel = re.search(r"<select[^>]*>(.*?)</select>", body, re.S)
        if sel:
            opts = re.findall(r'<option value="([^"]*)"[^>]*>([^<]*)</option>', sel.group(1))
            label = htmllib.unescape(opts[0][1].strip()) if opts and not opts[0][0] else fid.title()
            options = [{"value": htmllib.unescape(v), "label": htmllib.unescape(t.strip())} for v, t in opts if v]
        else:
            btns = re.findall(r'<button[^>]*value="([^"]*)"[^>]*>([^<]*)</button>', body)
            label = "Amount" if fid.startswith("quantity") else fid.title()
            options = [{"value": htmllib.unescape(v), "label": htmllib.unescape(t.strip())} for v, t in btns if v]
        if options:
            filters.append({"key": key, "label": label, "options": options})
    rows = []
    starts = [mm.start() for mm in re.finditer(r'<a [^>]*class="tc-item', html)]
    for i, st in enumerate(starts):
        seg = html[st: starts[i + 1] if i + 1 < len(starts) else st + 6000]
        tag = seg[: seg.index(">") + 1]
        attrs = {k: htmllib.unescape(v) for k, v in _attr_re.findall(tag)}
        pm = re.search(r'class="tc-price"[^>]*data-s="([\d.]+)"[^>]*>(.*?)</div>', seg, re.S)
        if not pm:
            continue
        shown = htmllib.unescape(_tag_re.sub("", pm.group(2))).strip()
        cur = next((c for sym, c in FUNPAY_SYMBOLS.items() if sym in shown), None) or \
              (re.search(r"\b(EUR|USD|RUB)\b", shown) or [None, None])[1]
        seller = re.search(r'class="media-user-name"[^>]*>\s*(?:<[^>]+>)*\s*([^<]+)', seg)
        rows.append({"attrs": attrs, "price": float(pm.group(1)), "currency": cur,
                     "seller": seller.group(1).strip() if seller else None})
    return {"name": name, "filters": filters, "rows": rows}


def funpay_match(row, chosen):
    a = row["attrs"]
    for key, want in chosen.items():
        if want in (None, ""):
            continue
        have = a.get("data-" + key)
        if key == "f-quantity":  # "different amount" offers keep the real number in f-quantity2
            if have is not None and have.lower() == str(want).lower():
                continue
            if a.get("data-f-quantity2") == str(want):
                continue
            return False
        if have is None or have.lower() != str(want).lower():
            return False
    return True


def funpay_filters_with_counts(parsed):
    out = []
    for f in parsed["filters"]:
        opts = [{**o, "count": sum(1 for r in parsed["rows"] if funpay_match(r, {f["key"]: o["value"]}))} for o in f["options"]]
        out.append({**f, "options": opts})
    return out


def funpay_page_url(u):
    m = re.match(r"^/(?:[a-z]{2}/)?lots/(\d+)/?$", u.path)
    if not m:
        if "/chips/" in u.path:
            raise ValueError("FunPay currency pages (/chips/) aren't supported yet - use a /lots/ page like V-Bucks")
        raise ValueError("Paste a FunPay category link like funpay.com/en/lots/928/")
    return f"{FUNPAY_BASE}/en/lots/{m.group(1)}/"


def resolve_funpay(u, chosen):
    page = funpay_page_url(u)
    parsed = parse_funpay(funpay_html(page))
    by_key = {f["key"]: f for f in parsed["filters"]}
    clean, labels = {}, []
    for key, val in (chosen or {}).items():
        if val in (None, ""):
            continue
        f = by_key.get(key)
        opt = f and next((o for o in f["options"] if o["value"] == val), None)
        if not opt:
            raise ValueError(f"Unknown filter value {key}={val}")
        clean[key] = val
        labels.append(opt["label"] + (" V-Bucks" if key == "f-quantity" and "v-bucks" in parsed["name"].lower() else ""))
    if not any(funpay_match(r, clean) for r in parsed["rows"]):
        raise ValueError("No offers match these filters right now")
    canonical = page + ("#" + urllib.parse.urlencode(sorted(clean.items())) if clean else "")
    return canonical, [page], parsed["name"], clean, " · ".join(labels)


def extract_funpay(html, chosen):
    out = []
    for r in parse_funpay(html)["rows"]:
        if not funpay_match(r, chosen) or not r["currency"]:
            continue
        out.append({
            "price": r["price"] * rate(r["currency"], CURRENCY), "currency": CURRENCY,
            "usd": r["price"] * rate(r["currency"], "USD"), "qty": None, "seller": r["seller"],
            "variant": [], "unit": None,
        })
    return out


def eldorado_canonical(u):
    """Canonical page url of an Eldorado currency/top-up page, without network calls; None for other pages.
    Keeps only the query params that pick the listing, so it matches page_url of a tracked listing."""
    sp = urllib.parse.parse_qs(u.query)
    one = lambda k: (sp.get(k) or [None])[0]
    if re.search(r"/g/(\d+)(?:-|$)", u.path):
        keep = {f"te_v{i}": one(f"te_v{i}") for i in range(6) if one(f"te_v{i}")}
    elif re.search(r"/t/(\d+)(?:[-/]|$)", u.path):
        keep = {"attribute_value_id": one("attribute_value_id")} if one("attribute_value_id") else {}
    else:
        return None
    return f"{BASE}{u.path}" + (("?" + urllib.parse.urlencode(keep)) if keep else "")


def resolve_eldorado(u):
    """Eldorado page URL -> (canonical page url, [API endpoints], base name)."""
    sp = urllib.parse.parse_qs(u.query)
    one = lambda k: (sp.get(k) or [None])[0]
    alias = u.path.strip("/").split("/")[0]

    m = re.search(r"/g/(\d+)(?:-|$)", u.path)
    if m:  # in-game currency: ?te_v0=EU&te_v1=Area 52&te_v2=Horde
        game, category = m.group(1), "Currency"
        params = {"gameId": game, "category": category}
        for i in range(6):
            if one(f"te_v{i}"):
                params[f"tradeEnvironmentValue{i}"] = one(f"te_v{i}")
        params.update(pageIndex=1, pageSize=150, useNewCurrencyScores="true")
        endpoints = [API + "offers?" + urllib.parse.urlencode(params)]
    else:
        m = re.search(r"/t/(\d+)(?:[-/]|$)", u.path)
        if not m:
            raise ValueError("Only currency (/g/...) and top-up (/t/...) pages are supported - "
                             "item and account pages list many different things, so one price graph wouldn't mean much")
        game, category = m.group(1), "TopUp"
        params = {"gameId": game, "category": category}
        value_id = one("attribute_value_id")
        if value_id:  # e.g. 2400vbucks -> find which attribute it belongs to (fortnite-v-bucks)
            probe = get_json(API + "remainingOffers?" + urllib.parse.urlencode({**params, "pageIndex": 1, "pageSize": 1, "useNewTopUpScores": "true"}))
            attrs = ((probe.get("results") or [{}])[0].get("offer") or {}).get("attributes") or []
            attr = next((a for a in attrs if a.get("values")), attrs[0] if attrs else None)
            if not attr:
                raise ValueError("Couldn't work out which option attribute_value_id refers to")
            params[attr["id"]] = value_id
        params["useNewTopUpScores"] = "true"
        endpoints = [
            API + "topOffer?" + urllib.parse.urlencode({**params, "pageSize": 1}),
            API + "remainingOffers?" + urllib.parse.urlencode({**params, "pageIndex": 1, "pageSize": WIDE_PAGE}),
        ]

    name = alias.replace("-", " ").title()
    try:
        seo = get_json(BASE + "/api/library/seoAliasMappings?" + urllib.parse.urlencode(
            {"seoAlias": alias, "category": category, "gameId": game, "locale": "en-US"}))
        title = (seo.get("seoTitle") or "").split("|")[0].strip()
        if title:
            name = re.sub(r"\s+(cheap|for sale)$", "", re.sub(r"^buy\s+", "", title, flags=re.I), flags=re.I)
    except Exception as e:  # name is cosmetic
        log("seo lookup failed:", e)

    return eldorado_canonical(u), endpoints, name


def fetch_listing(row, trigger):
    offers, by_id = [], {}
    try:
        site = row["site"] or "eldorado"
        for i, ep in enumerate(json.loads(row["endpoints"])):
            if i:
                time.sleep(1 + random.random())
            if site == "funpay":
                found = extract_funpay(funpay_html(ep), json.loads(row["params"] or "{}"))
            else:
                found = (extract_g2g if site == "g2g" else extract_offers)(get_json(ep))
            for o in found:
                by_id.setdefault((o["seller"], o["price"], o["qty"]), o)
        offers = list(by_id.values())
        if not offers:
            raise RuntimeError("No offers returned (sold out, or Eldorado changed its API)")
    except Exception as e:
        execute("UPDATE listings SET last_fetch=?, last_error=? WHERE id=?", (time.time(), str(e), row["id"]))
        log(f"#{row['id']} {row['name']}: {e}")
        return False
    s = compute_stats(offers)
    now = time.time()
    execute(
        "INSERT INTO snapshots (listing_id,t,min,avg_top,med,max,min_usd,count,qty,cheapest_seller,trigger) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (row["id"], now, s["min"], s["avg_top"], s["med"], s["max"], s["min_usd"], s["count"], s["qty"], s["cheapest_seller"], trigger),
    )
    execute(
        "UPDATE listings SET last_fetch=?, last_error=NULL, currency=?, variant=COALESCE(NULLIF(?, ''), variant), unit=? WHERE id=?",
        (now, offers[0]["currency"] or "", common_variant(offers), unit_label(offers[0]["unit"]), row["id"]),
    )
    log(f"#{row['id']} {row['name']} {common_variant(offers)} [{trigger}]: min {s['min']:.4g} ({s['count']} offers)")
    return True


# ---------------------------------------------------------------- refresh scheduling
_refresh_lock = threading.Lock()
_refreshing = threading.Event()
_manual_lock = threading.Lock()
_last_manual = 0.0


def stale_listings(max_age_min):
    return q("SELECT * FROM listings WHERE last_fetch < ? ORDER BY last_fetch", (time.time() - max_age_min * 60,))


def refresh_stale(trigger, max_age_min):
    """Refresh stale listings; only one refresh pass runs at a time, extra visitors just read."""
    if not _refresh_lock.acquire(blocking=False):
        return
    run_refresh(trigger, max_age_min)


def run_refresh(trigger, max_age_min):
    """One refresh pass. The caller holds _refresh_lock; it is released here when the pass ends."""
    _refreshing.set()
    try:
        for i, row in enumerate(stale_listings(max_age_min)):
            if i:
                time.sleep(1.5 + random.random() * 1.5)
            fetch_listing(row, trigger)
    finally:
        _refreshing.clear()
        _refresh_lock.release()


def kick_refresh(trigger="visit"):
    if stale_listings(REFRESH_MINUTES) and not _refreshing.is_set():
        threading.Thread(target=refresh_stale, args=(trigger, REFRESH_MINUTES), daemon=True).start()
        return True
    return _refreshing.is_set()


def manual_cooldown_left():
    return max(0, math.ceil(_last_manual + REFRESH_COOLDOWN_MINUTES * 60 - time.time()))


def manual_refresh():
    """Refresh button: re-fetch every listing now. One cooldown shared by all visitors protects the marketplaces."""
    global _last_manual
    with _manual_lock:
        left = manual_cooldown_left()
        if left:
            return 429, {"error": f"Refreshed recently, try again in {left // 60}:{left % 60:02d}", "refreshing": _refreshing.is_set(), "cooldown_left": left}
        if not _refresh_lock.acquire(blocking=False):
            return 409, {"error": "Already fetching fresh prices", "refreshing": True, "cooldown_left": 0}
        _last_manual = time.time()
        _refreshing.set()  # visible to pollers before the thread starts
    threading.Thread(target=run_refresh, args=("manual", 0), daemon=True).start()
    return 202, {"refreshing": True, "cooldown_left": manual_cooldown_left()}


PAGE_SYNC_GAP = 120  # seconds: page views from the userscript refresh a listing at most this often


def refresh_page(url):
    """Userscript sync: the admin opened this Eldorado page in their browser. Refresh its listing if it's
    tracked; the server fetches the prices itself, so the data matches every other snapshot."""
    u = urllib.parse.urlparse(url.strip())
    if not re.search(r"(^|\.)eldorado\.gg$", (u.netloc or "").lower()):
        return 400, {"error": "Not an eldorado.gg link"}
    canonical = eldorado_canonical(u)
    row = canonical and q("SELECT * FROM listings WHERE page_url=?", (canonical,), one=True)
    if not row:
        return 200, {"tracked": False, "trackable": canonical is not None}
    refreshed = time.time() - (row["last_fetch"] or 0) >= PAGE_SYNC_GAP
    if refreshed:
        fetch_listing(row, "userscript")
        row = q("SELECT * FROM listings WHERE id=?", (row["id"],), one=True)
    return 200, {"tracked": True, "refreshed": refreshed, "listing": listing_json(row)}


def background_loop():
    while True:
        time.sleep(60)
        try:
            refresh_stale("timer", BACKGROUND_MINUTES)
        except Exception as e:
            log("background refresh failed:", e)


# ---------------------------------------------------------------- HTTP
def listing_json(row):
    last = q("SELECT * FROM snapshots WHERE listing_id=? ORDER BY t DESC LIMIT 1", (row["id"],), one=True)
    day = q("SELECT min FROM snapshots WHERE listing_id=? AND t<=? ORDER BY t DESC LIMIT 1", (row["id"], time.time() - 86400), one=True) \
        or q("SELECT min FROM snapshots WHERE listing_id=? ORDER BY t ASC LIMIT 1", (row["id"],), one=True)
    spark = q("SELECT t, min FROM snapshots WHERE listing_id=? AND t>=? ORDER BY t", (row["id"], time.time() - 7 * 86400))
    base = row["custom_name"] or row["name"]
    name = base if row["custom_name"] or not row["variant"] or row["variant"].lower() in base.lower() else f"{base} — {row['variant']}"
    return {
        "id": row["id"], "name": name, "page_url": row["page_url"], "site": row["site"] or "eldorado", "group": row["compare_group"], "currency": row["currency"], "unit": row["unit"],
        "last_fetch": row["last_fetch"], "last_error": row["last_error"],
        "last": dict(last) if last else None,
        "change_24h": ((last["min"] - day["min"]) / day["min"] * 100) if last and day and day["min"] else None,
        "points": q("SELECT COUNT(*) c FROM snapshots WHERE listing_id=?", (row["id"],), one=True)["c"],
        "spark": [[r["t"], r["min"]] for r in spark][-200:],
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "PriceTracker/1.1"

    def log_message(self, fmt, *args):
        pass  # quiet; fetches are logged instead

    def send(self, code, body, ctype="application/json; charset=utf-8", extra=None):
        data = body if isinstance(body, bytes) else (json.dumps(body) if not isinstance(body, str) else body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def body_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 10000:
            raise ValueError("Request too large")
        return json.loads(self.rfile.read(n) or b"{}")

    def is_admin(self):
        return not ADMIN_TOKEN or self.headers.get("X-Admin-Token") == ADMIN_TOKEN

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        p, qs = u.path, urllib.parse.parse_qs(u.query)
        if p in ("/", "/index.html"):
            return self.send(200, (HERE / "index.html").read_bytes(), "text/html; charset=utf-8")
        if p == "/api/listings":
            refreshing = kick_refresh() if qs.get("visit") else _refreshing.is_set()
            rows = q("SELECT * FROM listings ORDER BY created")
            return self.send(200, {
                "listings": [listing_json(r) for r in rows], "refreshing": refreshing, "cooldown_left": manual_cooldown_left(),
                "config": {"refresh_minutes": REFRESH_MINUTES, "background_minutes": BACKGROUND_MINUTES,
                           "refresh_cooldown_minutes": REFRESH_COOLDOWN_MINUTES,
                           "needs_token": bool(ADMIN_TOKEN), "currency": CURRENCY, "max_listings": MAX_LISTINGS},
            })
        m = re.fullmatch(r"/api/listings/(\d+)/history", p)
        if m:
            since = float((qs.get("since") or ["0"])[0])
            rows = q("SELECT t,min,avg_top,med,max,min_usd,count,qty,cheapest_seller FROM snapshots WHERE listing_id=? AND t>=? ORDER BY t", (int(m.group(1)), since))
            return self.send(200, [dict(r) for r in rows])
        m = re.fullmatch(r"/api/listings/(\d+)\.csv", p)
        if m:
            row = q("SELECT * FROM listings WHERE id=?", (int(m.group(1)),), one=True)
            if not row:
                return self.send(404, {"error": "not found"})
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(["time_utc", "cheapest", f"avg_top{TOP_N}", "median", "max", "cheapest_usd", "offers", "total_qty", "cheapest_seller", "trigger"])
            for r in q("SELECT * FROM snapshots WHERE listing_id=? ORDER BY t", (row["id"],)):
                w.writerow([time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(r["t"])), r["min"], r["avg_top"], r["med"], r["max"], r["min_usd"], r["count"], r["qty"], r["cheapest_seller"], r["trigger"]])
            fname = re.sub(r"[^\w-]+", "_", row["custom_name"] or row["name"])[:40]
            return self.send(200, buf.getvalue(), "text/csv; charset=utf-8", {"Content-Disposition": f'attachment; filename="eldorado-{fname}.csv"'})
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/api/refresh":
            return self.send(*manual_refresh())
        if self.path == "/api/refresh-page":
            if not self.is_admin():
                return self.send(401, {"error": "Wrong or missing admin token"})
            try:
                return self.send(*refresh_page(str(self.body_json().get("url", ""))))
            except ValueError as e:
                return self.send(400, {"error": str(e)})
        if self.path not in ("/api/listings", "/api/funpay/filters"):
            return self.send(404, {"error": "not found"})
        if not self.is_admin():
            return self.send(401, {"error": "Wrong or missing admin token"})
        try:
            body = self.body_json()
            url = str(body.get("url", "")).strip()
            is_funpay = re.search(r"(^|\.)funpay\.com$", urllib.parse.urlparse(url).netloc or "", re.I)
            if self.path == "/api/funpay/filters":  # step 1 of adding a FunPay listing
                if not is_funpay:
                    raise ValueError("Not a funpay.com link")
                page = funpay_page_url(urllib.parse.urlparse(url))
                parsed = parse_funpay(funpay_html(page))
                return self.send(200, {"name": parsed["name"], "offers": len(parsed["rows"]), "filters": funpay_filters_with_counts(parsed)})
            if q("SELECT COUNT(*) c FROM listings", one=True)["c"] >= MAX_LISTINGS:
                raise ValueError(f"Limit of {MAX_LISTINGS} listings reached")
            params, variant = None, ""
            if is_funpay:
                site = "funpay"
                canonical, endpoints, name, params, variant = resolve_funpay(urllib.parse.urlparse(url), body.get("filters") or {})
            else:
                site, canonical, endpoints, name = resolve_page(url)
            if q("SELECT id FROM listings WHERE page_url=?", (canonical,), one=True):
                raise ValueError("Already tracked")
            lid = execute("INSERT INTO listings (site,page_url,name,endpoints,created,params,variant) VALUES (?,?,?,?,?,?,?)",
                          (site, canonical, name, json.dumps(endpoints), time.time(), json.dumps(params) if params is not None else None, variant))
        except (ValueError, RuntimeError) as e:
            return self.send(400, {"error": str(e)})
        row = q("SELECT * FROM listings WHERE id=?", (lid,), one=True)
        fetch_listing(row, "added")
        return self.send(201, listing_json(q("SELECT * FROM listings WHERE id=?", (lid,), one=True)))

    def do_PATCH(self):
        m = re.fullmatch(r"/api/listings/(\d+)", self.path)
        if not m:
            return self.send(404, {"error": "not found"})
        if not self.is_admin():
            return self.send(401, {"error": "Wrong or missing admin token"})
        body = self.body_json()
        if "name" in body:
            name = str(body.get("name") or "").strip()[:120] or None
            execute("UPDATE listings SET custom_name=? WHERE id=?", (name, int(m.group(1))))
        if "group" in body:
            group = str(body.get("group") or "").strip()[:60] or None
            execute("UPDATE listings SET compare_group=? WHERE id=?", (group, int(m.group(1))))
        return self.send(200, {"ok": True})

    def do_DELETE(self):
        m = re.fullmatch(r"/api/listings/(\d+)", self.path)
        if not m:
            return self.send(404, {"error": "not found"})
        if not self.is_admin():
            return self.send(401, {"error": "Wrong or missing admin token"})
        execute("DELETE FROM snapshots WHERE listing_id=?", (int(m.group(1)),))
        execute("DELETE FROM listings WHERE id=?", (int(m.group(1)),))
        return self.send(200, {"ok": True})


def main():
    if BACKGROUND_MINUTES > 0:
        threading.Thread(target=background_loop, daemon=True).start()
    log(f"Eldorado tracker on http://{HOST}:{PORT}  db={DB_PATH}  currency={CURRENCY}  "
        f"refresh-on-visit={REFRESH_MINUTES}min  background={'off' if BACKGROUND_MINUTES <= 0 else str(BACKGROUND_MINUTES) + 'min'}  "
        f"admin-token={'set' if ADMIN_TOKEN else 'NOT SET (anyone can add/delete)'}")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()

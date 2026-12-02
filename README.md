# Game market price tracker

Shared, self-hosted price history for game-currency and top-up listings on **[Eldorado.gg](https://www.eldorado.gg)**, **[G2G](https://www.g2g.com)** and **[FunPay](https://funpay.com)**: V-Bucks amounts, WoW gold per server, and so on. You can compare the same product across sites on one chart.

Neither site offers price history. This server builds one: **every time someone opens the site**, listings whose newest snapshot is older than `REFRESH_MINUTES` are re-fetched from Eldorado in the background, and everyone sees the same graphs.

![Screenshot (demo data)](docs/screenshot.png)

- One Python file, standard library only (no pip installs), SQLite storage
- Tracks the cheapest price, the average of the 5 cheapest, the median, the offer count, the cheapest seller, and a USD equivalent
- Visits are rate-limited: one refresh pass at a time, at most every `REFRESH_MINUTES` per listing, with 1.5–3 s between requests to Eldorado. The **Refresh** button forces a pass at most every `REFRESH_COOLDOWN_MINUTES`, for everyone combined
- Adding, renaming and deleting listings require `ADMIN_TOKEN`. Viewing is open to everyone.
- **Comparison groups:** put e.g. "2400 V-Bucks" from Eldorado and from G2G in one group to see both on one chart, with which site is cheapest right now
- CSV export per listing

## Run it

**Docker**

```bash
cp .env.example .env    # then set ADMIN_TOKEN (openssl rand -hex 16) and PUID/PGID (id -u / id -g)
mkdir -p data
docker compose up -d
docker compose logs -f
```

No image build: it runs `server.py` from this folder in the stock `python:3.12-alpine` image, so it also works as a Dockge stack.
For a step-by-step deployment with checks (which an agent on the server can follow too), see **[DEPLOY.md](DEPLOY.md)**.

**Without Docker** (Python ≥ 3.9):

```bash
ADMIN_TOKEN=change-me python3 server.py
```

To run it as a service instead, see `eldorado-tracker.service`.

Then open http://localhost:8095, paste an Eldorado link into the box at the top, and enter the admin token when asked. The browser remembers it.

### Make it public with your Cloudflare Tunnel

In the Cloudflare Zero Trust dashboard, go to **Networks → Tunnels → your tunnel → Public hostname → Add**: pick a subdomain, Service `HTTP`, URL `localhost:8095`. If cloudflared runs in Docker, see DEPLOY.md step 5.
If you use a config file instead:

```yaml
ingress:
  - hostname: prices.example.com
    service: http://localhost:8095
```

## Supported links

| Page type | Example | Tracked as |
|---|---|---|
| Currency `/g/` | `…/buy-wow-gold/g/0-0-0?te_v0=EU&te_v1=Area%2052&te_v2=Horde` | WoW Gold — EU · Area 52 · Horde (per 1K) |
| Top-up `/t/` | `…/fortnite-vbucks/t/16?attribute_value_id=2400vbucks` | Fortnite V-Bucks — 2400 V-Bucks |

| G2G product | `…g2g.com/categories/fn-top-up/offer/group?fa=…&region_id=…` | Fn — PC - Epic > 2,400 V****** (rename it, G2G masks the word) |
| G2G gold | `…g2g.com/categories/wow-gold/offer/group?fa=…&region_id=…` | WoW Gold — Area 52 [US] - Horde (per 1K) |

On Eldorado, copy the link **after** choosing the server or amount, because those choices are part of the URL.
| FunPay | `…funpay.com/en/lots/928/` + filters you pick on the page | Fortnite V-Bucks — Officially (recommended) · By logging in to the account · 2400 V-Bucks |

![FunPay filter picker (test data)](docs/funpay-picker.png)

**FunPay** links don't contain filters: FunPay puts every offer of a category on one page and filters it in your browser. So after you paste a `/lots/…/` link, the page shows FunPay's own filters (platform, top-up type, how you receive it, amount) with offer counts, and you pick them there. The server then downloads the category page (one ~4 MB request, shared by every FunPay listing on that page) and filters the offers itself. Offers filed under "other amount" still count if their amount matches. Currency pages (`/chips/`) aren't supported yet.

On G2G, click a specific product card first. A plain category link (`/categories/fn-top-up`) mixes every product together, so it's rejected.
Item (`/i/`) and account (`/a/`) pages are rejected: each one lists many different things, so one price line for the page wouldn't mean anything.

## Settings (environment variables)

| Variable | Default | |
|---|---|---|
| `CURRENCY` | `HUF` | Currency Eldorado quotes prices in (sent as its currency cookie) |
| `REFRESH_MINUTES` | `10` | A visit refreshes listings older than this |
| `BACKGROUND_MINUTES` | `0` | `>0` also collects on a timer when nobody visits, for a gap-free graph |
| `REFRESH_COOLDOWN_MINUTES` | `5` | The page's **Refresh** button re-fetches every listing at once, at most this often. The cooldown is shared by all visitors and enforced by the server |
| `ADMIN_TOKEN` | *(empty)* | Required to add, rename or delete. **If empty, anyone can.** |
| `MAX_LISTINGS` | `50` | Maximum number of tracked listings |
| `G2G_COUNTRY` | `HU` | Country G2G uses for availability |
| `HOST_PORT` | `8095` | Localhost port on the host (compose) |
| `PORT` / `HOST` / `DB_PATH` | `8080` / `0.0.0.0` / `./data/prices.db` | Inside the container / when run directly |

## How it gets prices

It calls the same internal JSON endpoints the sites' own pages use.

**FunPay:** the category page HTML. Each offer row carries its filter values as `data-f-*` attributes and its price in `data-s`. Prices are in EUR, USD or RUB, whichever FunPay shows to the server (EUR from a Hungarian IP). They're converted to `CURRENCY` with the ECB's daily rates, or the Bank of Russia's for RUB, since the ECB stopped publishing a rouble rate in 2022. Rates are cached for 6 hours.

**G2G:** `sls.g2g.com/v3/offer/search?seo_term=…&filter_attr=…&region_id=…&currency=HUF&sort=lowest_price`, the cheapest 20 offers, already converted to your currency by G2G.

**Eldorado:**

- currency pages: `/api/predefinedOffers/augmentedGame/offers?gameId=…&category=Currency&tradeEnvironmentValue0=…`
- top-ups: `…/topOffer` and `…/remainingOffers?…&<attribute>=<value>`. The two are merged, and up to 50 offers are checked rather than the 6 the page shows, because the page ranks offers by seller score, not price.

## Product catalog: track one amount on every site

Click **Browse products** to see every amount of a product, with each site's current cheapest price (the cheapest is in yellow). **Track on N sites** adds the matching listing on every site that has that amount, together in one category such as "Fortnite V-Bucks 4500".

How the sites are asked:
- **Eldorado:** the amount list from `/api/library/<gameId>/TopUp/attributes/offers`, the tile prices from `/api/predefinedOffers/topUps/<gameId>/topOffersPrices`
- **G2G:** every product card in the category from `sls.g2g.com/v3/offer/search?group=1` (titles like "PC - Epic > 4,500 V******"). Pick the G2G platform in the table header.
- **FunPay:** the amount filter on the category page, combined with the filters in the catalog entry

Amounts are matched by number. Results are cached for 10 minutes.

Products live in `catalog.json`. To add one, copy the Fortnite entry and fill in where the product lives on each site, leaving out sites that don't sell it. The `//` comments here are only explanations; JSON doesn't allow them, so leave them out of the real file:

```jsonc
"fortnite-vbucks": {
  "name": "Fortnite V-Bucks", "unit": "V-Bucks",
  "eldorado": { "gameId": "16", "seoAlias": "fortnite-vbucks" },       // from …eldorado.gg/fortnite-vbucks/t/16
  "g2g": { "seoTerm": "fn-top-up", "platforms": ["PC - Epic", "Xbox"] }, // from …g2g.com/categories/fn-top-up; platform order = preference
  "funpay": { "lots": 928, "filters": { "f-type2": "Официально (рекомендуется)", "f-obtaining": "С заходом на аккаунт" },
              "filtersLabel": "Officially · By logging in" }           // filter values exactly as in FunPay's page (Russian)
}
```

`unit` must appear in Eldorado's option names (e.g. "4500 V-Bucks"), which keeps "Fortnite Crew" options out. Only top-up style products (`/t/` on Eldorado) work in the catalog for now. Restart the container after editing.

## Comparing sites

Use **Browse products** (above), or do it by hand: open a listing, click **Set category**, and type a name. Use the same name for the matching listing on the other site.
The group view lists them cheapest first, shows how much more expensive each one is than the best, and overlays their cheapest prices on one chart.
If the listings use different currencies, they're compared in USD. If their units differ (e.g. per 1K vs per 1), the page warns you.

These endpoints are undocumented and can change. If a listing shows **⚠ error**, the detail view shows the reason. A `403`/`503` usually means Cloudflare is blocking the server's requests.

## Notes

- Graphs only have points when someone visited, or on the timer if `BACKGROUND_MINUTES` is set. Gaps longer than 6 hours are drawn as breaks, not flat lines.
- Back up the data by copying `data/prices.db`. It's safe to copy while the server is running (WAL mode).
- The companion userscript (`userscript/eldorado-price-tracker.user.js`) records prices locally in your own browser while you browse **Eldorado, G2G and FunPay**: Eldorado listing pages, G2G product pages (it also asks G2G for the cheapest-first list, since the page sorts by "recommended"), and FunPay category pages once you pick at least one of FunPay's filters (it records the offers matching your filters, and again when you change them). One panel shows all three, each with its own colour and icon (◆ Eldorado, ■ G2G, ● FunPay), and has the same charts as the page. Starred listings are re-checked with your logins at most every 10 minutes while a tab of any of these sites is open, other sites' listings included. The script keeps its old name on purpose: renaming a userscript makes your manager install it as a new script without your recorded data.
- **Userscript server sync** (optional, off by default): in the script's panel, press **Server sync** and enter your server's address and `ADMIN_TOKEN`. Opening a listing page your server tracks (an Eldorado listing, a G2G product page, or a FunPay category with the same filters picked) then makes the server refresh it (at most every 2 minutes per listing), and untracked pages get a **Track on my server** button. The server fetches the prices itself, so the data matches its other snapshots. The token stays in your browser's userscript storage and is left out of JSON exports.

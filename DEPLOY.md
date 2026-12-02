# Deploying on the home server (written so an agent can follow it)

Target: the S920 home server. The app tracks Eldorado.gg and G2G prices. It already runs a Docker stack managed with Dockge
and a Cloudflare Tunnel. The goal is to run the tracker as a Docker Compose stack
on `127.0.0.1:8095` and publish it through the existing tunnel.

**Rules for the agent**
- Do the steps in order. Run each **Check**, and if it fails, stop and report the exact output.
- Stop and ask the human at every **👤 HUMAN** step. Don't work around those steps.
- Don't touch other containers or stacks, and don't restart or reconfigure `cloudflared` or the tunnel yourself.
- Never print `ADMIN_TOKEN` except once at the end, in the final report to the human.
- Disk on the OS drive is tight: no image builds, and don't pull images other than `python:3.12-alpine`.

---

## 0. Pre-flight: can this server reach Eldorado at all?

This decides whether the project works here, so it goes first.

```bash
curl -s -o /tmp/eld.json -w "%{http_code}\n" \
  -H 'Accept: application/json' \
  -H 'User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' \
  -H 'Cookie: eldoradogg_currencyPreference=HUF; eldoradogg_locale=en-US' \
  'https://www.eldorado.gg/api/predefinedOffers/augmentedGame/offers?gameId=70&category=Currency&pageIndex=1&pageSize=3'
head -c 300 /tmp/eld.json; echo
```

**Check:** prints `200`, and the JSON contains `"results"` and `"currency":"HUF"`.

Same test for G2G:

```bash
curl -s -o /tmp/g2g.json -w "%{http_code}\n" -H 'Accept: application/json' -H 'Origin: https://www.g2g.com' \
  -H 'User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' \
  'https://sls.g2g.com/v3/offer/search?seo_term=wow-gold&filter_attr=lgc_2299_platform:lgc_2299_platform_40012&region_id=dfced32f-2f0a-4df5-a218-1e068cfadffa&page_size=3&group=0&currency=HUF&country=HU&sort=lowest_price&v=v2'
head -c 300 /tmp/g2g.json; echo
```

**Check:** prints `200`, and the JSON contains `"converted_unit_price"`. If only G2G fails, carry on: Eldorado still works. Just include the failure in the report.

And FunPay (a ~4 MB HTML page), plus the ECB exchange-rate feed it needs:

```bash
curl -s -o /tmp/fp.html -w "%{http_code}\n" -H 'Accept-Language: en-US,en;q=0.9' \
  -H 'User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' \
  'https://funpay.com/en/lots/928/'
grep -o 'class="tc-item' /tmp/fp.html | wc -l          # number of offers, expect > 100
grep -o 'class="unit">[^<]*' /tmp/fp.html | sort | uniq -c   # currency symbol FunPay shows the server
curl -s -o /dev/null -w "%{http_code}\n" https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml
```

**Check:** `200`, many offers, and `200` from the ECB. Report which currency symbol FunPay used (€, $ or ₽). If it's ₽, also check `curl -s -o /dev/null -w "%{http_code}\n" https://www.cbr-xml-daily.ru/daily_json.js` returns `200`.
`403`/`503` or an HTML page means Cloudflare is blocking the server. Stop and report it, because nothing after this step will work.

## 1. Get the code

The repo is private: `github.com/gabors0/eldorado-price-tracker`.

Find where Dockge keeps its stacks (usually `/opt/stacks`):

```bash
docker inspect dockge --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' 2>/dev/null | grep -i stack
```

Use the host path from that output as `STACKS`, or `/opt/stacks` if it shows nothing. Then clone:

```bash
cd "$STACKS" && git clone https://github.com/gabors0/eldorado-price-tracker.git eldorado-tracker
```

If the clone fails with an authentication error → **👤 HUMAN:** the server needs read access to the private repo. Pick one and report back which:
- (recommended) Create a read-only deploy key: `ssh-keygen -t ed25519 -f ~/.ssh/eldorado_deploy -N ""` and give the human the contents of `~/.ssh/eldorado_deploy.pub`. They add it under the repo's Settings → Deploy keys. Then clone with
  `GIT_SSH_COMMAND='ssh -i ~/.ssh/eldorado_deploy' git clone git@github.com:gabors0/eldorado-price-tracker.git eldorado-tracker`
  and run `git -C eldorado-tracker config core.sshCommand 'ssh -i ~/.ssh/eldorado_deploy'` so later pulls work.
- or `gh auth login` if the GitHub CLI is installed.

**Check:** `ls "$STACKS/eldorado-tracker"` shows `docker-compose.yml server.py index.html`.

If `$STACKS` isn't writable for this user, stop and ask the human. Don't use sudo unless they say so.

## 2. Configure

```bash
cd "$STACKS/eldorado-tracker"
cp .env.example .env
TOKEN=$(openssl rand -hex 16)
sed -i "s/^ADMIN_TOKEN=.*/ADMIN_TOKEN=$TOKEN/" .env
sed -i "s/^PUID=.*/PUID=$(id -u)/; s/^PGID=.*/PGID=$(id -g)/" .env
mkdir -p data
```

Check that the host port is free:

```bash
ss -ltn | grep -q ':8095 ' && echo "8095 TAKEN" || echo "8095 free"
```

If it's taken, pick another free port and set it as `HOST_PORT` in `.env`.

## 3. Start it

```bash
docker compose up -d
sleep 8
docker compose ps
docker compose logs --tail 20
```

**Check:** the logs contain `Eldorado tracker on http://0.0.0.0:8080 ... admin-token=set`, and
`curl -s http://127.0.0.1:8095/api/listings` returns JSON starting with `{"listings": [`.

If Docker access is denied (this agent may only have access through a Docker socket proxy), check `echo $DOCKER_HOST`. If it still doesn't work, stop. **👤 HUMAN** can deploy the stack from the Dockge UI instead: open Dockge, choose the `eldorado-tracker` stack it finds in its stacks folder, and press Deploy.

## 4. Smoke test with a real listing

```bash
source .env
curl -s -X POST http://127.0.0.1:${HOST_PORT}/api/listings \
  -H "X-Admin-Token: $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://www.eldorado.gg/fortnite-vbucks/t/16?attribute_value_id=2400vbucks"}'
echo; docker compose logs --tail 5
```

**Check:** the response contains `"name": "Fortnite V-Bucks — 2400 V-Bucks"` and a `"last"` object with a `min` price in HUF.
The logs show `[added]: min …`. If you get `"last_error"` instead, report its text.

## 5. Publish through the Cloudflare Tunnel

Find out how the tunnel runs:

```bash
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Networks}}' | grep -i cloudflared
systemctl is-active cloudflared 2>/dev/null
ls /etc/cloudflared/config.yml ~/.cloudflared/config.yml 2>/dev/null
```

Then work out the service URL the tunnel should point at:

- **cloudflared runs on the host** (systemd): `http://localhost:8095`.
- **cloudflared runs in Docker:** `localhost` inside its container isn't the host, so connect the tracker to cloudflared's network instead. Add this to `docker-compose.yml`, using the network name from the `docker ps` output:

  ```yaml
  # under the eldorado-tracker service:
      networks: [default, tunnel]
  # at the end of the file:
  networks:
    tunnel:
      external: true
      name: <cloudflared's network>
  ```

  Run `docker compose up -d` again. The service URL is then `http://eldorado-tracker:8080`.

**👤 HUMAN:** add the public hostname. Give the human the service URL you worked out and these steps.
- **If the tunnel is managed in the dashboard** (started with `--token`, which is the usual setup): Cloudflare Zero Trust → Networks → Tunnels → the tunnel → Public hostname → Add. Pick a subdomain (e.g. `prices`) and the domain. Set Type `HTTP` and URL = the service URL above.
- **If the tunnel uses a `config.yml`:** add an ingress rule *above* the final catch-all `- service: http_status:404`:
  `- hostname: prices.<domain>` / `service: <service URL>`. Then the human restarts cloudflared.

**Check (after the human confirms):** `curl -s -o /dev/null -w "%{http_code}\n" https://prices.<domain>/` prints `200`.

## 6. Final report to the human

Report:
- the public URL
- the `ADMIN_TOKEN`, which the human enters in the web page the first time they add a listing
- the result of the step 4 smoke test (listing name and price)
- the stack folder path

---

## Day-2 operations

| Task | Command (in the stack folder) |
|---|---|
| Update to the latest code | `git pull && docker compose up -d --force-recreate` |
| Logs | `docker compose logs -f` |
| Backup | `cp data/prices.db ~/prices-$(date +%F).db` (safe while running) |
| Collect even with no visitors | set `BACKGROUND_MINUTES=30` in `.env`, then `docker compose up -d` |
| Stop | `docker compose down` (the data in `./data` stays) |

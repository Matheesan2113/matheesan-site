# food-api

Small server-side restaurant lookup proxy behind the unlisted `/food/editor/` workbench.

```
browser (/food/editor/ on matheesan.ca)
        │  POST https://food-api.matheesan.ca/lookup  { query, city, area, lat?, lon?, mode? }
        ▼
Nginx Proxy Manager (VM525, public + wildcard cert)
        │  http://food-lookup:8788 on media-network
        ▼
food-lookup container (Node 22, no runtime deps)
        ├─▶ Google Places API (New) Text Search / Nearby Search   (primary)
        └─▶ OpenStreetMap Nominatim                              (fallback)
```

The Google Places key lives only in the container environment
(`/opt/stacks/food-lookup/.env`, root:root.600 on VM525, sourced from the
existing `GOOGLE_PLACES_API_KEY` in `/var/lib/orca/.config/matheesan-food/env`
on VM505). It is never in git, the static site, browser JS, responses, or logs.

## Endpoints

### `POST /lookup`

Request JSON (POST keeps search terms and any private card pin out of access-log
URLs):

| Field | Type | Notes |
| --- | --- | --- |
| `query` | string | restaurant name (max 100 chars) |
| `city` | string | optional city/area hint or browse location (max 100) |
| `area` | string | optional second location part (max 100) |
| `lat`, `lon` | numbers | optional pin (used for nearby browse / city bias) |
| `mode` | `"find"` \| `"nearby"` | `find` with a query = Text Search; empty query = nearby browse |
| `radius` | number | optional metres, clamped 100–50000 |

At least one of `query`, `city`/`area`, or `lat`+`lon` is required.

Response:

```json
{
  "source": "google-places",
  "cached": false,
  "results": [
    {
      "id": "ChIJ...",
      "source": "google",
      "name": "Example Restaurant",
      "address": "12 Example St, Scarborough, ON A1B 2C3, Canada",
      "city": "Toronto",
      "area": "Scarborough",
      "cuisine": "Sri Lankan",
      "type": "Sri Lankan restaurant",
      "lat": 10.123456,
      "lon": 20.654321,
      "placeId": "ChIJ..."
    }
  ],
  "notice": "Google Places is unavailable right now; showing OpenStreetMap results."
}
```

- `city`/`area` bias Text Search (appended to the query plus a 30 km
  `locationBias` circle around the Nominatim-geocoded centre) and are used to
  geocode the centre for Nearby Search.
- A card pin from a private review CSV or the optional pin field takes priority
  over city geocoding: 1.5 km Nearby Search ranked by distance, or a 20 km
  `locationBias` for a text search.
- Nearby Search includes restaurants, cafes, bakeries, bars, takeaway and
  delivery, and drops listings whose primary type is clearly not a food venue
  (hotel, night club, market, etc.).
- When Google is unavailable (no key, 401/403/429, quota/cap reached) the
  response comes from OSM/Nominatim with `source: "osm"` and a short `notice`.
  Nominatim requests are serialized to at most one per 1.1 s with a descriptive
  `User-Agent`.

### `GET /health`

Returns `{ ok, service, googleConfigured, googleAvailable, placesCallsToday,
placesDailyCap, cacheEntries }` and nothing secret.

## CORS and abuse controls

- CORS is limited to `https://matheesan.ca`, `https://www.matheesan.ca` and
  localhost (`http://localhost:<port>`, `http://127.0.0.1:<port>`). Override the
  exact list with `FOOD_LOOKUP_ALLOWED_ORIGINS`; localhost can be disabled with
  `FOOD_LOOKUP_ALLOW_LOCALHOST=0`.
- Per-IP sliding window: `FOOD_LOOKUP_RATE_LIMIT` (default 180 requests /
  10 minutes; `429` + `Retry-After`).
- Body limit 4 KB, JSON validation, `no-store` responses, no query/body logging.
- Identical concurrent requests share one in-flight promise.

## Caching and cost caps

- Every successful Google/OSM lookup is cached on disk in
  `/opt/stacks/food-lookup/data/cache.json` (created mode 600, directory 700)
  for 30 days (Google) / 14 days (OSM). Geocoded city/area centres are cached
  for 90 days. Cache hits are free and still served after the daily cap.
- Billable Google Places calls are capped per UTC day with
  `FOOD_LOOKUP_DAILY_CAP` (default 250); when reached, lookups fall back to OSM.
- Fatal/rate-limit Google errors (401/403/429, API disabled/key/quota) disable
  Google for 15 minutes and fall back to OSM instead of retrying on every
  request.
- Text Search asks for at most 8 results, Nearby Search at most 10, with a
  narrow `X-Goog-FieldMask` (id, displayName, formattedAddress,
  addressComponents, location, primaryType, primaryTypeDisplayName, types).

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `GOOGLE_PLACES_API_KEY` | — | server-side Places key; absent ⇒ OSM-only |
| `FOOD_LOOKUP_HOST` | `127.0.0.1` | bind address (container uses `0.0.0.0`) |
| `FOOD_LOOKUP_PORT` | `8788` | listen port |
| `FOOD_LOOKUP_CACHE_FILE` | `~/.cache/matheesan-food-lookup/cache.json` | private cache path (container uses `/data/cache.json`) |
| `FOOD_ENV_FILE` | `~/.config/matheesan-food/env` | private env file read for local runs when the key is not exported |
| `FOOD_LOOKUP_ALLOWED_ORIGINS` | matheesan.ca + www | comma-separated exact origins |
| `FOOD_LOOKUP_ALLOW_LOCALHOST` | `1` | allow `http://localhost:<port>` / `127.0.0.1` |
| `FOOD_LOOKUP_RATE_LIMIT` | `180` | per-IP requests per window (`0` disables) |
| `FOOD_LOOKUP_RATE_WINDOW_MS` | `600000` | per-IP window |
| `FOOD_LOOKUP_DAILY_CAP` | `250` | billable Google Places calls per UTC day |
| `FOOD_LOOKUP_CACHE_TTL_DAYS` | `30` | Google cache TTL |
| `FOOD_LOOKUP_OSM_CACHE_TTL_DAYS` | `14` | OSM cache TTL |
| `FOOD_LOOKUP_GEOCODE_TTL_DAYS` | `90` | Nominatim geocode cache TTL |
| `FOOD_LOOKUP_TEXT_RESULTS` | `8` | Text Search result cap (1–10) |
| `FOOD_LOOKUP_NEARBY_RESULTS` | `10` | Nearby Search result cap (1–20) |

## Run locally

Requires Node 22+ (no npm dependencies for the proxy itself).

```bash
# On VM505 (reads ~/.config/matheesan-food/env) or with the key exported:
npm run food:lookup            # http://127.0.0.1:8788
# or
set -a; . /var/lib/orca/.config/matheesan-food/env; set +a
node food-api/server.mjs
```

In the Astro dev server (`npm run dev`, `http://localhost:4321/food/editor/`) the
editor automatically calls `http://localhost:8788/lookup`; the proxy allows
localhost origins. If you serve the editor on another localhost port it still
works. Test the proxy directly:

```bash
curl -sS -X POST http://127.0.0.1:8788/lookup \
  -H 'content-type: application/json' -H 'origin: http://localhost:4321' \
  -d '{"query":"Example Restaurant","city":"Toronto"}'
```

Without a key the same request returns `source: "osm"` with a notice — useful
for checking the fallback offline.

## Tests

```bash
npm run test:lookup   # food-api/test/lookup.test.mjs + scripts/test-food-lookup.mjs (offline, mocked fetch)
npm run test:editor   # build first; jsdom editor harness incl. lookup UI/autofill/export tests
```

The proxy tests are fully offline (fake Google Places/Nominatim responses) and
cover CORS, city bias, pins, caching (memory + disk across restarts), daily cap
fallback, error fallback, validation, rate limiting and key non-leakage.

## Deploy (VM525, behind Nginx Proxy Manager)

Production is a container on VM525 (`core-docker`) attached to the existing
`media-network`, proxied by NPM as `food-api.matheesan.ca` (public host cloned
from host 2 / jellyfin, wildcard `*.matheesan.ca` cert) and published in
Route53 as an A record to the WAN IP.

Files on VM525:

- `/opt/stacks/food-lookup/` — this directory's `Dockerfile`,
  `.dockerignore`, `docker-compose.yml`, `server.mjs`, `lookup.mjs`
- `/opt/stacks/food-lookup/.env` — root:root 0600, only
  `GOOGLE_PLACES_API_KEY=...` (never committed)
- `/opt/stacks/food-lookup/data/cache.json` — private lookup/geocode cache,
  owned by uid 1000 (container `node` user)
- backups under `/opt/stacks/food-lookup.backups/<UTC stamp>/`

Deploy tooling lives in the private homelab repo:

- `scripts/npm-host-edit.js` — clones NPM proxy host 2 to
  `food-api.matheesan.ca -> food-lookup:8788` (backs up row/conf under
  `/data/claude-backups/<stamp>/`; undo: `disable <newHostId>`)
- `scripts/route53-upsert.py` — runs inside the NPM container to upsert the
  public A record using NPM's Route53 certificate credentials
- `scripts/ddns-route53.py` (VM505 `~/dynamic-dns/update_dns.py`) — `PUBLIC`
  must include `food-api` so the A record follows WAN IP changes
- `scripts/router-dns-overrides.sh` (router dnsmasq) — `HOSTS` must include
  `food-api` so LAN clients resolve to NPM `10.0.30.10` (hairpin NAT from LAN
  to the WAN IP times out; split DNS is required for the editor on home Wi-Fi)

Step-by-step from a machine with the homelab worker key (or root):

1. Build the code archive from this repo:
   ```bash
   tar -czf food-lookup-code.tar.gz -C food-api \
     Dockerfile .dockerignore docker-compose.yml server.mjs lookup.mjs
   ```
2. Extract only `GOOGLE_PLACES_API_KEY` from
   `/var/lib/orca/.config/matheesan-food/env` into a mode-600
   `food-lookup.env` (`GOOGLE_PLACES_API_KEY=...`). Never print it.
3. Stage `food-lookup-code.tar.gz`, `food-lookup.env`, `deploy/vm525-apply.sh`
   (as `orca-stage/food-lookup-apply.sh`), homelab
   `scripts/npm-host-edit.js` and `scripts/route53-upsert.py` to VM525
   `~/orca-stage/` and run `sudo /usr/local/bin/orca-worker-gate --apply
   food-lookup-apply.sh` (or run the apply script as root on VM525).
4. The apply script installs the env file (0600 root), extracts the stack,
   builds/starts the container, waits for its healthcheck and verifies
   `googleConfigured: true`, clones the NPM host if `food-api.matheesan.ca`
   is not already present, and upserts `food-api.matheesan.ca` → current
   public IPv4 via `route53-upsert.py`.
5. Remove the staged `food-lookup.env` from `~/orca-stage/`. Verify:
   ```bash
   curl https://food-api.matheesan.ca/health
   curl -X POST https://food-api.matheesan.ca/lookup \
     -H 'content-type: application/json' -H 'origin: https://matheesan.ca' \
     -d '{"query":"Example Restaurant","city":"Toronto"}'
   ```
   From the home LAN, `nslookup food-api.matheesan.ca` should return
   `10.0.30.10`; from the public internet it returns the WAN IP.

The editor's build-time endpoint is in `src/data/food-lookup.json`
(`https://food-api.matheesan.ca/lookup`). Key rotation: update
`/opt/stacks/food-lookup/.env` from the VM505 env file and run
`docker compose -f /opt/stacks/food-lookup/docker-compose.yml up -d --force-recreate`
on VM525 (or re-run the apply script). No rebuild of the static site is needed
for a key change.

> **Live deploy note (2026-12-22):** the live router dnsmasq override and the
> VM505 `~/dynamic-dns/update_dns.py` `PUBLIC` list were updated for `food-api`
> (with backups). The private homelab repo copies of
> `scripts/router-dns-overrides.sh` and `scripts/ddns-route53.py` should mirror
> `food-api` in their lists so future apply/redeploy runs keep the override and
> DDNS coverage.

## Privacy

- The browser sends only the typed query/city (and any pin you enter or load
  from a private review CSV) to this proxy; no cookies, no credentials, no
  browser-side Google/OSM requests.
- Requests use POST bodies so access logs do not contain search terms or
  coordinates. The server does not log request bodies/queries.
- The proxy returns public restaurant data; the editor stores picked
  `googlePlaceId`/`lat`/`lon`/address only in its browser `localStorage` and
  never exports them in `food.json` (the public schema is unchanged). The
  lookup cache on VM525 contains only Google/OSM results, not card metadata.

# Food & restaurants: Immich → list → site → Beli

**Status (2026-12-14):** page, importer, refresh script and exports are in place; the public page
uses clearly marked sample want-to-go rows. The Immich API key in `/opt/stacks/dashboard/.env` on
VM525 was **present but empty** on 2026-12-14, so the real import has not run yet. Create a key
(Immich → Account Settings → API Keys), then run the import once (below).

## What lives where

| Path | Committed? | Contents |
| --- | --- | --- |
| `src/pages/food.astro` | yes | `/food/` page: Been vs Want, grouped by city |
| `src/components/Life.astro` | yes | "recently eaten" strip (last 5 `been` places, data-driven) |
| `src/data/food.json` | yes | the public list. Month precision only: `YYYY-MM` |
| `scripts/food-import.mjs` | yes | Immich search → EXIF → cluster → Nominatim → dedupe → exports |
| `scripts/food-refresh.sh` | yes | import + commit + push `src/data/food.json` |
| `.food-import/beli-import.csv` | **no** (gitignored) | name, address, city, first/last visit, status, note |
| `.food-import/google-maps-want.csv` | **no** (gitignored) | name, address for the want-to-go list |
| `.food-import/food-review.csv` | **no** (gitignored) | photos with no GPS / no confirmable venue |
| `.food-import/{asset,nominatim}-cache.json` | **no** (gitignored) | importer caches |

Privacy rule: the repo is public, so `food.json` contains **no coordinates, no addresses and no
exact dates** — only city/area, month-level visits, and venue names. Exact dates and addresses are
only in the gitignored `.food-import/` exports. Photos that reverse-geocode to a home/residential
address with no venue name are never guessed onto the page; they land in `food-review.csv`.

## The flow

1. `POST /api/search/smart` on Immich with the query `food` (env `--query`). Up to `--limit` assets.
   If the ML service is down the script stops instead of writing a partial list; `--recent N` is an
   explicit fallback that scans recent assets (and can include non-food photos).
2. `GET /api/assets/:id` for each asset, reading `exifInfo.dateTimeOriginal`, `latitude`,
   `longitude`. Results are cached in `.food-import/asset-cache.json` for 7 days.
3. GPS photos are clustered within `--radius` metres (default 80 m), sorted by date.
4. Each cluster centroid is reverse-geocoded through Nominatim (`format=jsonv2`,
   `addressdetails`, `extratags`, `namedetails`), at most one request per 1.1 s, cached in
   `.food-import/nominatim-cache.json`. Use `NOMINATIM_URL` to point at another instance.
5. A cluster becomes a place only when Nominatim returns a **name** and a food venue type
   (restaurant, cafe, fast_food, bar, pub, bakery, ice cream, food court, …). Clusters with no
   name, a residential type, or a failed lookup go to review instead.
6. Places are deduped by normalised name + city. One row per place, with the earliest and latest
   photo month. Hand-added `want` rows in `food.json` are preserved across imports; sample rows are
   dropped once a real import finds at least one place.
7. Outputs are written atomically.

Run it:

```bash
# On VM505 (or any host that can reach Immich), in a checkout of matheesan-site:
export IMMICH_API_KEY='...'          # read-only key, never commit it
node scripts/food-import.mjs --dry-run
node scripts/food-import.mjs
```

Options: `--query`, `--limit`, `--months`, `--radius`, `--recent`, `--out`, `--out-dir`,
`--dry-run`, `--allow-shrink`, `--verbose`, `--help`.

### Immich API key

Create it in Immich → **Account Settings → API Keys**. Read-only asset access is enough for
search + EXIF. The key can read the whole library, so treat it as a secret.

Two supported places to keep it:

- **VM505, user service (recommended):** `~/.config/matheesan-food/env`, mode `600`:
  ```sh
  IMMICH_API_KEY=...
  ```
  `scripts/food-refresh.sh` reads `FOOD_ENV_FILE` or this path.
- **VM525:** the key is meant to live in `/opt/stacks/dashboard/.env` (root-only). A root timer can
  source that file, or copy the value into the service user's `~/.config/matheesan-food/env` once.
  Do not run the import as root just for this; the import only needs network + the repo.

If the value is empty, the importer exits with a clear error and changes nothing.

## Beli and Google Maps: what the exports can and cannot do

**Beli has no official import.** There is no supported API or bulk-import file. The practical path:

- `beli-import.csv` is a clean canonical list with `name,address,city,first_visit,last_visit,
  status,note`. Use it as the source of truth while adding places in Beli by hand, or paste it into
  a spreadsheet and work through it. Want-to-go rows have empty visit dates.
- `google-maps-want.csv` is `name,address` for the want-to-go rows. Saved Google Maps pins can seed
  Beli's **want-to-try** only, and even that is unofficial/manual. Google Maps also has no official
  CSV list import — use the CSV as a checklist to search/add pins, or paste it into a personal
  spreadsheet/script.
- **Visited and rankings are manual.** Do not expect an import to reproduce Beli's rankings; the
  export deliberately contains no invented ratings.

## Photos without GPS (and Google Timeline)

The importer groups photos without GPS by date and writes them to
`.food-import/food-review.csv` (`kind=no-gps`, one row per date, with a photo count). They are not
placed on the map or guessed into a restaurant. To use them later:

- Add the place manually to `food.json` as `status: "want"`/`"been"` with the correct city, or
- Keep a Google Timeline export and match dates/places by hand, or
- Extend `scripts/food-import.mjs` with a Timeline reader (the review CSV's `date` column is the
  join key). No Timeline parser is included yet.

## Adding a want-to-go entry

Edit `src/data/food.json` and add an object to `places`:

```json
{
  "id": "pai-northern-thai",
  "name": "Pai Northern Thai Kitchen",
  "city": "Toronto",
  "area": "Entertainment District",
  "cuisine": "Thai",
  "status": "want",
  "firstVisit": null,
  "lastVisit": null,
  "note": "Recommended by three different people.",
  "link": "https://www.paitoronto.com/",
  "source": "manual"
}
```

Rules:

- `status` is `been` or `want`; `source: "manual"` keeps the row when the importer runs.
- `firstVisit`/`lastVisit` are `YYYY-MM` (or `null`). Never invent a visit.
- `id` must be unique; `link` must start with `http://` or `https://`.
- Optional `address` is used only in the gitignored CSVs, not rendered on the page.
- Omit `sample` for real rows. Rows with `"sample": true` are placeholders and are removed
  automatically once the importer finds real `been` places.

Commit the change. The Pages workflow rebuilds on push; no import run is needed for a manual row.

## Refresh automatically

The refresh must run on a homelab host that can reach Immich. **Do not add a GitHub Action for this**
— GitHub runners cannot reach `10.0.30.11`.

`scripts/food-refresh.sh`:

1. loads `FOOD_ENV_FILE` (default `~/.config/matheesan-food/env`),
2. takes `.food-import/refresh.lock` (no overlapping runs),
3. requires a clean `main` checkout, fast-forwards from `origin/main`,
4. runs the importer,
5. commits `src/data/food.json` and pushes to `main` (the site deploys from that push).

Use a dedicated checkout, for example `/srv/matheesan-site` on VM505, owned by the service user,
with push access (deploy key or a credential helper).

### systemd timer (VM505)

```ini
# /etc/systemd/system/matheesan-food-import.service
[Unit]
Description=Import Immich food photos into matheesan-site
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=orca
WorkingDirectory=/srv/matheesan-site
Environment=FOOD_ENV_FILE=/home/orca/.config/matheesan-food/env
ExecStart=/usr/bin/bash /srv/matheesan-site/scripts/food-refresh.sh
# keep the last run's output
StandardOutput=journal
StandardError=journal
```

```ini
# /etc/systemd/system/matheesan-food-import.timer
[Unit]
Description=Daily food-list refresh from Immich

[Timer]
OnCalendar=*-*-* 04:17:00
RandomizedDelaySec=15m
Persistent=true
Unit=matheesan-food-import.service

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now matheesan-food-import.timer
systemctl list-timers matheesan-food-import.timer
journalctl -u matheesan-food-import.service -n 50 --no-pager
```

### cron alternative

```cron
17 4 * * * cd /srv/matheesan-site && PATH=/usr/local/bin:/usr/bin:/bin FOOD_ENV_FILE=/home/orca/.config/matheesan-food/env ./scripts/food-refresh.sh >> /home/orca/food-refresh.log 2>&1
```

Manual run with a one-off key:

```bash
cd /srv/matheesan-site
IMMICH_API_KEY='...' FOOD_SKIP_GIT=1 node scripts/food-import.mjs --dry-run
```

`FOOD_SKIP_GIT=1` imports without touching git (useful for a first look). `--dry-run` is forwarded
to the importer and never commits.

## Troubleshooting

- **`IMMICH_API_KEY is not set`** — export it or put it in `FOOD_ENV_FILE` (mode 600).
- **`No assets returned by smart search`** — check Immich's machine-learning container; try
  `--query "restaurant"` or the explicit `--recent 100` fallback.
- **Everything landed in review** — Nominatim may be unreachable or rate-limiting. The cache makes
  a retry cheap; check `user-agent` and the 1 req/s limit.
- **A real restaurant is missing** — it may have no OSM name or be tagged as a non-food venue.
  Add it manually as a `been` row (without a rating) or improve the OSM data.
- **Home photos showing up** — they should not: unnamed/residential clusters go to review. If a
  named venue resolves to a home address, fix OSM or remove the row.

## Data shape

```json
{
  "schema": 1,
  "updated": "2026-12-14",
  "generatedFrom": "immich | sample",
  "places": [
    {
      "id": "pai-northern-thai",
      "name": "Pai Northern Thai Kitchen",
      "city": "Toronto",
      "area": "Entertainment District",
      "cuisine": "Thai",
      "status": "been",
      "firstVisit": "2025-06",
      "lastVisit": "2026-01",
      "note": null,
      "link": "https://www.paitoronto.com/",
      "source": "immich | manual",
      "sample": true
    }
  ],
  "review": { "photosWithoutGps": 12, "photosWithoutVenue": 3 }
}
```

`sample` is optional and only present on placeholder rows.

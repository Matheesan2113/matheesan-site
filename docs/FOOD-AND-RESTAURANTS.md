# Food & restaurants: Immich → list → site → Beli

**Status (2026-12-23):** page, importer, refresh script, exports and the `/food/editor/`
workbench are in place; `src/data/food.json` is populated from Immich. The editor preloads the
unresolved review rows from the public `src/data/food-review.json` and the classified places (with
their own Immich thumbnails) from the public `src/data/food-places.json`, so no file upload is
needed. It has unresolved / classified / discarded tabs, shared filters and sorting, mass selection
with bulk actions, a lightbox, per-photo garbage marking and a private `discard.json` that the
importer excludes on the next run. The importer can match photos without GPS against the phone's
Google Timeline export when one is available (the current Pixel export covers 2025-11-28 →
2026-12-14). When `GOOGLE_PLACES_API_KEY` is configured, Timeline-matched visits are resolved with
Google Places Place Details and no-venue GPS clusters try Google Nearby Search before falling back
to OSM/Nominatim. Unresolved cards now have a **Find restaurant** lookup (server-side proxy in
`food-api/`, live at `https://food-api.matheesan.ca/lookup`) that searches Google Places (New) by
name/city or browses nearby restaurants, with an OSM/Nominatim fallback; picking a result autofills
the card. Anything still unresolved stays in review and can be added through the editor.
The importer now runs a **broad, deduped multi-query scan** (36 food/cuisine smart-search queries,
2,000 items per query, page size 1,000, cached across re-runs) by default. It seeds the existing
kept places/review assets first, derives discarded asset IDs from old discarded row/place IDs,
keeps existing `food.json` rows untouched by default, and caps the editor review feed
(`--review-cap`, default 400 rows) so `/food/editor/` stays mobile-friendly.

## What lives where

| Path | Committed? | Contents |
| --- | --- | --- |
| `src/pages/food.astro` | yes | `/food/` page: Been vs Want, grouped by city |
| `src/pages/food/editor.astro` | yes | unlisted `/food/editor/` local-only metadata editor (noindex, not in nav) |
| `src/scripts/food-editor.mjs` | yes | editor client logic: preloaded review cards, optional CSV parse, localStorage, merges, exports |
| `src/scripts/food-lookup.mjs` | yes | browser lookup client: endpoint resolution, request/response normalisation, registered/recent matches |
| `src/styles/food-editor.css` | yes | editor page styles using the site tokens |
| `src/data/food-lookup.json` | yes | public build-time lookup endpoint (`https://food-api.matheesan.ca/lookup`); no secrets |
| `food-api/` | yes | Node lookup proxy (`server.mjs`, `lookup.mjs`, `Dockerfile`, `docker-compose.yml`, tests, `deploy/vm525-apply.sh`); key only in server env |
| `src/components/Life.astro` | yes | "recently eaten" strip (last 5 `been` places, data-driven) |
| `src/data/food.json` | yes | the public list. Month precision only: `YYYY-MM` |
| `src/data/food-review.json` | yes | public unresolved feed for the editor: `id,kind,date,photos,city,thumbs` (no addresses/coords/placeIds/asset IDs) |
| `public/food-review/` | yes | small public food thumbnails (~256px JPEG) referenced by `food-review.json` |
| `src/data/food-places.json` | yes | public classified feed for the editor: `id,name,city,status,source,thumbs` (no addresses/coords/placeIds/asset IDs) |
| `public/food-places/` | yes | small public place thumbnails (~192px JPEG), up to 4 per place, referenced by `food-places.json` |
| `scripts/food-import.mjs` | yes | Immich search → EXIF → cluster → Google Places → OSM/Nominatim fallback → dedupe → exports |
| `scripts/food-review-preload.mjs` | yes | rebuilds `food-review.json` + `food-places.json` and their `public/` thumbnails from the private files and Immich |
| `scripts/food-refresh.sh` | yes | import + commit + push `src/data/food.json` |
| `.food-import/beli-import.csv` | **no** (gitignored) | name, address, city, first/last visit, status, note |
| `.food-import/google-maps-want.csv` | **no** (gitignored) | name, address for the want-to-go list |
| `.food-import/food-review.csv` | **no** (gitignored) | photos with no GPS / no confirmable venue, plus Timeline columns where matched |
| `.food-import/food-review-rows.json` | **no** (gitignored) | same review rows with private Immich asset IDs, used by the preload script |
| `.food-import/places-assets.json` | **no** (gitignored) | private map of place id → Immich asset IDs (from clustering), used by the preload script |
| `.food-import/{asset,nominatim,venue-fallback,places,search}-cache.json` | **no** (gitignored) | importer caches: assets (full timestamps), OSM geocodes, OSM nearby fallback, every Google Places response (details + nearby), and smart-search query results |
| `/srv/food-import/discard.json` (or `--discard <path>`) | **no** (never committed; `discard.json` is gitignored) | private owner discard list `{ assetIds: [...], rows: [...] }` |

Privacy rule: the repo is public, so `food.json` contains **no coordinates, no addresses and no
exact dates** — only city/area, month-level visits, and venue names. The unresolved feed
`food-review.json` deliberately publishes only food thumbnail paths, exact photo dates, photo
counts, row kind and city hints — **no addresses, no coordinates, no `placeId`s, no asset IDs and no
reasons**. `food-places.json` likewise publishes only id, name, city, status, source and local
thumbnail paths. Place thumbnail filenames end in a short one-way token derived from the asset id
(never the raw id) so the editor can export a per-photo discard without knowing private asset IDs;
the importer derives the same token from each candidate asset. Exact dates with addresses, private
CSVs, caches and `discard.json` stay in gitignored `.food-import/`, `/srv/food-import/` and the
editor's browser-local storage/private downloads. Photos that reverse-geocode to a
home/residential address with no venue name are never guessed onto the public food list; they land
in `food-review.csv` and appear as review cards.

The optional editor **Find restaurant** lookup is the only browser-to-backend call: it POSTs the
typed query/city/area (and a pin the owner enters or loads from a private CSV) to the site's own
lookup proxy, which holds `GOOGLE_PLACES_API_KEY` server-side (never in the repo, static build or
browser JS; see [`food-api/README.md`](../food-api/README.md)). The proxy does not log search
terms/coordinates, restricts CORS to `matheesan.ca` + localhost, caches results and caps billable
Places calls. Picked addresses, `placeId`s and coordinates stay in the editor's browser
`localStorage`; `food-review.json` and `food-places.json` are still private-data free and
`food.json` exports remain unchanged.

## The flow

1. `POST /api/search/smart` on Immich with the default broad query list (`food`, `restaurant`,
   `meal`, `dinner`, `lunch`, `breakfast`, `brunch`, `coffee`, `cafe`, `bakery`, `dessert`, `drink`,
   `cocktail`, `menu`, `pizza`, `sushi`, `burger`, `noodles`, `ramen`, `barbecue`, `steak`, `salad`,
   `sandwich`, `pasta`, `curry`, `dim sum`, `dumpling`, `pho`, `taco`, `ice cream`, `bubble tea`,
   `beer`, `wine`, `street food`, `seafood`, `hot pot`), or `--queries <csv>` / `--query <text>`.
   Each query is paginated up to `--limit` raw items (default 2000) with `--page-size` (default
   1000), and results are deduped by Immich asset id across queries before EXIF fetches (videos are
   skipped). Query results are cached in `.food-import/search-cache.json` for 24 h by default
   (`--search-cache-ttl`, `--no-search-cache`); asset details are cached for 7 days, so re-runs are
   cheap. `--since` / `--until` (YYYY-MM-DD) and `--months` narrow scans by date/year. Existing
   kept place/review assets are always seeded into the candidate list even if a search misses them.
   `--max-assets` can cap the unique candidates processed per run (0 = unlimited). If the ML
   service is down, stale cached query results are used when available; otherwise `--recent N` is
   an explicit fallback that scans recent assets (and can include non-food photos).
2. `GET /api/assets/:id` for each asset, reading `exifInfo.dateTimeOriginal`, `latitude`,
   `longitude`, plus `localDateTime`, `fileCreatedAt` and `exifInfo.timeZone`. Results are cached in
   `.food-import/asset-cache.json` for 7 days with the full UTC timestamp and local wall-clock
   metadata. Old cache entries that only have `date` are re-fetched automatically.
3. If a Timeline file is configured, no-GPS photos whose timestamp falls inside its range are
   resolved to coordinates (see below). GPS photos keep their EXIF coordinates; matching Timeline
   metadata is still recorded to help explain any GPS-no-venue review rows.
4. Photos with coordinates (GPS + Timeline-resolved) are clustered within `--radius` metres
   (default 80 m), sorted by date/time.
5. Each cluster centroid is reverse-geocoded through Nominatim (`format=jsonv2`,
   `addressdetails`, `extratags`, `namedetails`), at most one request per 1.1 s, cached in
   `.food-import/nominatim-cache.json`. Use `NOMINATIM_URL` to point at another instance. OSM
   supplies city/area hints and the fallback venue name.
6. **Google Places (New), when `GOOGLE_PLACES_API_KEY` is set:** Timeline-matched visits
   (`topCandidate.placeId`; home/work visits are skipped earlier) are resolved with Place Details
   (`GET https://places.googleapis.com/v1/places/<placeId>` with fields
   `displayName,formattedAddress,types,location,primaryType`). Only food venues are kept (types
   such as restaurant, cafe, bakery, bar, meal_takeaway, meal_delivery, food, coffee_shop, …).
   Google's display name/address/types are preferred for those clusters; OSM still provides
   city/area and remains the fallback when Google returns no food venue, the key is missing, or a
   call fails. For a GPS cluster still without a confirmable venue, Nearby Search (New)
   (`POST https://places.googleapis.com/v1/places:searchNearby`, max 3 results within
   `--nearest-radius` metres, default 80 m, `rankPreference: DISTANCE`) names the closest food
   place. Nearby `includedTypes` uses `restaurant, cafe, bakery, bar, meal_takeaway,
   meal_delivery`; `food` is a returned type but is rejected by the API as an included type.
   **Cost controls:** every successful response is cached in `.food-import/places-cache.json`
   (details keyed by `placeId`, nearby keyed by rounded coordinates + radius), cache hits are free,
   and network calls are capped at `--places-cap` (default 150) per run. The run summary reports
   call counts split by detail/nearby and a cost proxy (about US$0.017/detail and US$0.032/nearby
   at 2026 list-price order of magnitude; failed calls and cache hits cost nothing). On an API
   error (restricted key, API not enabled, quota) the importer logs the exact error, stops further
   Places calls and continues with OSM only; `--no-google-places` forces OSM-only.
7. If Google Places was unavailable or found nothing, a GPS cluster with no confirmable OSM venue
   uses the Nominatim nearby fallback (bounded to the cluster radius, 1 req/s, closest named food
   venue among restaurant, cafe, fast_food, bar, pub, bakery, ice_cream and food_court;
   `--nearest-radius <m>`, `--no-nearest-venue` to disable; `--nearest-cap` defaults to 40 cluster
   lookups per run, 0 = unlimited, and capped skips are cached so re-runs stay cheap). The public
   Overpass instances are rate-limited/banned from
   VM505, so that fallback uses Nominatim `/search` instead. Clusters that are still unresolved
   (including when the Places or nearest-venue cap is reached) go to review with their
   coordinates, `placeId` and `semanticType` where matched from Timeline.
8. Places are deduped by normalised name + city (and by existing place asset mapping). One row per
   place, with the earliest and latest photo month. **Existing rows in `--out` are kept untouched
   by default** and newly resolved clusters are appended; matching existing places get their new
   private asset IDs appended after their existing ones so current thumbnails stay first.
   Hand-added/editor rows (`source` not `immich`) are preserved across imports for both `want` and
   `been`, deduped by normalised name + city. `--recompute-imported` restores the previous behaviour
   where imported rows refresh their first/last visit months from the scan; sample placeholder rows
   are still dropped once a real import finds at least one place.
9. Review rows are grouped by date/reason (no-GPS) or cluster (no-venue). Previously kept review
   rows are preserved first; then no-venue rows; then newer no-GPS rows up to `--review-cap`
   (default 400 rows, 0 = unlimited). Capped counts are logged and included in the summary. Outputs
   are written atomically.

Run it:

```bash
# On VM505 (or any host that can reach Immich), in a checkout of matheesan-site:
source ~/.config/matheesan-food/env   # exports IMMICH_API_KEY and GOOGLE_PLACES_API_KEY
node scripts/food-import.mjs --dry-run
node scripts/food-import.mjs
```

Options: `--queries`, `--query`, `--limit`, `--page-size`, `--search-cache-ttl`, `--no-search-cache`,
`--max-assets`, `--months`, `--since`, `--until`, `--radius`, `--nearest-radius`,
`--no-nearest-venue`, `--nearest-cap`, `--places-cap`, `--no-google-places`, `--review-cap`,
`--recompute-imported`, `--recent`, `--timeline`, `--no-timeline`, `--timeline-window`, `--discard`,
`--no-discard`, `--out`, `--out-dir`, `--dry-run`, `--allow-shrink`, `--verbose`, `--help`.

### Discard list (`discard.json`)

Garbage stays gone via a private discard file (`{ "assetIds": [...], "rows": [...] }`, generated by
the editor's **download discard.json** button and imported with **import discard.json**). Discard
entries are persisted in the editor's `localStorage` too.

- **`--discard <path>`** (env `FOOD_DISCARD_FILE`) loads the list. The importer also uses
  `/srv/food-import/discard.json` by default when that file exists (same pattern as the Timeline);
  `--no-discard` ignores it. `scripts/food-refresh.sh` passes the default path when the file exists
  (unless `--discard`/`--no-discard` was supplied). Keep it outside the repo, mode 600; never commit
  it.
- **`assetIds`** matches either a raw Immich asset ID or the public photo token from a thumbnail
  filename. Matching assets are skipped before clustering/review, so they never enter `food.json`,
  `food-review.csv`, or the private review rows. A cluster whose remaining assets are all discarded
  disappears.
- **`rows`** matches private review row IDs (`review-…`) and place IDs (the slug used in
  `food.json`, for example `pizza-hut`). Discarded review rows are left out of
  `food-review.csv`/`food-review-rows.json`; discarded places are left out of `food.json` and
  `places-assets.json`. The shrink guard ignores places the owner deliberately discarded. For
  older discard files that only list row/place IDs, the importer also derives the private asset IDs
  from the previous `food-review-rows.json` and `places-assets.json` before EXIF/clustering, so
  discarded photos cannot resurface through a broader scan, a new cluster or a changed row id.
  Backfill `assetIds` into `/srv/food-import/discard.json` (with a private backup) when the owner
  discards rows so the protection survives later review-row rewrites.
- The importer writes `.food-import/places-assets.json` (place id → private Immich asset IDs) for
  every kept place; the preload script uses it for the classified thumbnails.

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

### Google Places API key

`GOOGLE_PLACES_API_KEY` is optional and lives next to `IMMICH_API_KEY` in the same mode-600
`~/.config/matheesan-food/env` on VM505 (the refresh script sources it automatically):

```sh
IMMICH_API_KEY=...
GOOGLE_PLACES_API_KEY=...
```

Enable **Places API (New)** in the Google Cloud project and restrict the key to that API; billing
must be enabled. Never commit the key or put it in the repo. The importer never prints it.

**Cost note:** Place Details calls are made once per unique Timeline `placeId` (cached forever in
`.food-import/places-cache.json`) and Nearby Search calls once per unique coordinate cluster that
would otherwise go to review. `--places-cap` defaults to 150 billed calls per run; cache hits do
not count and cost nothing. The importer logs `placesCalls`, details/nearby split and a USD cost
proxy at the end of each run (and in `--dry-run`). Use `--no-google-places` for an OSM-only dry run, or delete/inspect
the private cache file. If the key is missing, restricted, or the API is not enabled, the importer
logs the exact API error once, stops further Google calls, and continues with OSM only.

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

## Photos without GPS and Google Timeline matching

Photos without GPS are normally grouped by date in `.food-import/food-review.csv`
(`kind=no-gps`, one row per date and reason, with a photo count). If a Google Timeline export is
present, the importer first tries to resolve them to coordinates:

- **CLI/env:** `--timeline <path>`, or `FOOD_TIMELINE_FILE`; the importer also uses
  `/srv/food-import/Timeline_pixel.json` by default when that file exists. `--no-timeline`
  disables matching. `scripts/food-refresh.sh` passes the default path when the file exists (unless
  `--timeline`/`--no-timeline` was supplied).
- **Privacy:** the Timeline export contains personal locations and must stay outside the repo (for
  example `/srv/food-import/Timeline_pixel.json`, mode 600). It is never committed and never
  printed by the importer; only aggregate counts are logged.
- **Timestamp semantics:** Timeline timestamps carry a real UTC offset (for example
  `2026-08-19T13:52:40.865+08:00`). Immich `fileCreatedAt` is the UTC instant, while Immich
  `localDateTime` is local wall time whose trailing `Z` is not a real offset. The importer stores
  the canonical UTC instant and compares absolute instants, so photos taken in another timezone
  still land inside the right visit. Review dates keep the same calendar-date behaviour as before;
  `exifInfo.timeZone` and `localDateTime` are stored for traceability/fallback.
- **Visits:** if a visit contains the photo timestamp, the visit's `placeLocation` coordinates are
  used. When visits overlap (Google's hierarchy levels), the most specific/highest-probability
  visit wins. Visits with `INFERRED_HOME`, `INFERRED_WORK` or `WORK`, whose `placeId` is a
  frequent place labelled `HOME`/`WORK`, or whose location is within the cluster radius of a
  frequent `HOME`/`WORK` place are skipped and the photo stays in review.
- **No visit:** the nearest `timelinePath` point is used when it is within ±30 minutes (override
  with `--timeline-window <minutes>`); otherwise the nearest `rawSignals` position is used. A
  nearby point within the cluster radius of a frequent HOME/WORK place is treated as home/work and
  left in review.
- **Venues:** resolved coordinates enter the normal cluster → Nominatim → venue logic. Visits have
  no names, so Nominatim remains the name source. If no confirmable OSM food venue is found, the
  row goes to review with its lat/lon plus `timeline_source`, `place_id` and `semantic_type`
  columns rather than being dropped.
- **Out of range:** photos outside the Timeline coverage window stay in review as before. In the
  current Pixel export only 2025-11-28 → 2026-12-14 is covered; older photos are not guessed.

`food-review.csv` columns: `kind,date,photos,city,lat,lon,reason,timeline_source,place_id,semantic_type`.
The last three are populated when the cluster was resolved (or enriched) from the Timeline; GPS-only
rows leave them blank. The importer also writes `.food-import/food-review-rows.json` with the same
rows plus `assetIds` (the Immich assets behind each row), which the preload script uses to choose
thumbnails.

### Preloading the editor (`food-review.json` + `food-places.json` + thumbnails)

`scripts/food-review-preload.mjs` turns the private review rows and the importer's place asset
map into the public feeds the editor loads on open:

```bash
# On VM505 (or any host that can reach Immich), in a checkout of matheesan-site:
export IMMICH_API_KEY='...'          # read-only key, never commit it
node scripts/food-review-preload.mjs --dry-run   # check row/asset/place mapping
node scripts/food-review-preload.mjs             # fetch missing thumbs + write public files
node scripts/food-review-preload.mjs --places-only  # only rebuild food-places.json/thumbs
# or: npm run food:preload
```

- It prefers `.food-import/food-review-rows.json` (`assetIds` per row) and falls back to
  reconstructing asset IDs from `.food-import/asset-cache.json` (no-GPS rows by exact date;
  no-venue rows by GPS assets within 80 m of the cluster centroid).
- It fetches up to 2 small thumbnails per review row from Immich
  (`GET /api/assets/<id>/thumbnail?size=thumbnail`; Immich 3.4 no longer accepts `size=small`),
  resizes them to ≤256px JPEG with sharp, and keeps the total under ~9.5 MB. No-venue rows and
  newer dates are prioritised; stale thumbnails for resolved rows are removed. `--max-rows`
  (default 500; 0 = unlimited) is a final safety cap on public review cards so the editor stays
  mobile-friendly even if the importer is run with `--review-cap 0`.
- Public review output: `src/data/food-review.json` (array of
  `{ id, kind: "no-gps"|"no-venue", date, photos, city, thumbs }`) and
  `public/food-review/<rowid>-1.jpg`. Rows with no available asset IDs still appear with
  `thumbs: []`.
- Public classified output: `src/data/food-places.json` (array of
  `{ id, name, city, status, source, thumbs }` from `src/data/food.json` plus
  `.food-import/places-assets.json`) and `public/food-places/<placeid>-<token>.jpg`. It takes up to
  4 thumbnails per place (≤192px JPEG, ~4 MB budget), reuses existing files and skips fetching when
  present, and removes stale files. The private CSV/caches, raw asset IDs and API key never enter
  the public files.
- The daily VM505 timer still runs `scripts/food-refresh.sh` for `food.json`; run the preload
  script after a refresh (or manually) when the editor feeds should be republished.

You can still resolve remaining review rows manually:

- Use the `/food/editor/` workbench below, or
- Add the place manually to `food.json` as `status: "want"`/`"been"` with the correct city, or
- Keep a Google Timeline export and match dates/places by hand.

## Editing manually: `/food/editor/`

`/food/editor/` is an unlisted, `noindex` sub-page for adding Beli/site metadata by hand. It is
bookmarked rather than linked from the public nav and is not in `sitemap.xml`.

**Privacy and architecture:** it is a static Astro page with client-side JavaScript only. Base
data is embedded at build time from the public `src/data/food.json`, `src/data/food-review.json`
and `src/data/food-places.json` — no upload is needed. The private `food-review.csv` is only an
optional advanced file input; edits, discards and recent lookups persist in `localStorage` for that
browser. There are no uploads, no analytics and no third-party browser requests (the page also skips
the site's Google Fonts link). The only network call is the on-demand **Find restaurant** lookup to
the site's own proxy `https://food-api.matheesan.ca/lookup`, which sends the typed query/city/area
and any pin you enter or load from a private CSV; the Google Places key stays server-side and the
proxy does not log searches. Export files are generated locally as Blobs. `food.json` exports
contain no addresses, coordinates, placeIds or raw asset IDs; private addresses, picked
`googlePlaceId`/`lat`/`lon` fields stay in browser storage and only the private CSV/`discard.json`
exports carry addresses (with the export shapes unchanged).

Workflow:

1. Open `https://matheesan.ca/food/editor/` — the **unresolved** tab lists cards with food
   thumbnails, date, photo count, kind (`no venue` / `no GPS`), source and city hint. The
   **classified** tab lists resolved places from `food.json` with their own thumbnail strip (up to
   4 photos each) plus visit date, city, photo count, source and status. The **discarded** tab shows
   everything marked as garbage (rows, places, individual photos, and imported discard entries).
   Stats show unresolved / filled / discarded counts and a progress bar.
2. Shared filters (text search, view/kind, city, source, status, date from/to) and sorting (date,
   name, photo count) apply to both the unresolved and classified tabs. Click a thumbnail to open
   the lightbox (next/prev, Escape to close). Quick keys on a focused card: `X` discards/restores,
   `Enter` edits/adds.
3. Select cards with their checkbox (shift-click selects a range) or **select all shown**, then use
   the bulk actions: **discard (garbage)**, **delete**, **set city**, **set status** (`want`/`been`)
   or **add note**. Discarded rows/places disappear from their normal tabs and from the exports,
   and can be reviewed or restored in the **discarded** tab. On a classified card, the small `×` on
   a thumbnail marks only that photo as garbage (it stays hidden until restored).
4. Click **add place** or **find restaurant** on an unresolved card to prefill the form (city and
   visit month from the row). The **Find restaurant** panel in the form searches by restaurant name
   (optionally narrowed by the prefilled city/area), browses nearby restaurants by city/area or a
   pin (`lat, lon`, also loaded automatically from a private review CSV's no-venue row), and shows
   matching places already in your list plus recent lookups. Results include name, address,
   city/area, cuisine/type and coordinates; choosing one autofills name, private address,
   city/area and cuisine while keeping the picked `placeId`/lat/lon private in browser storage.
   Confirm and save the place (name, area, cuisine, private address, first/last visit month, status
   and note); the card then leaves the unresolved list in local state (deleting the place brings the
   card back). You can also click **reset to new place** to add a place manually, or
   **edit**/**delete**/**discard** existing places, or **clear recent** to drop remembered lookups.
5. **Merge duplicates** dedupes by normalised name + city; saving a new place whose name+city
   matches an existing row merges into that row automatically. **Reset to site data** restores the
   places from `src/data/food.json` (discards and unresolved edits are kept); **restore preloaded**
   reverts the unresolved list to the embedded `food-review.json` (conversions for saved places are
   kept). The collapsed **Advanced** section still lets you load a private `food-review.csv`
   locally instead, if you need the reason or Timeline columns.
6. Export / import:
   - `food.json` — the public list in the site schema (`schema`, `updated`, `generatedFrom`,
     `places[]` with `id,name,city,area,cuisine,status,firstVisit,lastVisit,note,link,source,sample`).
     Editor rows use `source: "manual"` and `sample: false`, visit months are `YYYY-MM` only, and
     discarded/deleted places are excluded.
   - `beli-import.csv` — `name,address,city,first_visit,last_visit,status,note` (same shape as the
     importer's private CSV; **private**, may contain addresses/dates),
   - `google-maps-want.csv` — `name,address` for `status: "want"` rows,
   - `discard.json` — private `{ assetIds: [...], rows: [...] }` with per-photo tokens/asset IDs
     and discarded review-row/place IDs. Import an existing `discard.json` to merge it back in.
7. Send the exported `food.json` back (attach it to the Orca item) or commit it to replace
   `src/data/food.json`, and attach `discard.json` to the Orca item so HomelabOps places it at
   `/srv/food-import/discard.json` (mode 600) for the next import. The next daily refresh preserves
   manual rows for both `been` and `want`, deduped by normalised name + city, and by default keeps
   existing imported rows untouched while appending newly resolved places; pass
   `--recompute-imported` to refresh imported rows' first/last visit months. Discarded rows/assets
   stay excluded. The private exports
   (`beli-import.csv`, `google-maps-want.csv`, `discard.json`) stay offline and out of git.

### Restaurant lookup proxy (`food-api/`)

The lookup is a small Node 22 HTTP service in [`food-api/`](../food-api/README.md) (no runtime
dependencies). It is deployed as the `food-lookup` container on VM525 (`core-docker`) on the
existing `media-network`, behind Nginx Proxy Manager at
`https://food-api.matheesan.ca/lookup`, with the public DNS A record in Route53 and a router
dnsmasq override (`food-api.matheesan.ca -> 10.0.30.10`) so the editor also works on home Wi-Fi.
The deployed `/food/editor/` embeds the endpoint from `src/data/food-lookup.json` and uses
`http://localhost:8788/lookup` automatically during local Astro development.

- **Data source:** Google Places API (New) Text Search / Nearby Search using the existing
  `GOOGLE_PLACES_API_KEY` (VM505 `~/.config/matheesan-food/env`; copied to root-only
  `/opt/stacks/food-lookup/.env` on VM525, never in git, static output, browser JS, responses or
  logs). If the key is missing, the API errors, or the daily cap is reached, the proxy falls back to
  OpenStreetMap Nominatim (1 req/s, cached).
- **Smart results:** city/area hints are appended to the query and geocoded for a 30 km
  `locationBias`; a card pin or `lat, lon` uses a 1.5 km distance-ranked Nearby Search; the editor
  also shows places already in your list and recent lookups (localStorage, up to 15) so common
  picks are one click.
- **Cost controls:** lookups are cached on disk in `/opt/stacks/food-lookup/data/cache.json`
  (30 days Google / 14 days OSM; geocodes 90 days), billable Places calls are capped per UTC day
  (default 250; `FOOD_LOOKUP_DAILY_CAP`), identical concurrent requests share one call, and fatal
  Google errors disable Google temporarily. Per-IP requests are rate-limited (default 180 / 10 min)
  and bodies are limited to 4 KB.
- **Privacy/CORS:** POST JSON bodies keep search text and any private pin out of access-log URLs;
  the server does not log queries/bodies. CORS is restricted to `https://matheesan.ca`,
  `https://www.matheesan.ca` and localhost; responses are `no-store`.
- **Public feed unchanged:** the browser never receives addresses for the public feeds and never
  sends them back; `food-review.json` and `food-places.json` still contain only
  `id/kind/date/photos/city/thumbs` and `id/name/city/status/source/thumbs`, and exports keep the
  same schemas (`food.json` still has no addresses/coordinates/placeIds).

Local run and tests:

```bash
# proxy on http://127.0.0.1:8788 (reads ~/.config/matheesan-food/env, or export the key)
npm run food:lookup
npm run test:lookup    # offline proxy + client lookup tests
npm run test:editor    # jsdom editor tests, including lookup autofill/private fields/exports
```

Full deployment details (VM525 stack, NPM host clone, Route53/dnsmasq/DDNS notes and key rotation)
are in [`food-api/README.md`](../food-api/README.md).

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

- `status` is `been` or `want`; `source` not equal to `"immich"` (for example `"manual"`) keeps the
  row when the importer runs, for both statuses.
- `firstVisit`/`lastVisit` are `YYYY-MM` (or `null`). Never invent a visit.
- `id` must be unique; `link` must start with `http://` or `https://`.
- Do **not** put private addresses or coordinates in `food.json`; the editor keeps addresses in
  browser storage and writes them only to the private CSV exports.
- Omit `sample` (or set `false`) for real rows. Rows with `"sample": true` are placeholders and are
  removed automatically once the importer finds real `been` places.

Commit the change. The Pages workflow rebuilds on push; no import run is needed for a manual row.

## Refresh automatically

The refresh must run on a homelab host that can reach Immich. **Do not add a GitHub Action for this**
— GitHub runners cannot reach `10.0.30.11`.

`scripts/food-refresh.sh`:

1. loads `FOOD_ENV_FILE` (default `~/.config/matheesan-food/env`),
2. takes `.food-import/refresh.lock` (no overlapping runs),
3. requires a clean `main` checkout, fast-forwards from `origin/main`,
4. runs the importer, passing the default Timeline path (`${FOOD_TIMELINE_FILE:-/srv/food-import/Timeline_pixel.json}`)
   and the default discard list (`${FOOD_DISCARD_FILE:-/srv/food-import/discard.json}`) when those
   files exist (unless the matching `--timeline`/`--no-timeline` or `--discard`/`--no-discard`
   flag was supplied). By default this is the cached broad scan and existing `food.json` rows are
   kept untouched while new places are appended; add `--recompute-imported` for a full refresh,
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
- **`Timeline file not found`** — unset `FOOD_TIMELINE_FILE`, pass an existing `--timeline` path,
  or use `--no-timeline`.
- **`Discard file not found`** — unset `FOOD_DISCARD_FILE`, pass an existing `--discard` path, or
  use `--no-discard` (the default `/srv/food-import/discard.json` is only used when it exists).
- **A discarded place/asset came back or is missing** — check the discard JSON ids: place rows use
  the `food.json` id, review rows use `review-…`, assets may use raw Immich ids or the public
  photo token from the thumbnail filename. Ensure `/srv/food-import/discard.json` is readable by
  the service user.
- **Google Places errors** — the importer logs `! Places ...` with the API message (for example
  key restricted / API not enabled / billing) and then continues OSM-only; `GOOGLE_PLACES_API_KEY`
  missing is reported at startup. Run `--no-google-places` to skip Places deliberately.
- **`No assets returned by smart search`** — check Immich's machine-learning container; try
  `--query "restaurant"` or the explicit `--recent 100` fallback.
- **Everything landed in review** — Nominatim may be unreachable or rate-limiting. The cache makes
  a retry cheap; check `user-agent` and the 1 req/s limit.
- **Find restaurant lookup fails or shows no results** — check
  `curl https://food-api.matheesan.ca/health` (should report `googleConfigured: true`) and the
  `food-lookup` container health on VM525; a notice in the panel means the proxy fell back to
  OSM/Nominatim (missing/restricted key, quota or daily cap). For local development, run
  `npm run food:lookup` on `:8788`; CORS rejects origins other than `matheesan.ca` and localhost.
  If LAN clients resolve the public WAN IP, check the router dnsmasq `food-api` override.
- **A real restaurant is missing** — it may have no OSM name or be tagged as a non-food venue
  (and no Google Places match). Add it manually as a `been` row (without a rating), improve the
  OSM data, or check the Places cache/errors.
- **A Timeline match is still in review** — check `food-review.csv`'s `reason`,
  `timeline_source`, `place_id` and `semantic_type` columns. Out-of-range, home/work and
  no-venue cases are expected to remain there.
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

`sample` is optional and only present on placeholder rows (editor exports include `"sample": false`
for real rows). `review.photosWithoutGps` and `review.photosWithoutVenue` count photos still waiting
in review after any Timeline matches. The editor preserves the base `generatedFrom` value (falling
back to `"editor"` if the page has no base data); the importer continues to emit `"immich"` or
`"sample"`.

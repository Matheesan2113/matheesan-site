#!/usr/bin/env node
/**
 * food-import.mjs — turn geotagged food photos in Immich into the public food list.
 *
 * Flow:
 *   1. Immich smart search for food photos (POST /api/search/smart), paginated.
 *   2. Fetch per-asset EXIF (/api/assets/:id) for dateTimeOriginal, latitude, longitude.
 *   3. Cluster GPS points into places, reverse-geocode each cluster with Nominatim (OSM).
 *   4. Dedupe to one row per place, keep the public data at month precision, write:
 *        src/data/food.json                     committed, public-safe (no coords/addresses)
 *        .food-import/beli-import.csv           gitignored, full dates + address (personal)
 *        .food-import/google-maps-want.csv      gitignored, name + address for want-to-go
 *        .food-import/food-review.csv           gitignored, photos without GPS / without venue
 *        .food-import/food-review-rows.json     gitignored, same review rows + private asset IDs
 *        .food-import/places-assets.json        gitignored, place id -> Immich asset IDs
 *
 * Photos without GPS are never guessed onto the list — they are grouped by date and
 * written to the review CSV. Clusters matched to Timeline visits are resolved with
 * Google Places Place Details when GOOGLE_PLACES_API_KEY is set; no-venue GPS clusters
 * try Google Nearby Search first and then the OSM nearby-Nominatim fallback. See
 * docs/FOOD-AND-RESTAURANTS.md.
 *
 * No dependencies. Node >= 22.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ── CLI ─────────────────────────────────────────────────────── */

const argv = process.argv.slice(2);

const flag = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index !== -1 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : fallback;
};
const positive = (raw, fallback) => {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

// Broad food/cuisine queries. They are run one after another and deduped by
// Immich asset id before any EXIF fetch, so a photo matched by several queries
// is only processed once. "food" stays first so the original scan remains part
// of every run.
const DEFAULT_QUERIES = [
  'food',
  'restaurant',
  'meal',
  'dinner',
  'lunch',
  'breakfast',
  'brunch',
  'coffee',
  'cafe',
  'bakery',
  'dessert',
  'drink',
  'cocktail',
  'menu',
  'pizza',
  'sushi',
  'burger',
  'noodles',
  'ramen',
  'barbecue',
  'steak',
  'salad',
  'sandwich',
  'pasta',
  'curry',
  'dim sum',
  'dumpling',
  'pho',
  'taco',
  'ice cream',
  'bubble tea',
  'beer',
  'wine',
  'street food',
  'seafood',
  'hot pot',
];

if (flag('help') || flag('h')) {
  console.log(`Usage: node scripts/food-import.mjs [options]

Environment:
  IMMICH_URL              default http://10.0.30.11:2283
  IMMICH_API_KEY          required (Immich -> Settings -> API Keys)
  GOOGLE_PLACES_API_KEY   optional Google Places API (New) key; when set, Google
                          Place Details / Nearby Search resolve Timeline visits and
                          no-venue GPS clusters before OSM fallback
  NOMINATIM_URL           default https://nominatim.openstreetmap.org
  NOMINATIM_USER_AGENT    default matheesan-food-import/1.0 (+https://matheesan.ca)
  FOOD_MAX_AGE_MONTHS     only import photos newer than this (0 = no cutoff)
  FOOD_TIMELINE_FILE      Google Timeline JSON (default /srv/food-import/Timeline_pixel.json
                          when that file exists)
  FOOD_DISCARD_FILE       private discard JSON (default /srv/food-import/discard.json
                          when that file exists); assets/rows listed there are excluded

Options:
  --queries <a,b,c>       comma-separated Immich smart-search queries (default: a broad
                          food/cuisine list; see docs/FOOD-AND-RESTAURANTS.md)
  --query <text>          single Immich smart-search query (overrides --queries)
  --limit <n>             max raw search items per query (default 2000; smart search
                          mixes in videos, which are skipped after dedupe)
  --page-size <n>         smart-search page size, 1-1000 (default 1000)
  --search-cache-ttl <h>  reuse cached smart-search results for this many hours
                          (default 24; 0 disables fresh cache reuse)
  --no-search-cache       ignore and do not write .food-import/search-cache.json
  --max-assets <n>        cap unique image candidates processed per run (default 0 =
                          unlimited; existing kept assets are always included first)
  --months <n>            override FOOD_MAX_AGE_MONTHS
  --since <YYYY-MM-DD>    only process photos on/after this date
  --until <YYYY-MM-DD>    only process photos on/before this date
  --radius <metres>       GPS cluster radius (default 80)
  --nearest-radius <m>    fallback search radius for the nearest named food venue
                          around a GPS cluster Nominatim could not confirm (default 80;
                          0 or --no-nearest-venue disables the lookup)
  --no-nearest-venue      disable the nearest-venue fallback
  --places-cap <n>        max Google Places network calls per run (default 150; cache
                          hits are free and do not count)
  --nearest-cap <n>       max OSM nearest-venue cluster lookups per run (default 40;
                          cache hits are free; 0 = unlimited)
  --no-google-places      ignore GOOGLE_PLACES_API_KEY and use OSM only
  --review-cap <n>        max review rows kept per run (default 400; 0 = unlimited).
                          Previously kept review rows are preserved first, then
                          no-venue rows, then newer no-GPS rows.
  --recompute-imported    refresh existing imported places' visit months/metadata
                          from the scan (default: existing rows in --out stay
                          untouched and only new places are appended)
  --recent <n>            fallback: scan this many recent assets if smart search is
                          unavailable or empty (default 0 = off; can include non-food)
  --timeline <path>       Google Timeline JSON for matching no-GPS photos
  --no-timeline           disable Timeline matching (even if the default file exists)
  --discard <path>        private discard JSON {assetIds,rows} to exclude from clusters
                          and review (default /srv/food-import/discard.json if present)
  --no-discard            ignore the default discard file
  --timeline-window <min> nearest Timeline point window in minutes (default 30)
  --out <path>            public JSON (default src/data/food.json)
  --out-dir <path>        private working dir (default .food-import)
  --dry-run               print what would be written, change nothing
  --allow-shrink          allow the imported list to lose more than half its places
  --verbose               log each cluster
  --help                  this text
`);
  process.exit(0);
}

const DEFAULT_TIMELINE_PATH = '/srv/food-import/Timeline_pixel.json';
const timelineFlag = value('timeline', null);
const timelineEnv = process.env.FOOD_TIMELINE_FILE || null;
const DEFAULT_DISCARD_PATH = '/srv/food-import/discard.json';
const discardFlag = value('discard', null);
const discardEnv = process.env.FOOD_DISCARD_FILE || null;
const queryFlag = value('query', null);
const queriesFlag = value('queries', null);
const requestedQueries = queriesFlag
  ? queriesFlag.split(',').map((entry) => entry.trim()).filter(Boolean)
  : queryFlag
    ? [queryFlag]
    : DEFAULT_QUERIES;
const dateFlag = (name) => {
  const raw = value(name, null);
  return raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
};

const config = {
  immichUrl: (process.env.IMMICH_URL || 'http://10.0.30.11:2283').replace(/\/+$/, ''),
  apiKey: process.env.IMMICH_API_KEY || '',
  queries: [...new Set(requestedQueries.length ? requestedQueries : DEFAULT_QUERIES)],
  limit: Math.max(1, Math.floor(positive(value('limit', '2000'), 2000))),
  pageSize: Math.min(1000, Math.max(1, Math.floor(positive(value('page-size', '1000'), 1000)))),
  searchCacheTtlMs: positive(value('search-cache-ttl', '24'), 24) * 60 * 60 * 1000,
  searchCache: !flag('no-search-cache'),
  maxAssets: Math.floor(positive(value('max-assets', '0'), 0)),
  months: positive(value('months', process.env.FOOD_MAX_AGE_MONTHS || '0'), 0),
  since: dateFlag('since'),
  until: dateFlag('until'),
  radius: positive(value('radius', '80'), 80),
  nearestVenueRadius: flag('no-nearest-venue') ? 0 : positive(value('nearest-radius', '80'), 80),
  googlePlacesKey: process.env.GOOGLE_PLACES_API_KEY || '',
  googlePlacesDisabled: flag('no-google-places'),
  placesCap: positive(value('places-cap', '150'), 150),
  nearestCap: flag('no-nearest-venue') ? 0 : positive(value('nearest-cap', '40'), 40),
  reviewCap: Math.floor(positive(value('review-cap', '400'), 400)),
  preserveExisting: !flag('recompute-imported'),
  recent: positive(value('recent', '0'), 0),
  nominatimUrl: (process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org').replace(/\/+$/, ''),
  userAgent: process.env.NOMINATIM_USER_AGENT || 'matheesan-food-import/1.0 (+https://matheesan.ca)',
  timeline: flag('no-timeline')
    ? null
    : timelineFlag
      ? path.resolve(ROOT, timelineFlag)
      : timelineEnv
        ? path.resolve(ROOT, timelineEnv)
        : existsSync(DEFAULT_TIMELINE_PATH)
          ? DEFAULT_TIMELINE_PATH
          : null,
  timelineWindowMs: positive(value('timeline-window', '30'), 30) * 60 * 1000,
  discard: flag('no-discard')
    ? null
    : discardFlag
      ? path.resolve(ROOT, discardFlag)
      : discardEnv
        ? path.resolve(ROOT, discardEnv)
        : existsSync(DEFAULT_DISCARD_PATH)
          ? DEFAULT_DISCARD_PATH
          : null,
  out: path.resolve(ROOT, value('out', 'src/data/food.json')),
  outDir: path.resolve(ROOT, value('out-dir', '.food-import')),
  dryRun: flag('dry-run'),
  verbose: flag('verbose'),
};

const log = (...args) => console.error(...args);
const compact = (n) => new Intl.NumberFormat('en-CA').format(n);
const displayPath = (file) => {
  const relative = path.relative(ROOT, file);
  return relative.startsWith('..') ? file : relative;
};
// Public-safe photo token derived from an Immich asset id. The editor can export
// per-photo discards without ever seeing the private asset id, and the importer
// computes the same token from each candidate asset to match it.
const photoKey = (assetId) => createHash('sha256').update(`food-photo:${assetId}`).digest('hex').slice(0, 12);

/* ── Small file helpers ──────────────────────────────────────── */

const readJson = async (file, fallback) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${path.relative(ROOT, file)}: ${error.message}`);
  }
};

const writeJson = async (file, data) => {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`);
  await rename(temp, file);
};

const writeText = async (file, text) => {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, text);
  await rename(temp, file);
};

const csvCell = (value) => {
  const text = value == null ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const writeCsv = async (file, header, rows) => {
  const lines = [header.join(','), ...rows.map((row) => header.map((key) => csvCell(row[key])).join(','))];
  await writeText(file, `${lines.join('\n')}\n`);
};

/* ── Immich ─────────────────────────────────────────────────── */

const api = async (pathname, options = {}) => {
  const response = await fetch(`${config.immichUrl}${pathname}`, {
    ...options,
    headers: {
      accept: 'application/json',
      'x-api-key': config.apiKey,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    signal: AbortSignal.timeout(45_000),
  });

  if (!response.ok) {
    const body = (await response.text()).slice(0, 240).replace(/\s+/g, ' ');
    throw new Error(`Immich ${pathname} -> HTTP ${response.status}: ${body || response.statusText}`);
  }

  return response.json();
};

const pageItems = (response) => {
  const assets = response?.assets ?? response;
  const items = assets?.items ?? (Array.isArray(assets) ? assets : []);
  const next = assets?.nextPage ?? response?.nextPage ?? null;
  return { items, next };
};

const searchCacheFile = path.join(config.outDir, 'search-cache.json');
let searchCache = { schema: 1, queries: {} };
let searchCacheDirty = false;

async function loadSearchCache() {
  if (!config.searchCache) return;
  const saved = await readJson(searchCacheFile, null);
  if (!saved || typeof saved !== 'object' || !saved.queries || typeof saved.queries !== 'object') return;
  searchCache = { schema: 1, queries: saved.queries };
}

async function saveSearchCache() {
  if (!config.searchCache || !searchCacheDirty) return;
  await writeJson(searchCacheFile, {
    schema: 1,
    updated: new Date().toISOString().slice(0, 10),
    queries: searchCache.queries,
  });
  searchCacheDirty = false;
}

const compactSearchItem = (item) => ({
  id: String(item.id),
  type: item.type ?? null,
  fileCreatedAt: item.fileCreatedAt ?? null,
  localDateTime: item.localDateTime ?? null,
});

async function smartSearch(query) {
  const cached = searchCache.queries[query];
  const cachedFresh =
    config.searchCache &&
    config.searchCacheTtlMs > 0 &&
    cached &&
    Array.isArray(cached.items) &&
    Number(cached.limit) >= config.limit &&
    Date.now() - Number(cached.fetchedAt || 0) < config.searchCacheTtlMs;
  if (cachedFresh) {
    return { items: cached.items.slice(0, config.limit), cached: true, staleFallback: false };
  }

  const found = [];
  const seen = new Set();
  let page = 1;
  try {
    while (found.length < config.limit) {
      const response = await api('/api/search/smart', {
        method: 'POST',
        body: JSON.stringify({ query, page, size: config.pageSize }),
      });
      const { items, next } = pageItems(response);

      for (const item of items) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        found.push(compactSearchItem(item));
        if (found.length >= config.limit) break;
      }

      if (!items.length || !next || String(next) === String(page)) break;
      page = Number(next);
    }
  } catch (error) {
    // If Immich's ML service is briefly down, a stale cached query still lets
    // the rest of the pipeline run from cached asset details.
    if (cached && Array.isArray(cached.items) && cached.items.length) {
      log(`! smart search "${query}" failed (${error.message}); using stale cached results.`);
      return { items: cached.items.slice(0, config.limit), cached: true, staleFallback: true };
    }
    throw error;
  }

  if (config.searchCache) {
    searchCache.queries[query] = {
      fetchedAt: Date.now(),
      limit: config.limit,
      itemCount: found.length,
      items: found,
    };
    searchCacheDirty = true;
  }
  return { items: found, cached: false, staleFallback: false };
}

async function smartSearchAll() {
  const candidates = new Map();
  const stats = {
    queries: config.queries.length,
    queriesWithHits: 0,
    queryCacheHits: 0,
    failedQueries: [],
    rawHits: 0,
    uniqueImages: 0,
    videos: 0,
  };

  for (const query of config.queries) {
    let result;
    try {
      result = await smartSearch(query);
      stats.queriesWithHits += 1;
      if (result.cached) stats.queryCacheHits += 1;
    } catch (error) {
      stats.failedQueries.push(`${query}: ${error.message}`);
      log(`! smart search "${query}": ${error.message}`);
      continue;
    }
    for (const item of result.items) {
      stats.rawHits += 1;
      if (!item?.id) continue;
      if (item.type === 'VIDEO') {
        stats.videos += 1;
        continue;
      }
      const existing = candidates.get(item.id);
      if (existing) {
        existing.hits += 1;
        if (!existing.queries.includes(query)) existing.queries.push(query);
      } else {
        candidates.set(item.id, {
          id: item.id,
          type: item.type ?? null,
          fileCreatedAt: item.fileCreatedAt ?? null,
          localDateTime: item.localDateTime ?? null,
          queries: [query],
          hits: 1,
        });
      }
    }
    if (config.verbose) log(`  search "${query}": ${result.items.length} item(s)${result.cached ? ' (cached)' : ''}`);
  }
  await saveSearchCache();
  stats.uniqueImages = candidates.size;
  return { candidates, stats };
}

async function recentAssets() {
  const found = [];
  let page = 1;

  while (found.length < config.recent) {
    const response = await api('/api/search/metadata', {
      method: 'POST',
    body: JSON.stringify({ page, size: config.pageSize, type: 'IMAGE' }),
    });
    const { items, next } = pageItems(response);

    for (const item of items) {
      if (!item?.id || item.type === 'VIDEO') continue;
      found.push(item);
      if (found.length >= config.recent) break;
    }

    if (!items.length || !next || String(next) === String(page)) break;
    page = Number(next);
  }

  return found;
}

const assetCacheFile = path.join(config.outDir, 'asset-cache.json');
let assetCache = {};

const ASSET_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;

// Immich may return UTC instants with an explicit offset (fileCreatedAt,
// exifInfo.dateTimeOriginal) or a wall-clock localDateTime whose trailing "Z"
// is not a real timezone. Parse the instant we have; naive values are UTC.
const parseInstant = (raw) => {
  if (!raw) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const hasOffset = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(text);
  const ms = Date.parse(hasOffset ? text : `${text}Z`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

const parseUtcOffsetMinutes = (timeZone) => {
  if (!timeZone) return null;
  const match = /^(?:UTC|GMT)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(String(timeZone).trim());
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3] || 0);
  return match[1] === '-' ? -minutes : minutes;
};

// localDateTime is local wall time when Immich knows exifInfo.timeZone (e.g.
// "2026-08-19T13:52:40.865Z" + UTC+8 = 05:52:40Z). Without a timezone it
// mirrors fileCreatedAt (UTC).
const localWallTimeToUtc = (raw, offsetMinutes) => {
  if (!raw) return null;
  const wall = String(raw).trim().replace(/(?:[zZ]|[+-]\d{2}:?\d{2})$/, '');
  const wallMs = Date.parse(`${wall}Z`);
  if (Number.isNaN(wallMs)) return null;
  const ms = offsetMinutes == null ? wallMs : wallMs - offsetMinutes * 60_000;
  return new Date(ms).toISOString();
};

async function loadAssetDetail(id) {
  const cache = assetCache; // map id -> { fetchedAt, date, timestamp, localDateTime, timeZone, lat, lon }
  const cached = cache[id];
  const cachedFresh = cached && Date.now() - cached.fetchedAt < ASSET_CACHE_TTL;
  // Old cache entries only had a date; re-fetch so Timeline matching works.
  if (cachedFresh && cached.timestamp && !Number.isNaN(Date.parse(cached.timestamp))) {
    return cached;
  }

  const asset = await api(`/api/assets/${encodeURIComponent(id)}`);
  if (asset.type && asset.type !== 'IMAGE') return null;

  const exif = asset.exifInfo ?? {};
  const localDateTime = asset.localDateTime ?? null;
  const timeZone = exif.timeZone ?? null;
  const offsetMinutes = parseUtcOffsetMinutes(timeZone);
  const exifDate = exif.dateTimeOriginal ?? null;
  const fileCreatedAt = asset.fileCreatedAt ?? null;

  // fileCreatedAt is the canonical UTC instant; exif dateTimeOriginal is
  // usually the same instant. Fall back to localDateTime + exif timezone.
  const timestamp =
    parseInstant(fileCreatedAt) ||
    parseInstant(exifDate) ||
    localWallTimeToUtc(localDateTime, offsetMinutes);
  // Keep the existing calendar-date semantics (UTC date from the source field).
  const date = isoDate(exifDate || fileCreatedAt || localDateTime);

  const detail = {
    id,
    fetchedAt: Date.now(),
    date,
    timestamp,
    localDateTime,
    timeZone,
    lat: exif.latitude ?? null,
    lon: exif.longitude ?? null,
  };
  cache[id] = detail;
  return detail;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

/* ── Dates and distance ─────────────────────────────────────── */

const isoDate = (raw) => {
  if (!raw) return null;
  const leading = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw));
  if (leading) {
    const month = Number(leading[2]);
    if (month >= 1 && month <= 12) return `${leading[1]}-${leading[2]}-${leading[3]}`;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
};

const monthOf = (date) => (date ? date.slice(0, 7) : null);

const monthCutoff = () => {
  if (!config.months) return null;
  const cutoff = new Date();
  cutoff.setUTCMonth(cutoff.getUTCMonth() - config.months);
  return cutoff.toISOString().slice(0, 7);
};

const haversine = (a, b) => {
  const toRad = (degrees) => (degrees * Math.PI) / 180;
  const earth = 6_371_000;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * earth * Math.asin(Math.sqrt(h));
};

const validGps = (lat, lon) =>
  Number.isFinite(lat) &&
  Number.isFinite(lon) &&
  Math.abs(lat) <= 90 &&
  Math.abs(lon) <= 180 &&
  !(lat === 0 && lon === 0);

/* ── Google Timeline ────────────────────────────────────────── */

// Timeline points look like "43.82963°, -79.3532°"; rawSignals positions use
// the same format. Visits have no place names, only placeId/semanticType.
const parseTimelineLatLng = (raw) => {
  if (!raw) return null;
  const match = /^(-?\d+(?:\.\d+)?)\s*°?\s*,\s*(-?\d+(?:\.\d+)?)\s*°?$/.exec(String(raw).trim());
  if (!match) return null;
  const lat = Number(match[1]);
  const lon = Number(match[2]);
  return validGps(lat, lon) ? { lat, lon } : null;
};

const HOME_WORK_TYPES = new Set(['INFERRED_HOME', 'INFERRED_WORK', 'WORK']);

async function loadTimeline(file) {
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read Timeline ${displayPath(file)}: ${error.message}`);
  }

  const visits = [];
  const pathPoints = [];
  const positions = [];
  const homeWork = [];
  let minMs = Infinity;
  let maxMs = -Infinity;

  const track = (ms) => {
    if (!Number.isFinite(ms)) return;
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
  };

  for (const frequent of data.userLocationProfile?.frequentPlaces ?? []) {
    const location = parseTimelineLatLng(frequent?.placeLocation);
    const label = String(frequent?.label ?? '').trim().toUpperCase();
    if (location && (label === 'HOME' || label === 'WORK')) {
      homeWork.push({ label, placeId: frequent.placeId || null, ...location });
    }
  }

  for (const segment of data.semanticSegments ?? []) {
    const startMs = Date.parse(segment.startTime);
    const endMs = Date.parse(segment.endTime);
    track(startMs);
    track(endMs);

    if (segment.visit) {
      const visit = segment.visit;
      const candidate = visit.topCandidate ?? {};
      const location = parseTimelineLatLng(candidate.placeLocation?.latLng);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && location) {
        visits.push({
          startMs,
          endMs,
          lat: location.lat,
          lon: location.lon,
          semanticType: String(candidate.semanticType || 'UNKNOWN').toUpperCase(),
          placeId: candidate.placeId || null,
          hierarchyLevel: Number.isFinite(visit.hierarchyLevel) ? visit.hierarchyLevel : 0,
          probability: Number.isFinite(candidate.probability) ? candidate.probability : 0,
          visitProbability: Number.isFinite(visit.probability) ? visit.probability : 0,
        });
      }
    }

    for (const point of segment.timelinePath ?? []) {
      const location = parseTimelineLatLng(point?.point);
      const ms = Date.parse(point?.time);
      if (location && Number.isFinite(ms)) {
        pathPoints.push({ ms, lat: location.lat, lon: location.lon });
        track(ms);
      }
    }
  }

  for (const signal of data.rawSignals ?? []) {
    const position = signal.position;
    if (!position) continue;
    const location = parseTimelineLatLng(position.LatLng);
    const ms = Date.parse(position.timestamp);
    if (location && Number.isFinite(ms)) {
      positions.push({
        ms,
        lat: location.lat,
        lon: location.lon,
        accuracy: Number.isFinite(position.accuracyMeters) ? position.accuracyMeters : null,
      });
      track(ms);
    }
  }

  visits.sort((a, b) => a.startMs - b.startMs);
  pathPoints.sort((a, b) => a.ms - b.ms);
  positions.sort((a, b) => a.ms - b.ms);

  return {
    visits,
    pathPoints,
    positions,
    homeWork,
    minMs: Number.isFinite(minMs) ? minMs : null,
    maxMs: Number.isFinite(maxMs) ? maxMs : null,
  };
}

const nearestTimelinePoint = (points, timestampMs) => {
  if (!points.length) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].ms < timestampMs) lo = mid + 1;
    else hi = mid;
  }
  let best = points[lo];
  if (lo > 0 && Math.abs(points[lo - 1].ms - timestampMs) <= Math.abs(best.ms - timestampMs)) {
    best = points[lo - 1];
  }
  return best;
};

const nearHomeOrWork = (timeline, point) => {
  const radius = Math.max(config.radius, 80);
  return timeline.homeWork.some((anchor) => haversine(point, anchor) <= radius);
};

const timelineMeta = (match) => ({
  source: match.source,
  placeId: match.placeId ?? null,
  semanticType: match.semanticType ?? null,
  pointTime: match.pointTime ?? null,
  deltaMinutes: match.deltaMinutes ?? null,
  accuracy: match.accuracy ?? null,
});

function matchTimeline(timeline, timestamp, windowMs) {
  const timestampMs = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
  if (!timeline || !Number.isFinite(timestampMs)) return { status: 'no-timeline' };
  if (timeline.minMs == null || timestampMs < timeline.minMs || timestampMs > timeline.maxMs) {
    return { status: 'outside' };
  }

  const containing = timeline.visits.filter(
    (visit) => visit.startMs <= timestampMs && timestampMs <= visit.endMs,
  );
  if (containing.length) {
    // Overlapping visits are hierarchy levels: pick the most specific place,
    // then the highest candidate probability.
    containing.sort(
      (a, b) =>
        b.hierarchyLevel - a.hierarchyLevel ||
        b.probability - a.probability ||
        b.visitProbability - a.visitProbability ||
        a.endMs - a.startMs - (b.endMs - b.startMs),
    );
    const visit = containing[0];
    const homeWorkVisit =
      HOME_WORK_TYPES.has(visit.semanticType) ||
      (visit.placeId && timeline.homeWork.some((anchor) => anchor.placeId && anchor.placeId === visit.placeId)) ||
      nearHomeOrWork(timeline, visit);
    if (homeWorkVisit) {
      return { status: 'home-work', source: 'visit', semanticType: visit.semanticType };
    }
    return {
      status: 'matched',
      source: 'visit',
      lat: visit.lat,
      lon: visit.lon,
      semanticType: visit.semanticType,
      placeId: visit.placeId,
    };
  }

  const pathPoint = nearestTimelinePoint(timeline.pathPoints, timestampMs);
  if (pathPoint && Math.abs(pathPoint.ms - timestampMs) <= windowMs) {
    if (nearHomeOrWork(timeline, pathPoint)) {
      return { status: 'home-work', source: 'timelinePath' };
    }
    return {
      status: 'matched',
      source: 'timelinePath',
      lat: pathPoint.lat,
      lon: pathPoint.lon,
      pointTime: new Date(pathPoint.ms).toISOString(),
      deltaMinutes: Math.round((timestampMs - pathPoint.ms) / 60_000),
    };
  }

  const position = nearestTimelinePoint(timeline.positions, timestampMs);
  if (position && Math.abs(position.ms - timestampMs) <= windowMs) {
    if (nearHomeOrWork(timeline, position)) {
      return { status: 'home-work', source: 'rawPosition' };
    }
    return {
      status: 'matched',
      source: 'rawPosition',
      lat: position.lat,
      lon: position.lon,
      pointTime: new Date(position.ms).toISOString(),
      deltaMinutes: Math.round((timestampMs - position.ms) / 60_000),
      accuracy: position.accuracy,
    };
  }

  return { status: 'no-match' };
}

const timelineReviewReason = (status) => {
  switch (status) {
    case 'outside':
      return 'no GPS in EXIF; date outside Timeline range';
    case 'home-work':
      return 'no GPS in EXIF; Timeline matched to home/work';
    case 'no-match':
      return 'no GPS in EXIF; no Timeline visit or nearby point';
    default:
      return 'no GPS in EXIF';
  }
};

const summarizeTimeline = (photos) => {
  const unique = (values) => [...new Set(values.filter(Boolean))].join(';');
  const metas = photos.map((photo) => photo.timeline).filter(Boolean);
  return {
    timeline_source: unique(metas.map((meta) => meta.source)),
    place_id: unique(metas.map((meta) => meta.placeId)),
    semantic_type: unique(metas.map((meta) => meta.semanticType)),
  };
};

/* ── Nominatim ──────────────────────────────────────────────── */

const geocodeCacheFile = path.join(config.outDir, 'nominatim-cache.json');
const venueCacheFile = path.join(config.outDir, 'venue-fallback-cache.json');
let geocodeCache = {};
let venueCache = {};
let geocodeRequests = 0;
let nearestVenueLookups = 0;
let nearestVenueCacheHits = 0;
let nearestVenueCapHit = false;
let nearestVenueSkippedClusters = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let lastNominatimRequestAt = 0;

// Nominatim policy: absolute maximum 1 request/second, cache, identify the app.
const nominatimPause = async () => {
  const wait = lastNominatimRequestAt + 1_100 - Date.now();
  if (wait > 0) await sleep(wait);
  lastNominatimRequestAt = Date.now();
};

async function reverseGeocode(lat, lon) {
  const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  if (geocodeCache[key]) return geocodeCache[key];

  await nominatimPause();
  const url = new URL('/reverse', config.nominatimUrl);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('lat', lat.toFixed(6));
  url.searchParams.set('lon', lon.toFixed(6));
  url.searchParams.set('zoom', '18');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('extratags', '1');
  url.searchParams.set('namedetails', '1');

  let response;
  try {
    response = await fetch(url, {
      headers: { 'user-agent': config.userAgent, accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`Nominatim request failed: ${error.message}`);
  }

  if (!response.ok) throw new Error(`Nominatim /reverse -> HTTP ${response.status}`);

  const data = await response.json();
  geocodeCache[key] = data;
  geocodeRequests += 1;
  if (geocodeRequests % 10 === 0) await writeJson(geocodeCacheFile, geocodeCache);
  return data;
}

const FOOD_TYPES = new Set([
  'restaurant', 'cafe', 'fast_food', 'bar', 'pub', 'biergarten', 'ice_cream', 'food_court',
  'bakery', 'confectionery', 'deli', 'dessert', 'juice', 'tea', 'coffee', 'food_hall',
  'coffee_shop', 'bistro', 'food', 'canteen', 'diner', 'steak_house', 'pizzeria',
]);

const NEAREST_FOOD_TYPES = new Set([
  'restaurant', 'cafe', 'fast_food', 'bar', 'pub', 'bakery', 'ice_cream', 'food_court',
]);

const NEAREST_SEARCHES = [
  { amenity: 'restaurant' },
  { amenity: 'cafe' },
  { amenity: 'fast_food' },
  { amenity: 'bar' },
  { amenity: 'pub' },
  { amenity: 'ice_cream' },
  { amenity: 'food_court' },
  { q: 'bakery' },
];

async function nominatimSearch(params) {
  await nominatimPause();
  const url = new URL('/search', config.nominatimUrl);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('extratags', '1');
  url.searchParams.set('namedetails', '1');
  url.searchParams.set('limit', '20');
  url.searchParams.set('bounded', '1');
  for (const [key, entry] of Object.entries(params)) url.searchParams.set(key, entry);

  const response = await fetch(url, {
    headers: {
      'user-agent': config.userAgent,
      accept: 'application/json',
      'accept-language': 'en',
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Nominatim /search -> HTTP ${response.status}`);
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

// For a GPS cluster whose reverse geocode had no confirmable food venue, look for
// the closest named food venue within the configured radius. Nominatim nearby
// search is used because the public Overpass instances are rate-limited/banned
// from this host; results are cached like reverse geocodes.
async function nearestFoodVenue(lat, lon, radius) {
  if (!radius || radius <= 0) return null;
  const cacheKey = `${lat.toFixed(5)},${lon.toFixed(5)},${Math.round(radius)}`;
  const cached = venueCache[cacheKey];
  if (cached) {
    nearestVenueCacheHits += 1;
    return cached.place ? cached : null;
  }
  if (config.nearestCap > 0 && nearestVenueLookups >= config.nearestCap) {
    nearestVenueSkippedClusters += 1;
    // Cache the skip too, so daily re-runs do not repeat the same capped lookups.
    venueCache[cacheKey] = { place: null, capped: true };
    if (!nearestVenueCapHit) {
      nearestVenueCapHit = true;
      log(`! Nearest-venue fallback cap reached (${config.nearestCap}); leaving further unresolved clusters in review.`);
    }
    return null;
  }
  nearestVenueLookups += 1;

  const latDelta = (radius / 111_000) * 1.05;
  const lonDelta = (radius / (111_000 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)))) * 1.05;
  const viewbox = [
    (lon - lonDelta).toFixed(6),
    (lat + latDelta).toFixed(6),
    (lon + lonDelta).toFixed(6),
    (lat - latDelta).toFixed(6),
  ].join(',');
  const origin = { lat, lon };
  let best = null;
  let failed = 0;

  for (const search of NEAREST_SEARCHES) {
    let results;
    try {
      results = await nominatimSearch({ ...search, viewbox });
    } catch (error) {
      failed += 1;
      log(`! nearest-venue ${search.amenity || search.q}: ${error.message}`);
      continue;
    }
    for (const result of results) {
      if (!result?.lat || !result?.lon) continue;
      const venue = readVenue(result);
      if (!venue.name || venue.nonFood || !venue.foodType || !NEAREST_FOOD_TYPES.has(venue.foodType)) continue;
      const distance = haversine(origin, { lat: Number(result.lat), lon: Number(result.lon) });
      if (distance > radius) continue;
      if (!best || distance < best.distance) {
        best = {
          distance,
          place: {
            ...venue,
            source: 'nominatim-nearby',
            osmType: result.osm_type || null,
            osmId: result.osm_id || null,
          },
        };
      }
    }
  }

  if (failed === NEAREST_SEARCHES.length) return null;
  if (!best && failed > 0) return null;
  venueCache[cacheKey] = best ?? { place: null };
  return best;
}

const NON_FOOD_TYPES = new Set([
  'house', 'residential', 'apartment', 'flats', 'dormitory', 'hotel', 'hostel', 'school',
  'university', 'hospital', 'parking', 'parking_space', 'road', 'yes', 'building', 'office',
]);

const readVenue = (geocode) => {
  const address = geocode?.address ?? {};
  const names = geocode?.namedetails ?? {};
  const category = geocode?.category ?? '';
  const type = geocode?.type ?? '';
  const venueTypes = [type, category, address.amenity, address.shop, address.tourism, address.leisure].filter(Boolean);
  const foodType = venueTypes.find((entry) => FOOD_TYPES.has(entry)) ?? null;
  const nonFood = venueTypes.some((entry) => NON_FOOD_TYPES.has(entry));
  const name =
    names['name:en'] ||
    names.name ||
    geocode?.name ||
    address.amenity ||
    address.shop ||
    address.tourism ||
    address.leisure ||
    '';
  const city = address.city || address.town || address.village || address.municipality || address.hamlet || address.county || '';
  const area = address.suburb || address.neighbourhood || address.quarter || address.city_district || address.borough || '';

  return {
    name: name.trim(),
    city: city.trim(),
    area: area.trim(),
    foodType,
    nonFood,
    cuisine: normaliseCuisine(geocode?.extratags?.cuisine),
    address: (geocode?.display_name ?? '').trim(),
    website: normaliseWebsite(
      geocode?.extratags?.website ||
        geocode?.extratags?.['contact:website'] ||
        geocode?.extratags?.['brand:website'],
    ),
  };
};

const normaliseCuisine = (raw) => {
  if (!raw) return null;
  const text = String(raw)
    .split(/[;,]/)
    .map((part) => part.replace(/_/g, ' ').trim())
    .filter(Boolean)
    .join(', ');
  return text || null;
};

const normaliseWebsite = (raw) => {
  if (!raw) return null;
  const text = String(raw).trim();
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    const url = new URL(text);
    return url.href;
  } catch {
    return null;
  }
};

/* ── Google Places (New) ─────────────────────────────────────── */

const placesCacheFile = path.join(config.outDir, 'places-cache.json');
const placesCache = { schema: 1, details: {}, nearby: {} };
let placesCacheLoaded = false;
let placesDirty = false;
let placesCalls = 0;
let placesDetailsCalls = 0;
let placesNearbyCalls = 0;
let placesCacheHits = 0;
let placesDisabledReason = null;
let placesCapHit = false;
const placesErrors = [];
// Rough USD proxies for the Places API (New) SKUs used here (2026 list-price
// order of magnitude; cache hits and failed requests cost nothing).
const PLACES_DETAILS_COST_USD = 0.017;
const PLACES_NEARBY_COST_USD = 0.032;

const PLACES_API = 'https://places.googleapis.com/v1';
const PLACES_DETAILS_FIELDS = 'displayName,formattedAddress,types,location,primaryType';
const PLACES_NEARBY_FIELDS =
  'places.id,places.displayName,places.formattedAddress,places.types,places.location,places.primaryType';
// Places API (New) Search Nearby accepts these Table A types; `food` is a
// returned place type but is rejected as an includedTypes value.
const PLACES_NEARBY_TYPES = ['restaurant', 'cafe', 'bakery', 'bar', 'meal_takeaway', 'meal_delivery'];

const GOOGLE_FOOD_TYPES = new Set([
  'restaurant', 'cafe', 'bakery', 'bar', 'pub', 'meal_takeaway', 'meal_delivery', 'food',
  'food_court', 'ice_cream_shop', 'coffee_shop', 'tea_house', 'dessert_shop', 'dessert_restaurant',
  'sandwich_shop', 'deli', 'fast_food_restaurant', 'diner', 'steak_house', 'breakfast_restaurant',
  'brunch_restaurant', 'wine_bar', 'cocktail_bar', 'beer_garden', 'brewery', 'brewpub',
  'bar_and_grill', 'juice_shop', 'donut_shop', 'bagel_shop', 'candy_store', 'chocolate_shop',
  'confectionery', 'bistro', 'pizzeria',
]);

const GOOGLE_NON_FOOD_TYPES = new Set([
  'hotel', 'lodging', 'point_of_interest', 'establishment', 'store', 'supermarket',
  'convenience_store', 'gas_station', 'shopping_mall', 'tourist_attraction', 'park', 'school',
  'university', 'hospital', 'train_station', 'transit_station', 'airport', 'atm', 'bank',
  'parking', 'night_club', 'casino', 'stadium', 'zoo', 'church', 'pharmacy', 'library',
  'museum', 'movie_theater', 'gym', 'spa', 'clothing_store', 'shoe_store', 'book_store',
  'electronics_store', 'hardware_store', 'furniture_store', 'home_goods_store', 'florist',
]);

const isGoogleFoodType = (type) => {
  if (!type || typeof type !== 'string') return false;
  if (GOOGLE_NON_FOOD_TYPES.has(type)) return false;
  if (GOOGLE_FOOD_TYPES.has(type)) return true;
  if (/_(restaurant|food|food_court|eatery|bistro|grill|diner|pizzeria|steakhouse|brewery|brewpub|bar|pub|cafe|bakery)$/.test(type)) {
    return true;
  }
  return /^(coffee_shop|tea_house|ice_cream_shop|dessert_shop|sandwich_shop|donut_shop|bagel_shop|deli)$/.test(type);
};

const googleCuisine = (primaryType, types) => {
  const candidates = [primaryType, ...(Array.isArray(types) ? types : [])].filter(Boolean);
  const specific =
    candidates.find((entry) => /_restaurant$/.test(entry) && entry !== 'restaurant') ||
    candidates.find((entry) =>
      ['coffee_shop', 'cafe', 'bakery', 'bar', 'pub', 'ice_cream_shop', 'dessert_shop', 'sandwich_shop', 'tea_house', 'deli', 'fast_food_restaurant', 'food_court', 'meal_takeaway', 'meal_delivery'].includes(entry),
    ) ||
    primaryType;
  if (!specific || ['restaurant', 'food', 'food_court', 'point_of_interest', 'establishment'].includes(specific)) return null;
  const label = String(specific)
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
    .replace(/ Restaurant$/, '')
    .trim();
  return label || null;
};

const googleVenueFromPlace = (place, fallbackVenue = {}, source = 'google-places') => {
  const name = String(place?.displayName?.text ?? '').trim();
  const types = (Array.isArray(place?.types) ? place.types : []).map(String);
  const primaryType = String(place?.primaryType ?? '').trim();
  const foodType = [primaryType, ...types].find(isGoogleFoodType) ?? null;
  if (!name || !foodType) return null;
  const lat = Number(place?.location?.latitude);
  const lon = Number(place?.location?.longitude);
  return {
    name,
    city: String(fallbackVenue?.city ?? '').trim(),
    area: String(fallbackVenue?.area ?? '').trim(),
    foodType,
    nonFood: false,
    cuisine: googleCuisine(primaryType, types) || null,
    address: String(place?.formattedAddress ?? fallbackVenue?.address ?? '').trim(),
    website: null,
    source,
    googlePlaceId: String(place?.id ?? ''),
    primaryType: primaryType || null,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
  };
};

const googlePlacesAvailable = () =>
  Boolean(config.googlePlacesKey) && !config.googlePlacesDisabled && !placesDisabledReason;

const placesErrorMessage = async (response) => {
  try {
    const body = await response.json();
    return String(body?.error?.message || body?.error?.status || JSON.stringify(body)).slice(0, 300);
  } catch {
    return String(response.statusText || '').slice(0, 300);
  }
};

const recordPlacesError = (label, status, message) => {
  const entry = `${label}: ${status ? `HTTP ${status} ` : ''}${message}`.trim();
  if (placesErrors.length < 20) placesErrors.push(entry);
  log(`! Places ${entry}`);
  const text = String(message || '').toLowerCase();
  const fatal =
    status === 401 ||
    status === 403 ||
    status === 429 ||
    (status === 400 &&
      /api key|not authorized|not enabled|disabled|billing|permission|referer|restriction|invalid.*key/i.test(text));
  if (fatal && !placesDisabledReason) {
    placesDisabledReason = `${status ? `HTTP ${status}: ` : ''}${message}`;
    log(`! Places: disabling further Google Places calls (${placesDisabledReason}); continuing with OSM only.`);
  }
};

const canCallPlaces = () => {
  if (!googlePlacesAvailable()) return false;
  if (placesCalls >= config.placesCap) {
    if (!placesCapHit) {
      placesCapHit = true;
      log(`! Places: call cap reached (${config.placesCap}); skipping further Google Places lookups.`);
    }
    return false;
  }
  return true;
};

const loadPlacesCache = async () => {
  if (placesCacheLoaded) return;
  placesCacheLoaded = true;
  const saved = await readJson(placesCacheFile, null);
  if (!saved || typeof saved !== 'object') return;
  placesCache.details = saved.details && typeof saved.details === 'object' ? saved.details : {};
  placesCache.nearby = saved.nearby && typeof saved.nearby === 'object' ? saved.nearby : {};
};

const savePlacesCache = async () => {
  if (!placesDirty) return;
  await writeJson(placesCacheFile, {
    schema: 1,
    updated: new Date().toISOString().slice(0, 10),
    details: placesCache.details,
    nearby: placesCache.nearby,
  });
  placesDirty = false;
};

async function googlePlaceDetails(placeId) {
  if (!googlePlacesAvailable()) return null;
  await loadPlacesCache();
  const cached = placesCache.details[placeId];
  if (cached) {
    placesCacheHits += 1;
    return cached.data ?? null;
  }
  if (!canCallPlaces()) return null;

  placesCalls += 1;
  placesDetailsCalls += 1;
  let response;
  try {
    const url = new URL(`${PLACES_API}/places/${encodeURIComponent(placeId)}`);
    url.searchParams.set('fields', PLACES_DETAILS_FIELDS);
    url.searchParams.set('languageCode', 'en');
    response = await fetch(url, {
      headers: { 'X-Goog-Api-Key': config.googlePlacesKey, accept: 'application/json' },
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error) {
    recordPlacesError(`details ${placeId}`, 0, error.message);
    return null;
  }
  if (!response.ok) {
    recordPlacesError(`details ${placeId}`, response.status, await placesErrorMessage(response));
    return null;
  }
  const data = await response.json();
  placesCache.details[placeId] = { fetchedAt: new Date().toISOString(), data };
  placesDirty = true;
  if (placesCalls % 5 === 0) await savePlacesCache();
  if (config.verbose) log(`  places details: ${data?.displayName?.text || placeId}`);
  return data;
}

async function googleNearbyPlaces(lat, lon, radius) {
  if (!googlePlacesAvailable() || !radius || radius <= 0) return [];
  await loadPlacesCache();
  const key = `${lat.toFixed(5)},${lon.toFixed(5)},${Math.round(radius)}`;
  const cached = placesCache.nearby[key];
  if (cached) {
    placesCacheHits += 1;
    return Array.isArray(cached.data?.places) ? cached.data.places : [];
  }
  if (!canCallPlaces()) return [];

  placesCalls += 1;
  placesNearbyCalls += 1;
  let response;
  try {
    response = await fetch(`${PLACES_API}/places:searchNearby`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': config.googlePlacesKey,
        'X-Goog-FieldMask': PLACES_NEARBY_FIELDS,
        accept: 'application/json',
      },
      body: JSON.stringify({
        includedTypes: PLACES_NEARBY_TYPES,
        maxResultCount: 3,
        rankPreference: 'DISTANCE',
        locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: Math.max(1, Math.round(radius)) } },
        languageCode: 'en',
      }),
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error) {
    recordPlacesError(`nearby ${key}`, 0, error.message);
    return [];
  }
  if (!response.ok) {
    recordPlacesError(`nearby ${key}`, response.status, await placesErrorMessage(response));
    return [];
  }
  const data = await response.json();
  placesCache.nearby[key] = {
    fetchedAt: new Date().toISOString(),
    lat,
    lon,
    radius: Math.round(radius),
    data,
  };
  placesDirty = true;
  if (placesCalls % 5 === 0) await savePlacesCache();
  if (config.verbose) log(`  places nearby: ${(data?.places ?? []).length} result(s) around ${key}`);
  return Array.isArray(data?.places) ? data.places : [];
}

async function resolveTimelineGoogleVenue(cluster, fallbackVenue) {
  if (!googlePlacesAvailable()) return null;
  const placeIds = [
    ...new Set(cluster.photos.map((photo) => photo.timeline?.placeId).filter(Boolean)),
  ];
  if (!placeIds.length) return null;
  let best = null;
  for (const placeId of placeIds) {
    if (!googlePlacesAvailable()) break;
    const details = await googlePlaceDetails(placeId);
    const venue = details ? googleVenueFromPlace(details, fallbackVenue, 'google-details') : null;
    if (!venue) continue;
    venue.googlePlaceId = placeId;
    const distance =
      Number.isFinite(venue.lat) && Number.isFinite(venue.lon)
        ? haversine(cluster.centroid, { lat: venue.lat, lon: venue.lon })
        : Infinity;
    if (!best || distance < best.distance) best = { venue, placeId, distance };
  }
  return best;
}

async function resolveNearbyGoogleVenue(cluster, fallbackVenue) {
  if (!googlePlacesAvailable() || !config.nearestVenueRadius || config.nearestVenueRadius <= 0) return null;
  const places = await googleNearbyPlaces(
    cluster.centroid.lat,
    cluster.centroid.lon,
    config.nearestVenueRadius,
  );
  let best = null;
  for (const place of places) {
    const venue = googleVenueFromPlace(place, fallbackVenue, 'google-nearby');
    if (!venue) continue;
    const distance =
      Number.isFinite(venue.lat) && Number.isFinite(venue.lon)
        ? haversine(cluster.centroid, { lat: venue.lat, lon: venue.lon })
        : Infinity;
    if (distance > config.nearestVenueRadius) continue;
    if (!best || distance < best.distance) best = { venue, placeId: venue.googlePlaceId, distance };
  }
  return best;
}

/* ── Clustering and dedupe ──────────────────────────────────── */

function clusterPhotos(photos) {
  const clusters = [];

  for (const photo of [...photos].sort(
    (a, b) => a.date.localeCompare(b.date) || String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')),
  )) {
    let best = null;
    let bestDistance = Infinity;

    for (const cluster of clusters) {
      const distance = haversine(photo, cluster.centroid);
      if (distance <= config.radius && distance < bestDistance) {
        best = cluster;
        bestDistance = distance;
      }
    }

    if (best) {
      best.photos.push(photo);
      const count = best.photos.length;
      best.centroid = {
        lat: best.photos.reduce((sum, entry) => sum + entry.lat, 0) / count,
        lon: best.photos.reduce((sum, entry) => sum + entry.lon, 0) / count,
      };
    } else {
      clusters.push({ photos: [photo], centroid: { lat: photo.lat, lon: photo.lon } });
    }
  }

  return clusters;
}

const slugify = (text) =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

const shortHash = (text) => {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
};

// Unicode-aware so non-Latin venue names in the same city do not collapse to "|city".
const dedupeKey = (name, city) =>
  `${String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')}|${String(city ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')}`;

/* ── Main ───────────────────────────────────────────────────── */

async function main() {
  if (!config.apiKey) {
    throw new Error(
      'IMMICH_API_KEY is not set. Create a key in Immich -> Account Settings -> API Keys and export it for this run (see docs/FOOD-AND-RESTAURANTS.md).',
    );
  }
  const startedAt = Date.now();

  if (existsSync(assetCacheFile)) assetCache = await readJson(assetCacheFile, {});
  if (existsSync(geocodeCacheFile)) geocodeCache = await readJson(geocodeCacheFile, {});
  if (existsSync(venueCacheFile)) venueCache = await readJson(venueCacheFile, {});
  if (existsSync(placesCacheFile)) await loadPlacesCache();
  await loadSearchCache();

  const previousFood = await readJson(config.out, { places: [], review: {}, generatedFrom: 'sample' });
  const previousReviewFile = await readJson(path.join(config.outDir, 'food-review-rows.json'), null);
  const previousReviewRows =
    previousReviewFile && Array.isArray(previousReviewFile.rows) ? previousReviewFile.rows.filter(Boolean) : [];
  const previousPlacesAssetsRaw = await readJson(path.join(config.outDir, 'places-assets.json'), null);
  const previousPlacesAssets =
    previousPlacesAssetsRaw &&
    typeof previousPlacesAssetsRaw === 'object' &&
    !Array.isArray(previousPlacesAssetsRaw)
      ? previousPlacesAssetsRaw.places && typeof previousPlacesAssetsRaw.places === 'object'
        ? previousPlacesAssetsRaw.places
        : previousPlacesAssetsRaw
      : {};

  if (!config.googlePlacesKey) {
    log('Places: GOOGLE_PLACES_API_KEY not set; using OSM only.');
  } else if (config.googlePlacesDisabled) {
    log('Places: disabled by --no-google-places; using OSM only.');
  } else {
    log(`Places: Google Places API enabled (cap ${config.placesCap} calls/run, cached in ${displayPath(placesCacheFile)}).`);
  }

  const discardedAssetIds = new Set();
  const discardedRows = new Set();
  if (config.discard) {
    if (!existsSync(config.discard)) {
      throw new Error(`Discard file not found: ${displayPath(config.discard)}`);
    }
    let rawDiscard;
    try {
      rawDiscard = JSON.parse(await readFile(config.discard, 'utf8'));
    } catch (error) {
      throw new Error(`Cannot read discard file ${displayPath(config.discard)}: ${error.message}`);
    }
    if (!rawDiscard || typeof rawDiscard !== 'object') {
      throw new Error(`Discard file ${displayPath(config.discard)} must be a JSON object with assetIds and rows arrays.`);
    }
    for (const entry of Array.isArray(rawDiscard.assetIds) ? rawDiscard.assetIds : []) {
      const text = String(entry ?? '').trim();
      if (text) discardedAssetIds.add(text);
    }
    for (const entry of Array.isArray(rawDiscard.rows) ? rawDiscard.rows : []) {
      const text = String(entry ?? '').trim();
      if (text) discardedRows.add(text);
    }
    log(
      `Discard ${displayPath(config.discard)}: ${compact(discardedAssetIds.size)} asset/photo id${discardedAssetIds.size === 1 ? '' : 's'}, ` +
        `${compact(discardedRows.size)} row${discardedRows.size === 1 ? '' : 's'} excluded.`,
    );
  } else {
    log('Discard: not configured; nothing excluded.');
  }
  const isDiscardedAsset = (assetId) => {
    const id = String(assetId);
    return discardedAssetIds.has(id) || discardedAssetIds.has(photoKey(id));
  };

  // Backwards-compatible discard semantics: older discard.json files only had
  // review-row/place ids. Resolve those ids to private asset IDs using the
  // previous review rows and places-assets map so old discarded photos can never
  // resurface through a broader scan or recalculated cluster/row id.
  let derivedDiscardAssetIds = 0;
  const addDiscardedAsset = (rawId) => {
    const id = String(rawId ?? '').trim();
    if (!id || discardedAssetIds.has(id)) return;
    discardedAssetIds.add(id);
    derivedDiscardAssetIds += 1;
  };
  for (const row of previousReviewRows) {
    if (!row?.id || !discardedRows.has(String(row.id))) continue;
    for (const assetId of Array.isArray(row.assetIds) ? row.assetIds : []) addDiscardedAsset(assetId);
  }
  for (const [placeId, assetIds] of Object.entries(previousPlacesAssets)) {
    if (!discardedRows.has(String(placeId))) continue;
    for (const assetId of Array.isArray(assetIds) ? assetIds : []) addDiscardedAsset(assetId);
  }
  if (derivedDiscardAssetIds > 0) {
    log(
      `Discard: derived ${compact(derivedDiscardAssetIds)} hidden asset id${derivedDiscardAssetIds === 1 ? '' : 's'} ` +
        `from discarded review-row/place ids.`,
    );
  }

  const previousKeptReviewRows = previousReviewRows.filter(
    (row) => row?.id && !discardedRows.has(String(row.id)),
  );
  const previousKeptReviewIds = new Set(previousKeptReviewRows.map((row) => String(row.id)));
  const previousPlaces = Array.isArray(previousFood?.places) ? previousFood.places : [];
  const previousPlacesById = new Map(
    previousPlaces.filter((place) => place?.id && !discardedRows.has(String(place.id))).map((place) => [String(place.id), place]),
  );
  const previousPlacesAssetsByAsset = new Map();
  for (const [placeId, assetIds] of Object.entries(previousPlacesAssets)) {
    if (!previousPlacesById.has(String(placeId))) continue;
    for (const assetId of Array.isArray(assetIds) ? assetIds : []) {
      const id = String(assetId ?? '').trim();
      if (!id || isDiscardedAsset(id)) continue;
      if (!previousPlacesAssetsByAsset.has(id)) previousPlacesAssetsByAsset.set(id, String(placeId));
    }
  }
  const seedAssetIds = new Set();
  for (const row of previousKeptReviewRows) {
    for (const assetId of Array.isArray(row.assetIds) ? row.assetIds : []) {
      const id = String(assetId ?? '').trim();
      if (id && !isDiscardedAsset(id)) seedAssetIds.add(id);
    }
  }
  for (const [placeId, assetIds] of Object.entries(previousPlacesAssets)) {
    if (!previousPlacesById.has(String(placeId))) continue;
    for (const assetId of Array.isArray(assetIds) ? assetIds : []) {
      const id = String(assetId ?? '').trim();
      if (id && !isDiscardedAsset(id)) seedAssetIds.add(id);
    }
  }
  log(
    `Existing state: ${compact(previousPlacesById.size)} kept place row${previousPlacesById.size === 1 ? '' : 's'}, ` +
      `${compact(previousKeptReviewIds.size)} kept review row${previousKeptReviewIds.size === 1 ? '' : 's'}, ` +
      `${compact(seedAssetIds.size)} kept asset${seedAssetIds.size === 1 ? '' : 's'} seeded into this scan.`,
  );

  let timeline = null;
  if (config.timeline) {
    if (!existsSync(config.timeline)) {
      throw new Error(`Timeline file not found: ${displayPath(config.timeline)}`);
    }
    timeline = await loadTimeline(config.timeline);
    const from = timeline.minMs != null ? new Date(timeline.minMs).toISOString().slice(0, 10) : '?';
    const to = timeline.maxMs != null ? new Date(timeline.maxMs).toISOString().slice(0, 10) : '?';
    log(
      `Timeline ${displayPath(config.timeline)}: ${compact(timeline.visits.length)} visits, ` +
        `${compact(timeline.pathPoints.length)} path points, ${compact(timeline.positions.length)} raw positions ` +
        `(${from} → ${to}).`,
    );
  } else {
    log('Timeline: not configured; no-GPS photos will stay in review.');
  }

  let source = 'smart';
  log(
    `Immich smart search: ${config.queries.length} quer${config.queries.length === 1 ? 'y' : 'ies'} at ${config.immichUrl} ` +
      `(limit ${compact(config.limit)}/query, page ${compact(config.pageSize)}) …`,
  );
  let searchResult = { candidates: new Map(), stats: { queries: config.queries.length, queriesWithHits: 0, queryCacheHits: 0, failedQueries: [], rawHits: 0, uniqueImages: 0, videos: 0 } };
  try {
    searchResult = await smartSearchAll();
  } catch (error) {
    log(`! smart search failed: ${error.message}`);
  }
  let candidates = searchResult.candidates;
  let searchStats = searchResult.stats;

  if (!candidates.size && config.recent > 0) {
    log(`Smart search returned nothing; scanning ${config.recent} recent assets instead (may include non-food) …`);
    const recent = await recentAssets();
    candidates = new Map(recent.map((item) => [item.id, { ...compactSearchItem(item), queries: ['recent'], hits: 1 }]));
    searchStats = { ...searchStats, rawHits: recent.length, uniqueImages: candidates.size, queriesWithHits: 0 };
    source = 'recent';
  }

  const candidatesBeforeSeed = candidates.size;
  let seedAssetsAdded = 0;
  for (const id of seedAssetIds) {
    const existing = candidates.get(id);
    if (existing) {
      existing.existing = true;
      existing.queries = Array.isArray(existing.queries) ? existing.queries : [];
    } else {
      candidates.set(id, {
        id,
        type: 'IMAGE',
        fileCreatedAt: assetCache[id]?.timestamp ?? assetCache[id]?.date ?? null,
        localDateTime: assetCache[id]?.localDateTime ?? null,
        queries: [],
        hits: 0,
        existing: true,
      });
      seedAssetsAdded += 1;
    }
  }
  const newCandidates = [...candidates.values()].filter((candidate) => !assetCache[candidate.id]).length;

  if (!candidates.size) {
    throw new Error(
      `No assets returned by smart search for ${config.queries.length} quer${config.queries.length === 1 ? 'y' : 'ies'}. Nothing was written. ` +
        'Check the Immich URL/key and that machine learning is healthy, or run with --recent 100 as a fallback.',
    );
  }

  let candidateList = [...candidates.values()];
  const candidateTotal = candidateList.length;
  let candidatesSkippedByCap = 0;
  if (config.maxAssets > 0 && candidateList.length > config.maxAssets) {
    const seeded = candidateList.filter((candidate) => seedAssetIds.has(candidate.id) || candidate.existing);
    const rest = candidateList
      .filter((candidate) => !seedAssetIds.has(candidate.id) && !candidate.existing)
      .sort(
        (a, b) =>
          String(b.fileCreatedAt ?? '').localeCompare(String(a.fileCreatedAt ?? '')) ||
          (b.hits ?? 0) - (a.hits ?? 0) ||
          String(a.id).localeCompare(String(b.id)),
      );
    const room = Math.max(0, config.maxAssets - seeded.length);
    candidateList = [...seeded, ...rest.slice(0, room)];
    candidatesSkippedByCap = candidateTotal - candidateList.length;
    log(
      `Candidate cap: processing ${compact(candidateList.length)} of ${compact(candidateTotal)} unique candidate(s) ` +
        `(--max-assets ${config.maxAssets}); ${compact(candidatesSkippedByCap)} skipped.`,
    );
  }

  log(
    `Smart search: ${searchStats.queries} quer${searchStats.queries === 1 ? 'y' : 'ies'}, ` +
      `${compact(searchStats.rawHits)} raw hit${searchStats.rawHits === 1 ? '' : 's'} → ` +
      `${compact(searchStats.uniqueImages)} unique image${searchStats.uniqueImages === 1 ? '' : 's'} + ` +
      `${compact(seedAssetsAdded)} seeded existing = ${compact(candidateTotal)} candidate(s) ` +
      `(${compact(newCandidates)} not in asset cache; ${compact(searchStats.videos)} video hit${searchStats.videos === 1 ? '' : 's'} skipped; ` +
      `${compact(searchStats.queryCacheHits)} cached quer${searchStats.queryCacheHits === 1 ? 'y' : 'ies'}` +
      `${searchStats.failedQueries.length ? `; ${searchStats.failedQueries.length} failed query(s)` : ''}).`,
  );
  log(`Reading EXIF for ${compact(candidateList.length)} candidate(s) …`);

  const details = [];
  let done = 0;
  let discardedAssets = 0;
  let dateFiltered = 0;
  let assetFailures = 0;
  const cutoff = monthCutoff();
  await mapLimit(candidateList, 8, async (asset) => {
    try {
      if (isDiscardedAsset(asset.id)) {
        discardedAssets += 1;
        return;
      }
      const detail = await loadAssetDetail(asset.id);
      if (!detail) return;
      detail.date = isoDate(detail.date);
      if (!detail.date) return;
      if (cutoff && monthOf(detail.date) < cutoff) {
        dateFiltered += 1;
        return;
      }
      if (config.since && detail.date < config.since) {
        dateFiltered += 1;
        return;
      }
      if (config.until && detail.date > config.until) {
        dateFiltered += 1;
        return;
      }
      details.push(detail);
    } catch (error) {
      assetFailures += 1;
      log(`! asset ${asset.id}: ${error.message}`);
    } finally {
      done += 1;
      if (done % 500 === 0) log(`  … ${done}/${candidateList.length}`);
    }
  });

  await writeJson(assetCacheFile, assetCache);

  if (discardedAssets) {
    log(`Discard: skipped ${compact(discardedAssets)} asset${discardedAssets === 1 ? '' : 's'} before clustering/review.`);
  }
  if (dateFiltered) log(`Date filter: skipped ${compact(dateFiltered)} asset${dateFiltered === 1 ? '' : 's'}.`);
  if (assetFailures) log(`Asset fetch failures: ${compact(assetFailures)}.`);

  if (!details.length) {
    throw new Error('None of the returned assets had a usable date. Nothing was written.');
  }

  const withGps = [];
  const timelineMatched = [];
  const withoutGps = [];
  const timelineStats = { visit: 0, timelinePath: 0, rawPosition: 0, outside: 0, 'home-work': 0, 'no-match': 0 };
  for (const detail of details) {
    const timestamp = detail.timestamp ?? detail.date;
    if (validGps(detail.lat, detail.lon)) {
      const photo = { ...detail, lat: Number(detail.lat), lon: Number(detail.lon), origin: 'gps' };
      // The GPS location wins for clustering; Timeline metadata just helps
      // explain GPS photos that end up in review with no venue.
      if (timeline) {
        const match = matchTimeline(timeline, timestamp, config.timelineWindowMs);
        if (match.status === 'matched') photo.timeline = timelineMeta(match);
      }
      withGps.push(photo);
      continue;
    }

    if (timeline) {
      const match = matchTimeline(timeline, timestamp, config.timelineWindowMs);
      if (match.status === 'matched') {
        timelineStats[match.source] += 1;
        timelineMatched.push({
          ...detail,
          lat: match.lat,
          lon: match.lon,
          origin: 'timeline',
          timeline: timelineMeta(match),
        });
        continue;
      }
      timelineStats[match.status] += 1;
      withoutGps.push({ ...detail, origin: 'none', timelineStatus: match.status });
    } else {
      withoutGps.push({ ...detail, origin: 'none', timelineStatus: 'disabled' });
    }
  }

  const photosWithoutGpsTotal = withoutGps.length + timelineMatched.length;
  log(`EXIF: ${compact(withGps.length)} with GPS, ${compact(photosWithoutGpsTotal)} without.`);
  if (timeline) {
    log(
      `Timeline matched ${compact(timelineMatched.length)} no-GPS photo${timelineMatched.length === 1 ? '' : 's'} ` +
        `(${compact(timelineStats.visit)} visit, ${compact(timelineStats.timelinePath)} path point, ` +
        `${compact(timelineStats.rawPosition)} raw position); ${compact(timelineStats['home-work'])} home/work, ` +
        `${compact(timelineStats.outside)} outside range, ${compact(timelineStats['no-match'])} no nearby point.`,
    );
  }

  const clusters = clusterPhotos([...withGps, ...timelineMatched]);
  log(`Clustered into ${compact(clusters.length)} candidate places (radius ${config.radius} m).`);

  const review = [];
  for (const detail of withoutGps) {
    review.push({
      kind: 'no-gps',
      date: detail.date,
      photos: 1,
      city: '',
      lat: '',
      lon: '',
      assetIds: [detail.id],
      reason: timelineReviewReason(detail.timelineStatus),
    });
  }

  const imported = new Map();
  let geocoded = 0;
  let geocodeFailures = 0;
  let nearestVenueClusters = 0;
  let nearestVenuePhotos = 0;
  let googleDetailsClusters = 0;
  let googleDetailsPhotos = 0;
  let googleNearbyClusters = 0;
  let googleNearbyPhotos = 0;
  let timelinePhotosInVenue = 0;
  let timelinePhotosInReview = 0;
  let discardedClusters = 0;
  let discardedClusterPhotos = 0;
  const timelineVenueKeys = new Set();
  const placeIdFor = (venue) =>
    slugify(`${venue.name} ${venue.city}`) || `place-${shortHash(`${venue.name}|${venue.city}`)}`;

  for (const [index, cluster] of clusters.entries()) {
    const dates = cluster.photos.map((photo) => photo.date).sort();
    const timelineInfo = summarizeTimeline(cluster.photos);
    const timelinePhotosInCluster = cluster.photos.filter((photo) => photo.origin === 'timeline').length;

    let geocode = null;
    let geocodeError = null;
    try {
      geocode = await reverseGeocode(cluster.centroid.lat, cluster.centroid.lon);
      geocoded += 1;
    } catch (error) {
      geocodeFailures += 1;
      geocodeError = error;
      log(`! cluster ${index + 1} (${cluster.centroid.lat.toFixed(4)}, ${cluster.centroid.lon.toFixed(4)}): ${error.message}`);
    }

    const fallbackVenue = geocode ? readVenue(geocode) : null;
    let venue = fallbackVenue;
    const hasGpsPhoto = cluster.photos.some((photo) => photo.origin === 'gps');

    // Timeline-matched visits: Google Place Details is the primary name/address
    // source (unique placeIds are cached, so repeated visits are free).
    const timelineGoogle = await resolveTimelineGoogleVenue(cluster, fallbackVenue);
    if (timelineGoogle) {
      venue = { ...timelineGoogle.venue };
      googleDetailsClusters += 1;
      googleDetailsPhotos += cluster.photos.length;
      if (config.verbose) {
        log(
          `  google details: ${venue.name} — ${Math.round(timelineGoogle.distance)} m ` +
            `(${cluster.photos.length} photo${cluster.photos.length === 1 ? '' : 's'})`,
        );
      }
    }

    // GPS clusters still without a confirmed venue: Google Nearby Search (New)
    // first, then the OSM nearby-Nominatim fallback.
    if (
      (!venue || !venue.name || venue.nonFood || !venue.foodType) &&
      hasGpsPhoto &&
      config.nearestVenueRadius > 0 &&
      googlePlacesAvailable()
    ) {
      const googleNearby = await resolveNearbyGoogleVenue(cluster, fallbackVenue);
      if (googleNearby) {
        venue = { ...googleNearby.venue };
        googleNearbyClusters += 1;
        googleNearbyPhotos += cluster.photos.length;
        if (config.verbose) {
          log(
            `  google nearby: ${venue.name} — ${Math.round(googleNearby.distance)} m ` +
              `(${cluster.photos.length} photo${cluster.photos.length === 1 ? '' : 's'})`,
          );
        }
      }
    }

    let nearestFallback = null;
    if (
      (!venue || !venue.name || venue.nonFood || !venue.foodType) &&
      hasGpsPhoto &&
      config.nearestVenueRadius > 0
    ) {
      nearestFallback = await nearestFoodVenue(cluster.centroid.lat, cluster.centroid.lon, config.nearestVenueRadius);
      if (nearestFallback) {
        venue = { ...nearestFallback.place };
        nearestVenueClusters += 1;
        nearestVenuePhotos += cluster.photos.length;
        if (config.verbose) {
          log(
            `  nearest venue: ${venue.name} — ${Math.round(nearestFallback.distance)} m ` +
              `(${cluster.photos.length} photo${cluster.photos.length === 1 ? '' : 's'})`,
          );
        }
      }
    }

    if (!venue || !venue.name || venue.nonFood || !venue.foodType) {
      const reason = geocodeError
        ? geocodeError.message
        : !venue.name
          ? 'no venue name from reverse geocode (possibly home)'
          : venue.nonFood
            ? `not a food venue (${venue.foodType || 'residential'})`
            : 'could not confirm a food venue';
      timelinePhotosInReview += timelinePhotosInCluster;
      review.push({
        kind: geocodeError ? 'geocode-failed' : 'no-venue',
        date: dates[dates.length - 1],
        photos: cluster.photos.length,
        city: venue?.city || '',
        lat: cluster.centroid.lat.toFixed(5),
        lon: cluster.centroid.lon.toFixed(5),
        ...timelineInfo,
        assetIds: cluster.photos.map((photo) => photo.id),
        reason,
      });
      if (config.verbose) log(`  review: ${venue?.name || '(unnamed)'} — ${reason}`);
      continue;
    }

    const placeId = placeIdFor(venue);
    if (discardedRows.has(placeId)) {
      discardedClusters += 1;
      discardedClusterPhotos += cluster.photos.length;
      if (config.verbose) {
        log(`  discarded place: ${venue.name} — ${venue.city || '?'} (${cluster.photos.length} photo${cluster.photos.length === 1 ? '' : 's'})`);
      }
      continue;
    }

    const key = dedupeKey(venue.name, venue.city);
    if (timelinePhotosInCluster > 0) {
      timelinePhotosInVenue += timelinePhotosInCluster;
      timelineVenueKeys.add(key);
    }
    const first = dates[0];
    const last = dates[dates.length - 1];

    const clusterAssetIds = cluster.photos.map((photo) => String(photo.id));
    const existing = imported.get(key);
    if (existing) {
      existing.firstDate = existing.firstDate < first ? existing.firstDate : first;
      existing.lastDate = existing.lastDate > last ? existing.lastDate : last;
      existing.photos += cluster.photos.length;
      existing.cuisine = existing.cuisine || venue.cuisine;
      existing.website = existing.website || venue.website;
      existing.area = existing.area || venue.area;
      existing.assetIds.push(...clusterAssetIds);
    } else {
      imported.set(key, {
        id: placeId,
        name: venue.name,
        city: venue.city || 'Unknown',
        area: venue.area || '',
        cuisine: venue.cuisine || '',
        website: venue.website || '',
        address: venue.address,
        firstDate: first,
        lastDate: last,
        photos: cluster.photos.length,
        assetIds: clusterAssetIds,
      });
    }

    if (config.verbose) {
      log(`  ${venue.name} — ${venue.city || '?'} (${cluster.photos.length} photo${cluster.photos.length === 1 ? '' : 's'})`);
    }
  }

  if (clusters.length > 0 && geocoded === 0 && imported.size === 0) {
    throw new Error(
      `All ${clusters.length} reverse-geocode requests failed${geocodeFailures ? ` (${geocodeFailures} errors)` : ''}. Nothing was written; check Nominatim reachability.`,
    );
  }

  await savePlacesCache();
  await writeJson(geocodeCacheFile, geocodeCache);
  await writeJson(venueCacheFile, venueCache);

  const importedPlaces = [...imported.values()].map((place) => ({
    id: place.id,
    name: place.name,
    city: place.city,
    area: place.area || null,
    cuisine: place.cuisine || null,
    status: 'been',
    firstVisit: monthOf(place.firstDate),
    lastVisit: monthOf(place.lastDate),
    note: null,
    link: place.website || null,
    source: 'immich',
  }));
  const previous = previousFood;
  const previousImportedAll = (previous.places ?? []).filter((place) => place.status === 'been' && place.source === 'immich');
  // Rows the owner explicitly discarded should not trip the shrink guard.
  const previousImported = previousImportedAll.filter((place) => !discardedRows.has(String(place.id ?? '')));
  if (importedPlaces.length === 0 && previousImported.length > 0) {
    throw new Error(
      'No places could be confirmed this run, so the existing imported list was kept. ' +
        'Check reverse geocoding and try again (or inspect .food-import/food-review.csv).',
    );
  }
  if (
    !config.preserveExisting &&
    previousImported.length > 0 &&
    importedPlaces.length < previousImported.length / 2 &&
    !flag('allow-shrink')
  ) {
    throw new Error(
      `This run confirmed only ${importedPlaces.length} places but the current list has ${previousImported.length}; ` +
        'refusing to shrink it by more than half. Re-run with --allow-shrink if that is really correct.',
    );
  }

  const manualRows = previousPlaces.filter(
    (place) => place.source !== 'immich' && !discardedRows.has(String(place.id ?? '')),
  );
  for (const place of manualRows) {
    if (!place.name || !place.city) {
      throw new Error(
        `Manual row in ${displayPath(config.out)} needs both "name" and "city" (offending id: ${place.id ?? 'missing'}).`,
      );
    }
  }
  const publicManual = (place) => ({
    id: place.id ?? '',
    name: place.name,
    city: place.city,
    area: place.area ?? null,
    cuisine: place.cuisine ?? null,
    status: place.status === 'been' ? 'been' : 'want',
    firstVisit: place.firstVisit ?? null,
    lastVisit: place.lastVisit ?? null,
    note: place.note ?? null,
    link: place.link ?? null,
    source: place.source || 'manual',
    ...(Object.prototype.hasOwnProperty.call(place, 'sample') ? { sample: Boolean(place.sample) } : {}),
  });
  const sortPlaces = (a, b) => {
    if (a.status !== b.status) return a.status === 'been' ? -1 : 1;
    if (a.status === 'been') {
      return (b.lastVisit ?? '').localeCompare(a.lastVisit ?? '') || a.city.localeCompare(b.city) || a.name.localeCompare(b.name);
    }
    return a.city.localeCompare(b.city) || a.name.localeCompare(b.name);
  };

  const placesAssets = {};
  const matchedExistingDetail = new Map();
  let merged = [];
  let preservedExistingCount = 0;
  let newPlacesCount = 0;

  if (config.preserveExisting) {
    const previousByKey = new Map();
    for (const place of previousPlacesById.values()) previousByKey.set(dedupeKey(place.name, place.city), place);

    const matchedExistingIds = new Set();
    const newImportedEntries = [];
    for (const [key, entry] of imported.entries()) {
      let matchId = null;
      for (const assetId of entry.assetIds ?? []) {
        const mapped = previousPlacesAssetsByAsset.get(String(assetId));
        if (mapped && previousPlacesById.has(mapped)) {
          matchId = mapped;
          break;
        }
      }
      if (!matchId) {
        const byKey = previousByKey.get(key);
        if (byKey && previousPlacesById.has(String(byKey.id))) matchId = String(byKey.id);
      }
      if (!matchId && previousPlacesById.has(String(entry.id))) matchId = String(entry.id);
      if (matchId) {
        matchedExistingIds.add(matchId);
        matchedExistingDetail.set(matchId, entry);
      } else {
        newImportedEntries.push(entry);
      }
    }

    const newImportedPlaces = newImportedEntries.map((place) => ({
      id: place.id,
      name: place.name,
      city: place.city,
      area: place.area || null,
      cuisine: place.cuisine || null,
      status: 'been',
      firstVisit: monthOf(place.firstDate),
      lastVisit: monthOf(place.lastDate),
      note: null,
      link: place.website || null,
      source: 'immich',
    }));
    const preservedRows = previousPlaces
      .filter((place) => {
        if (discardedRows.has(String(place.id ?? ''))) return false;
        if (place.source !== 'immich' && place.sample && importedPlaces.length > 0) return false;
        return true;
      })
      .map((place) => ({ ...place }));
    preservedExistingCount = preservedRows.length;
    newPlacesCount = newImportedPlaces.length;
    merged = [...preservedRows, ...newImportedPlaces];

    // Preserve each existing place's asset order (so its existing thumbnails stay
    // first) and append any newly clustered photos for the same venue.
    for (const place of preservedRows) {
      const id = String(place.id ?? '');
      if (!id) continue;
      const assets = [];
      const oldAssets = Array.isArray(previousPlacesAssets[id]) ? previousPlacesAssets[id] : [];
      for (const rawId of oldAssets) {
        const assetId = String(rawId ?? '');
        if (assetId && !isDiscardedAsset(assetId) && !assets.includes(assetId)) assets.push(assetId);
      }
      const detail = matchedExistingDetail.get(id);
      for (const rawId of detail?.assetIds ?? []) {
        const assetId = String(rawId ?? '');
        if (assetId && !isDiscardedAsset(assetId) && !assets.includes(assetId)) assets.push(assetId);
      }
      if (assets.length) placesAssets[id] = assets;
    }
    for (const entry of newImportedEntries) {
      const assets = [];
      for (const rawId of entry.assetIds ?? []) {
        const assetId = String(rawId ?? '');
        if (assetId && !isDiscardedAsset(assetId) && !assets.includes(assetId)) assets.push(assetId);
      }
      if (assets.length) placesAssets[entry.id] = assets;
    }
    if (previousImported.length > 0 && importedPlaces.length < previousImported.length / 2) {
      log(
        `! Scan confirmed ${importedPlaces.length} of ${previousImported.length} existing imported places; ` +
          'keeping existing rows untouched as requested.',
      );
    }
  } else {
    const manualSamples = manualRows.filter((place) => place.sample);
    const manualReal = manualRows.filter((place) => !place.sample);
    // Real imports replace placeholder rows; hand-added/editor rows (want AND been) survive.
    const keepManual = importedPlaces.length > 0 ? manualReal : [...manualReal, ...manualSamples];
    merged = [...importedPlaces];
    const mergedByKey = new Map(importedPlaces.map((place) => [dedupeKey(place.name, place.city), place]));
    for (const rawPlace of keepManual) {
      const place = publicManual(rawPlace);
      const key = dedupeKey(place.name, place.city);
      const existing = mergedByKey.get(key);
      if (existing) {
        // Imported rows keep their updated visit months; fill any public metadata
        // missing from the import rather than emitting a duplicate.
        if (!existing.note && place.note) existing.note = place.note;
        if (!existing.link && place.link) existing.link = place.link;
        if (!existing.area && place.area) existing.area = place.area;
        if (!existing.cuisine && place.cuisine) existing.cuisine = place.cuisine;
        continue;
      }
      mergedByKey.set(key, place);
      merged.push(place);
    }
    for (const place of imported.values()) {
      placesAssets[place.id] = [...new Set((place.assetIds ?? []).map(String).filter((id) => !isDiscardedAsset(id)))];
    }
    newPlacesCount = importedPlaces.length;
  }
  merged.sort(sortPlaces);

  const noGpsByDate = new Map();
  for (const item of review.filter((entry) => entry.kind === 'no-gps')) {
    const key = `${item.date}\u0000${item.reason}`;
    const existing = noGpsByDate.get(key);
    if (existing) {
      existing.photos += 1;
      existing.assetIds.push(...(item.assetIds ?? []));
    } else {
      noGpsByDate.set(key, {
        kind: 'no-gps',
        date: item.date,
        photos: 1,
        city: '',
        lat: '',
        lon: '',
        assetIds: [...(item.assetIds ?? [])],
        reason: item.reason,
      });
    }
  }

  const reviewHash = (text) => {
    let hash = 5381;
    for (let index = 0; index < text.length; index += 1) {
      hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
    }
    return hash.toString(36);
  };
  const reviewProvisional = [
    ...[...noGpsByDate.values()].sort(
      (a, b) => b.date.localeCompare(a.date) || a.reason.localeCompare(b.reason),
    ),
    ...review.filter((entry) => entry.kind !== 'no-gps'),
  ];
  const usedReviewIds = new Set();
  const assignedReviewRows = reviewProvisional.map((row) => {
    const base = `review-${reviewHash([row.kind, row.date, row.city, row.lat, row.lon, row.reason].join('|'))}`;
    let id = base;
    let suffix = 2;
    while (usedReviewIds.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    usedReviewIds.add(id);
    return { ...row, id };
  });
  const discardedReviewRows = assignedReviewRows.filter((row) => discardedRows.has(row.id));
  const keptReviewRows = assignedReviewRows.filter((row) => !discardedRows.has(row.id));

  // Carry forward previously kept review rows whose id changed (for example if a
  // Timeline match moved some photos) but whose remaining assets were not placed.
  const assignedIds = new Set(assignedReviewRows.map((row) => row.id));
  const placedAssetIds = new Set(Object.values(placesAssets).flat().map(String));
  let restoredReviewRows = 0;
  for (const prev of previousKeptReviewRows) {
    const id = String(prev.id);
    if (assignedIds.has(id)) continue;
    const assets = (Array.isArray(prev.assetIds) ? prev.assetIds : [])
      .map(String)
      .filter((assetId) => !isDiscardedAsset(assetId));
    if (!assets.length || assets.some((assetId) => placedAssetIds.has(assetId))) continue;
    keptReviewRows.push({
      ...prev,
      id,
      assetIds: [...new Set(assets)],
      photos: Number(prev.photos) || assets.length,
    });
    assignedIds.add(id);
    restoredReviewRows += 1;
  }

  // Keep the editor feed bounded: previously kept rows always survive, then
  // unresolved GPS/no-venue rows, then newer no-GPS dates.
  const reviewBeforeCap = keptReviewRows.length;
  let reviewRows = keptReviewRows;
  let reviewCappedRows = 0;
  let reviewCappedPhotos = 0;
  if (config.reviewCap > 0 && keptReviewRows.length > config.reviewCap) {
    const priority = (row) =>
      previousKeptReviewIds.has(String(row.id))
        ? 0
        : row.kind === 'no-venue' || row.kind === 'geocode-failed'
          ? 1
          : 2;
    const ranked = [...keptReviewRows].sort(
      (a, b) =>
        priority(a) - priority(b) ||
        String(b.date ?? '').localeCompare(String(a.date ?? '')) ||
        (Number(b.photos) || 0) - (Number(a.photos) || 0) ||
        String(a.id).localeCompare(String(b.id)),
    );
    const selected = ranked.slice(0, config.reviewCap);
    const selectedIds = new Set(selected.map((row) => row.id));
    reviewRows = keptReviewRows.filter((row) => selectedIds.has(row.id));
    const capped = keptReviewRows.filter((row) => !selectedIds.has(row.id));
    reviewCappedRows = capped.length;
    reviewCappedPhotos = capped.reduce((sum, row) => sum + (Number(row.photos) || 0), 0);
  }
  const reviewNoGpsPhotos = reviewRows
    .filter((row) => row.kind === 'no-gps')
    .reduce((sum, row) => sum + (Number(row.photos) || 0), 0);
  const reviewNoVenuePhotos = reviewRows
    .filter((row) => row.kind === 'no-venue' || row.kind === 'geocode-failed')
    .reduce((sum, row) => sum + (Number(row.photos) || 0), 0);

  const output = {
    schema: 1,
    updated: new Date().toISOString().slice(0, 10),
    generatedFrom: importedPlaces.length > 0 ? 'immich' : (previous.generatedFrom === 'immich' ? 'immich' : 'sample'),
    places: merged,
    review: {
      photosWithoutGps: reviewNoGpsPhotos,
      photosWithoutVenue: reviewNoVenuePhotos,
    },
  };

  const beliRows = merged.map((place) => {
    const isImported = place.source === 'immich';
    const preserved = config.preserveExisting && previousPlacesById.has(String(place.id ?? ''));
    const detail = preserved
      ? matchedExistingDetail.get(String(place.id ?? '')) ?? imported.get(dedupeKey(place.name, place.city))
      : imported.get(dedupeKey(place.name, place.city));
    const useImportDates = isImported && !preserved;
    return {
      name: place.name,
      address: isImported
        ? detail?.address ?? place.address ?? ''
        : place.address ?? [place.area, place.city].filter(Boolean).join(', '),
      city: place.city,
      first_visit: useImportDates ? detail?.firstDate ?? '' : place.firstVisit ?? '',
      last_visit: useImportDates ? detail?.lastDate ?? '' : place.lastVisit ?? '',
      status: place.status,
      note:
        place.note ??
        (useImportDates
          ? `Imported from ${detail?.photos ?? 1} food photo${detail?.photos === 1 ? '' : 's'}; add a note.`
          : ''),
    };
  });

  const wantRows = merged
    .filter((place) => place.status === 'want')
    .map((place) => ({
      name: place.name,
      address: place.address ?? [place.area, place.city].filter(Boolean).join(', '),
    }));

  const summary = {
    been: merged.filter((place) => place.status === 'been').length,
    want: merged.filter((place) => place.status === 'want').length,
    preservedExisting: preservedExistingCount,
    newPlaces: newPlacesCount,
    review: reviewRows.length,
    reviewBeforeCap,
    reviewCappedRows,
    reviewCappedPhotos,
    restoredReviewRows,
    noGps: reviewNoGpsPhotos,
    noVenue: reviewNoVenuePhotos,
    queries: config.queries,
    queryCount: searchStats.queries,
    searchLimit: config.limit,
    searchPageSize: config.pageSize,
    rawSearchHits: searchStats.rawHits,
    uniqueSearchImages: searchStats.uniqueImages,
    searchCacheHits: searchStats.queryCacheHits,
    searchFailedQueries: searchStats.failedQueries.length,
    candidatesTotal: candidateTotal,
    candidatesProcessed: candidateList.length,
    candidatesSkippedByCap,
    newCandidates,
    derivedDiscardAssetIds,
    discardedAssets,
    discardedAssetIdsTotal: discardedAssetIds.size,
    discardedRows: discardedRows.size,
    discardedReviewRows: discardedReviewRows.length,
    discardedClusters,
    discardedClusterPhotos,
    dateFiltered,
    assetFailures,
    geocoded,
    failed: geocodeFailures,
    nearestVenueClusters,
    nearestVenuePhotos,
    nearestVenueLookups,
    nearestVenueCacheHits,
    nearestVenueCapHit,
    nearestVenueSkippedClusters,
    googleDetailsClusters,
    googleDetailsPhotos,
    googleNearbyClusters,
    googleNearbyPhotos,
    placesCalls,
    placesDetailsCalls,
    placesNearbyCalls,
    placesCap: config.placesCap,
    placesCacheHits,
    placesCapHit,
    placesCostProxyUsd: Number(
      (placesDetailsCalls * PLACES_DETAILS_COST_USD + placesNearbyCalls * PLACES_NEARBY_COST_USD).toFixed(4),
    ),
    placesDisabledReason,
    placesErrors: placesErrors.slice(0, 10),
    source,
    preserveExisting: config.preserveExisting,
    timelineEnabled: Boolean(timeline),
    timelineMatched: timelineMatched.length,
    timelinePhotosInVenue,
    timelinePhotosInReview,
    timelineVenues: timelineVenueKeys.size,
    timelineHomeWork: timelineStats['home-work'],
    timelineOutside: timelineStats.outside,
    timelineNoMatch: timelineStats['no-match'],
    durationMs: Date.now() - startedAt,
  };

  if (config.dryRun) {
    log(
      `Dry run: would write ${summary.been} been / ${summary.want} want places, ` +
        `${summary.preservedExisting} existing row(s) preserved + ${summary.newPlaces} new place(s); ` +
        `${summary.review} review row(s) (${summary.noGps} no-GPS photos, ${summary.noVenue} without venue)` +
        `${summary.reviewCappedRows ? `, ${summary.reviewCappedRows} row(s)/${summary.reviewCappedPhotos} photo(s) capped` : ''}.`,
    );
    if (summary.timelineEnabled) {
      log(
        `  Timeline: ${summary.timelineMatched} matched, ${summary.timelinePhotosInVenue} joined ` +
          `${summary.timelineVenues} venue${summary.timelineVenues === 1 ? '' : 's'}, ` +
          `${summary.timelinePhotosInReview} stay in review.`,
      );
    }
    if (summary.placesCalls || summary.placesCacheHits) {
      log(
        `  Google Places (dry run): ${summary.placesCalls} call(s) (${summary.placesDetailsCalls} details, ` +
          `${summary.placesNearbyCalls} nearby; ~$${summary.placesCostProxyUsd.toFixed(2)} cost proxy, cap ${summary.placesCap}), ` +
          `${summary.placesCacheHits} cache hit(s), ${summary.googleDetailsClusters} details + ` +
          `${summary.googleNearbyClusters} nearby cluster(s) resolved.`,
      );
    }
    if (summary.discardedAssets || summary.discardedRows) {
      log(
        `  Discard (dry run): ${summary.discardedAssets} asset(s), ${summary.discardedReviewRows} review row(s), ` +
          `${summary.discardedClusters} place cluster(s) excluded.`,
      );
    }
    if (summary.placesDisabledReason) log(`  Places disabled: ${summary.placesDisabledReason}`);
    if (summary.placesErrors.length) log(`  Places errors: ${summary.placesErrors.join('; ')}`);
    log(`Dry run finished in ${(summary.durationMs / 1000).toFixed(1)}s.`);
    return;
  }

  await writeJson(config.out, output);
  await writeCsv(
    path.join(config.outDir, 'beli-import.csv'),
    ['name', 'address', 'city', 'first_visit', 'last_visit', 'status', 'note'],
    beliRows,
  );
  await writeCsv(path.join(config.outDir, 'google-maps-want.csv'), ['name', 'address'], wantRows);
  await writeCsv(
    path.join(config.outDir, 'food-review.csv'),
    ['kind', 'date', 'photos', 'city', 'lat', 'lon', 'reason', 'timeline_source', 'place_id', 'semantic_type'],
    reviewRows,
  );
  const privateReviewRows = reviewRows.map((row) => ({
    id: row.id,
    kind: row.kind,
    date: row.date,
    photos: row.photos,
    city: row.city || null,
    lat: row.lat || null,
    lon: row.lon || null,
    reason: row.reason || '',
    timeline_source: row.timeline_source || '',
    place_id: row.place_id || '',
    semantic_type: row.semantic_type || '',
    assetIds: [...new Set(row.assetIds ?? [])],
  }));
  await writeJson(path.join(config.outDir, 'food-review-rows.json'), {
    schema: 1,
    updated: new Date().toISOString().slice(0, 10),
    rows: privateReviewRows,
  });
  await writeJson(path.join(config.outDir, 'places-assets.json'), placesAssets);

  log(
    `Wrote ${displayPath(config.out)}: ${summary.been} been, ${summary.want} want, ` +
      `${summary.preservedExisting} existing row(s) preserved + ${summary.newPlaces} new, ` +
      `${summary.review} review row${summary.review === 1 ? '' : 's'} (${summary.noGps} no-GPS photos, ${summary.noVenue} without venue` +
      `${summary.reviewCappedRows ? `; capped ${summary.reviewCappedRows} row(s)/${summary.reviewCappedPhotos} photos` : ''}).`,
  );
  if (summary.reviewCappedRows) {
    log(
      `  Review cap: kept ${summary.review} of ${summary.reviewBeforeCap} row(s) at --review-cap ${config.reviewCap}; ` +
        `${summary.reviewCappedRows} older/newer rows (${summary.reviewCappedPhotos} photos) skipped for this batch.`,
    );
  }
  if (summary.timelineEnabled) {
    log(
      `  Timeline: ${summary.timelineMatched} no-GPS photos matched; ${summary.timelinePhotosInVenue} joined ` +
        `${summary.timelineVenues} venue${summary.timelineVenues === 1 ? '' : 's'}, ${summary.timelinePhotosInReview} ` +
        `stayed in review; ${summary.timelineHomeWork} home/work, ${summary.timelineOutside} outside range, ` +
        `${summary.timelineNoMatch} no nearby point.`,
    );
  }
  if (summary.googleDetailsClusters > 0 || summary.googleNearbyClusters > 0 || summary.placesCalls > 0 || summary.placesCacheHits > 0) {
    log(
      `  Google Places: ${summary.placesCalls} call(s) (${summary.placesDetailsCalls} details, ${summary.placesNearbyCalls} nearby; ` +
        `~$${summary.placesCostProxyUsd.toFixed(2)} cost proxy, cap ${summary.placesCap}; ` +
        `${summary.placesCacheHits} cache hit${summary.placesCacheHits === 1 ? '' : 's'}); ` +
        `${summary.googleDetailsClusters} Timeline cluster${summary.googleDetailsClusters === 1 ? '' : 's'} ` +
        `(${summary.googleDetailsPhotos} photo${summary.googleDetailsPhotos === 1 ? '' : 's'}) via Place Details, ` +
        `${summary.googleNearbyClusters} GPS cluster${summary.googleNearbyClusters === 1 ? '' : 's'} ` +
        `(${summary.googleNearbyPhotos} photo${summary.googleNearbyPhotos === 1 ? '' : 's'}) via Nearby Search.`,
    );
  }
  if (summary.placesCapHit) log(`  Google Places call cap hit at ${config.placesCap}; remaining clusters fell back to OSM/review.`);
  if (summary.placesDisabledReason) log(`  Google Places disabled: ${summary.placesDisabledReason}`);
  if (summary.placesErrors.length) log(`  Google Places errors: ${summary.placesErrors.join('; ')}`);
  if (summary.nearestVenueClusters > 0 || summary.nearestVenueCapHit) {
    log(
      `  Nearest-venue fallback resolved ${summary.nearestVenueClusters} cluster${summary.nearestVenueClusters === 1 ? '' : 's'} ` +
        `(${summary.nearestVenuePhotos} photo${summary.nearestVenuePhotos === 1 ? '' : 's'}; ` +
        `${summary.nearestVenueLookups} lookup${summary.nearestVenueLookups === 1 ? '' : 's'}, ` +
        `${summary.nearestVenueCacheHits} cache hit${summary.nearestVenueCacheHits === 1 ? '' : 's'}${summary.nearestVenueCapHit ? `, ${summary.nearestVenueSkippedClusters} skipped at cap ${config.nearestCap}` : ''}).`,
    );
  }
  if (summary.noVenue) log(`  ${summary.noVenue} photos had no confirmable food venue and went to review.`);
  if (summary.discardedAssets || summary.discardedRows) {
    log(
      `  Discard: skipped ${summary.discardedAssets} asset(s), ${summary.discardedReviewRows} review row(s), ` +
        `${summary.discardedClusters} place cluster(s) (${summary.discardedClusterPhotos} photo(s)).`,
    );
  }
  log(
    `Private exports: ${displayPath(config.outDir)}/{beli-import,google-maps-want,food-review}.csv, ` +
      `food-review-rows.json, places-assets.json`,
  );
  log(`Done in ${(summary.durationMs / 1000).toFixed(1)}s.`);
}

try {
  await main();
} catch (error) {
  log(`food-import: ${error.message}`);
  process.exit(1);
}

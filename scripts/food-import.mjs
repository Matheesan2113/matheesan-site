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
 *
 * Photos without GPS are never guessed onto the list — they are grouped by date and
 * written to the review CSV. See docs/FOOD-AND-RESTAURANTS.md.
 *
 * No dependencies. Node >= 22.
 */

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

if (flag('help') || flag('h')) {
  console.log(`Usage: node scripts/food-import.mjs [options]

Environment:
  IMMICH_URL              default http://10.0.30.11:2283
  IMMICH_API_KEY          required (Immich -> Settings -> API Keys)
  NOMINATIM_URL           default https://nominatim.openstreetmap.org
  NOMINATIM_USER_AGENT    default matheesan-food-import/1.0 (+https://matheesan.ca)
  FOOD_MAX_AGE_MONTHS     only import photos newer than this (0 = no cutoff)

Options:
  --query <text>          Immich smart-search query (default "food")
  --limit <n>             max assets to look at (default 500)
  --months <n>            override FOOD_MAX_AGE_MONTHS
  --radius <metres>       GPS cluster radius (default 80)
  --recent <n>            fallback: scan this many recent assets if smart search is
                          unavailable or empty (default 0 = off; can include non-food)
  --out <path>            public JSON (default src/data/food.json)
  --out-dir <path>        private working dir (default .food-import)
  --dry-run               print what would be written, change nothing
  --allow-shrink          allow the imported list to lose more than half its places
  --verbose               log each cluster
  --help                  this text
`);
  process.exit(0);
}

const config = {
  immichUrl: (process.env.IMMICH_URL || 'http://10.0.30.11:2283').replace(/\/+$/, ''),
  apiKey: process.env.IMMICH_API_KEY || '',
  query: value('query', 'food'),
  limit: positive(value('limit', '500'), 500),
  months: positive(value('months', process.env.FOOD_MAX_AGE_MONTHS || '0'), 0),
  radius: positive(value('radius', '80'), 80),
  recent: positive(value('recent', '0'), 0),
  nominatimUrl: (process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org').replace(/\/+$/, ''),
  userAgent: process.env.NOMINATIM_USER_AGENT || 'matheesan-food-import/1.0 (+https://matheesan.ca)',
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

async function smartSearch() {
  const found = [];
  const seen = new Set();
  let page = 1;

  while (found.length < config.limit) {
    const response = await api('/api/search/smart', {
      method: 'POST',
      body: JSON.stringify({ query: config.query, page, size: 100 }),
    });
    const { items, next } = pageItems(response);

    for (const item of items) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      found.push(item);
      if (found.length >= config.limit) break;
    }

    if (!items.length || !next || String(next) === String(page)) break;
    page = Number(next);
  }

  return found;
}

async function recentAssets() {
  const found = [];
  let page = 1;

  while (found.length < config.recent) {
    const response = await api('/api/search/metadata', {
      method: 'POST',
      body: JSON.stringify({ page, size: 100, type: 'IMAGE' }),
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

async function loadAssetDetail(id) {
  const cache = assetCache; // map id -> { fetchedAt, date, lat, lon }
  const cached = cache[id];
  if (cached && Date.now() - cached.fetchedAt < 7 * 24 * 60 * 60 * 1000) {
    return cached;
  }

  const asset = await api(`/api/assets/${encodeURIComponent(id)}`);
  if (asset.type && asset.type !== 'IMAGE') return null;

  const exif = asset.exifInfo ?? {};
  const detail = {
    id,
    fetchedAt: Date.now(),
    date: exif.dateTimeOriginal || asset.fileCreatedAt || asset.localDateTime || null,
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

/* ── Nominatim ──────────────────────────────────────────────── */

const geocodeCacheFile = path.join(config.outDir, 'nominatim-cache.json');
let geocodeCache = {};
let geocodeRequests = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function reverseGeocode(lat, lon) {
  const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  if (geocodeCache[key]) return geocodeCache[key];

  // Nominatim policy: absolute maximum 1 request/second, cache, identify the app.
  await sleep(1_100);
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

/* ── Clustering and dedupe ──────────────────────────────────── */

function clusterPhotos(photos) {
  const clusters = [];

  for (const photo of [...photos].sort((a, b) => a.date.localeCompare(b.date))) {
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

const dedupeKey = (name, city) => `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}|${city.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

/* ── Main ───────────────────────────────────────────────────── */

async function main() {
  if (!config.apiKey) {
    throw new Error(
      'IMMICH_API_KEY is not set. Create a key in Immich -> Account Settings -> API Keys and export it for this run (see docs/FOOD-AND-RESTAURANTS.md).',
    );
  }

  if (existsSync(assetCacheFile)) assetCache = await readJson(assetCacheFile, {});
  if (existsSync(geocodeCacheFile)) geocodeCache = await readJson(geocodeCacheFile, {});

  log(`Immich smart search "${config.query}" at ${config.immichUrl} …`);
  let source = 'smart';
  let assets = [];
  try {
    assets = await smartSearch();
  } catch (error) {
    log(`! smart search failed: ${error.message}`);
  }

  if (!assets.length && config.recent > 0) {
    log(`Smart search returned nothing; scanning ${config.recent} recent assets instead (may include non-food) …`);
    assets = await recentAssets();
    source = 'recent';
  }

  if (!assets.length) {
    throw new Error(
      `No assets returned by smart search for "${config.query}". Nothing was written. ` +
        'Check the Immich URL/key and that machine learning is healthy, or run with --recent 100 as a fallback.',
    );
  }

  log(`Found ${compact(assets.length)} candidate photos; reading EXIF …`);

  const details = [];
  let done = 0;
  await mapLimit(assets, 4, async (asset) => {
    try {
      const detail = await loadAssetDetail(asset.id);
      if (!detail) return;
      detail.date = isoDate(detail.date);
      if (!detail.date) return;
      const cutoff = monthCutoff();
      if (cutoff && monthOf(detail.date) < cutoff) return;
      details.push(detail);
    } catch (error) {
      log(`! asset ${asset.id}: ${error.message}`);
    } finally {
      done += 1;
      if (done % 50 === 0) log(`  … ${done}/${assets.length}`);
    }
  });

  await writeJson(assetCacheFile, assetCache);

  if (!details.length) {
    throw new Error('None of the returned assets had a usable date. Nothing was written.');
  }

  const withGps = [];
  const withoutGps = [];
  for (const detail of details) {
    if (validGps(detail.lat, detail.lon)) {
      withGps.push({ ...detail, lat: Number(detail.lat), lon: Number(detail.lon) });
    } else {
      withoutGps.push(detail);
    }
  }

  log(`EXIF: ${compact(withGps.length)} with GPS, ${compact(withoutGps.length)} without.`);

  const clusters = clusterPhotos(withGps);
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
      reason: 'no GPS in EXIF',
    });
  }

  const imported = new Map();
  let geocoded = 0;
  let geocodeFailures = 0;

  for (const [index, cluster] of clusters.entries()) {
    const dates = cluster.photos.map((photo) => photo.date).sort();
    let geocode;
    try {
      geocode = await reverseGeocode(cluster.centroid.lat, cluster.centroid.lon);
      geocoded += 1;
    } catch (error) {
      geocodeFailures += 1;
      log(`! cluster ${index + 1} (${cluster.centroid.lat.toFixed(4)}, ${cluster.centroid.lon.toFixed(4)}): ${error.message}`);
      review.push({
        kind: 'geocode-failed',
        date: dates[dates.length - 1],
        photos: cluster.photos.length,
        city: '',
        lat: cluster.centroid.lat.toFixed(5),
        lon: cluster.centroid.lon.toFixed(5),
        reason: error.message,
      });
      continue;
    }

    const venue = readVenue(geocode);
    if (!venue.name || venue.nonFood || !venue.foodType) {
      const reason = !venue.name
        ? 'no venue name from reverse geocode (possibly home)'
        : venue.nonFood
          ? `not a food venue (${venue.foodType || 'residential'})`
          : 'could not confirm a food venue';
      review.push({
        kind: 'no-venue',
        date: dates[dates.length - 1],
        photos: cluster.photos.length,
        city: venue.city,
        lat: cluster.centroid.lat.toFixed(5),
        lon: cluster.centroid.lon.toFixed(5),
        reason,
      });
      if (config.verbose) log(`  review: ${venue.name || '(unnamed)'} — ${reason}`);
      continue;
    }

    const key = dedupeKey(venue.name, venue.city);
    const first = dates[0];
    const last = dates[dates.length - 1];

    const existing = imported.get(key);
    if (existing) {
      existing.firstDate = existing.firstDate < first ? existing.firstDate : first;
      existing.lastDate = existing.lastDate > last ? existing.lastDate : last;
      existing.photos += cluster.photos.length;
      existing.cuisine = existing.cuisine || venue.cuisine;
      existing.website = existing.website || venue.website;
      existing.area = existing.area || venue.area;
    } else {
      imported.set(key, {
        name: venue.name,
        city: venue.city || 'Unknown',
        area: venue.area || '',
        cuisine: venue.cuisine || '',
        website: venue.website || '',
        address: venue.address,
        firstDate: first,
        lastDate: last,
        photos: cluster.photos.length,
      });
    }

    if (config.verbose) {
      log(`  ${venue.name} — ${venue.city || '?'} (${cluster.photos.length} photo${cluster.photos.length === 1 ? '' : 's'})`);
    }
  }

  if (clusters.length > 0 && geocoded === 0) {
    throw new Error(
      `All ${clusters.length} reverse-geocode requests failed${geocodeFailures ? ` (${geocodeFailures} errors)` : ''}. Nothing was written; check Nominatim reachability.`,
    );
  }

  await writeJson(geocodeCacheFile, geocodeCache);

  const importedPlaces = [...imported.values()].map((place) => ({
    id: slugify(`${place.name} ${place.city}`),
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

  const previous = await readJson(config.out, { places: [], review: {}, generatedFrom: 'sample' });
  const previousImported = (previous.places ?? []).filter((place) => place.status === 'been' && place.source === 'immich');
  if (importedPlaces.length === 0 && previousImported.length > 0) {
    throw new Error(
      'No places could be confirmed this run, so the existing imported list was kept. ' +
        'Check reverse geocoding and try again (or inspect .food-import/food-review.csv).',
    );
  }
  if (
    previousImported.length > 0 &&
    importedPlaces.length < previousImported.length / 2 &&
    !flag('allow-shrink')
  ) {
    throw new Error(
      `This run confirmed only ${importedPlaces.length} places but the current list has ${previousImported.length}; ` +
        'refusing to shrink it by more than half. Re-run with --allow-shrink if that is really correct.',
    );
  }

  const manual = (previous.places ?? []).filter((place) => place.status === 'want' && place.source !== 'immich');
  for (const place of manual) {
    if (!place.name || !place.city) {
      throw new Error(
        `Manual want row in ${displayPath(config.out)} needs both "name" and "city" (offending id: ${place.id ?? 'missing'}).`,
      );
    }
  }
  const manualSamples = manual.filter((place) => place.sample);
  const manualReal = manual.filter((place) => !place.sample);

  // Real imports replace placeholder rows; hand-added want rows always survive.
  const keepManual = importedPlaces.length > 0 ? manualReal : [...manualReal, ...manualSamples];
  const taken = new Set(importedPlaces.map((place) => dedupeKey(place.name, place.city)));
  const merged = [
    ...importedPlaces,
    ...keepManual.filter((place) => !taken.has(dedupeKey(place.name, place.city))),
  ];

  const sortPlaces = (a, b) => {
    if (a.status !== b.status) return a.status === 'been' ? -1 : 1;
    if (a.status === 'been') {
      return (b.lastVisit ?? '').localeCompare(a.lastVisit ?? '') || a.city.localeCompare(b.city) || a.name.localeCompare(b.name);
    }
    return a.city.localeCompare(b.city) || a.name.localeCompare(b.name);
  };
  merged.sort(sortPlaces);

  const noGpsByDate = new Map();
  for (const item of review.filter((entry) => entry.kind === 'no-gps')) {
    noGpsByDate.set(item.date, (noGpsByDate.get(item.date) || 0) + 1);
  }

  const output = {
    schema: 1,
    updated: new Date().toISOString().slice(0, 10),
    generatedFrom: importedPlaces.length > 0 ? 'immich' : (previous.generatedFrom === 'immich' ? 'immich' : 'sample'),
    places: merged,
    review: {
      photosWithoutGps: withoutGps.length,
      photosWithoutVenue: review
        .filter((entry) => entry.kind === 'no-venue' || entry.kind === 'geocode-failed')
        .reduce((sum, entry) => sum + entry.photos, 0),
    },
  };

  const beliRows = merged.map((place) => {
    const isImported = place.source === 'immich';
    const detail = imported.get(dedupeKey(place.name, place.city));
    return {
      name: place.name,
      address: isImported ? detail?.address ?? '' : place.address ?? [place.area, place.city].filter(Boolean).join(', '),
      city: place.city,
      first_visit: isImported ? detail?.firstDate ?? '' : '',
      last_visit: isImported ? detail?.lastDate ?? '' : '',
      status: place.status,
      note: place.note ?? (isImported ? `Imported from ${detail?.photos ?? 1} food photo${detail?.photos === 1 ? '' : 's'}; add a note.` : ''),
    };
  });

  const wantRows = merged
    .filter((place) => place.status === 'want')
    .map((place) => ({
      name: place.name,
      address: place.address ?? [place.area, place.city].filter(Boolean).join(', '),
    }));

  const reviewRows = [
    ...[...noGpsByDate.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, photos]) => ({
        kind: 'no-gps',
        date,
        photos,
        city: '',
        lat: '',
        lon: '',
        reason: 'no GPS in EXIF',
      })),
    ...review.filter((entry) => entry.kind !== 'no-gps'),
  ];

  const summary = {
    been: merged.filter((place) => place.status === 'been').length,
    want: merged.filter((place) => place.status === 'want').length,
    review: reviewRows.length,
    noGps: withoutGps.length,
    noVenue: output.review.photosWithoutVenue,
    geocoded,
    failed: geocodeFailures,
    source,
  };

  if (config.dryRun) {
    log(`Dry run: would write ${summary.been} been / ${summary.want} want places, ${summary.noGps} no-GPS photos to review.`);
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
    ['kind', 'date', 'photos', 'city', 'lat', 'lon', 'reason'],
    reviewRows,
  );

  log(
    `Wrote ${displayPath(config.out)}: ${summary.been} been, ${summary.want} want, ` +
      `${summary.review} review row${summary.review === 1 ? '' : 's'} (${summary.noGps} photos without GPS).`,
  );
  if (summary.noVenue) log(`  ${summary.noVenue} GPS photos had no confirmable food venue and went to review.`);
  log(`Private exports: ${displayPath(config.outDir)}/{beli-import,google-maps-want,food-review}.csv`);
}

try {
  await main();
} catch (error) {
  log(`food-import: ${error.message}`);
  process.exit(1);
}

#!/usr/bin/env node
/**
 * food-review-preload.mjs — build the public unresolved-items feed for /food/editor/.
 *
 * Reads the private review CSV produced by scripts/food-import.mjs plus the asset
 * cache (or the importer's private food-review-rows.json, which carries asset IDs
 * directly), reconstructs which Immich assets belong to each review row, and writes:
 *
 *   src/data/food-review.json      committed, public-safe:
 *                                  [{ id, kind, date, photos, city, thumbs[] }]
 *   public/food-review/<id>-N.jpg  small (~256px) JPEG thumbnails, public food photos
 *
 * The public JSON intentionally has no addresses, coordinates, placeIds, reasons or
 * asset IDs — only the row metadata and local thumbnail paths. Private CSV/caches
 * stay in gitignored .food-import/.
 *
 * Usage (on VM505 or any host that can reach Immich):
 *   IMMICH_API_KEY=... node scripts/food-review-preload.mjs
 *   IMMICH_API_KEY=... node scripts/food-review-preload.mjs --dry-run
 *
 * Environment:
 *   IMMICH_URL       default http://10.0.30.11:2283
 *   IMMICH_API_KEY   required unless --dry-run (same key as the importer)
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
  console.log(`Usage: node scripts/food-review-preload.mjs [options]

Options:
  --out <path>           public review JSON (default src/data/food-review.json)
  --images-dir <path>    public thumbnails dir (default public/food-review)
  --out-dir <path>       private working dir (default .food-import)
  --review-csv <path>    private review CSV (default <out-dir>/food-review.csv)
  --asset-cache <path>   asset cache used for reconstruction (default <out-dir>/asset-cache.json)
  --rows-json <path>     importer rows with assetIds (default <out-dir>/food-review-rows.json)
  --thumbs <n>           max thumbnails per row (default 2)
  --size <px>            max thumbnail edge in pixels (default 256)
  --max-mb <n>           total thumbnail budget in MB (default 9.5)
  --dry-run              print what would be written; do not fetch or write
  --verbose              log per-row details
  --help                 this text

Environment:
  IMMICH_URL             default http://10.0.30.11:2283
  IMMICH_API_KEY         Immich API key (required unless --dry-run)
`);
  process.exit(0);
}

const outDir = path.resolve(ROOT, value('out-dir', '.food-import'));
const config = {
  immichUrl: (process.env.IMMICH_URL || 'http://10.0.30.11:2283').replace(/\/+$/, ''),
  apiKey: process.env.IMMICH_API_KEY || '',
  out: path.resolve(ROOT, value('out', 'src/data/food-review.json')),
  imagesDir: path.resolve(ROOT, value('images-dir', 'public/food-review')),
  outDir,
  reviewCsv: path.resolve(ROOT, value('review-csv', null) || path.join(outDir, 'food-review.csv')),
  assetCache: path.resolve(ROOT, value('asset-cache', null) || path.join(outDir, 'asset-cache.json')),
  rowsJson: path.resolve(ROOT, value('rows-json', null) || path.join(outDir, 'food-review-rows.json')),
  maxThumbs: Math.max(1, positive(value('thumbs', '2'), 2)),
  size: Math.max(64, positive(value('size', '256'), 256)),
  maxBytes: Math.max(1, positive(value('max-mb', '9.5'), 9.5)) * 1024 * 1024,
  dryRun: flag('dry-run'),
  verbose: flag('verbose'),
};

const log = (...args) => console.error(...args);
const displayPath = (file) => {
  const relative = path.relative(ROOT, file);
  return relative.startsWith('..') ? file : relative;
};

const readJson = async (file, fallback) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${displayPath(file)}: ${error.message}`);
  }
};

const writeTextAtomic = async (file, text) => {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, text);
  await rename(temp, file);
};

/* ── CSV parsing ─────────────────────────────────────────────── */

const parseCsv = (text) => {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inQuotes) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += character;
      }
    } else if (character === '"') {
      inQuotes = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (character !== '\r') {
      field += character;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((cell) => String(cell).trim() !== ''));
};

const parseReviewCsv = (text) => {
  const grid = parseCsv(text);
  if (grid.length < 2) throw new Error('Review CSV is empty or has no data rows.');
  const header = grid[0].map((cell) => String(cell).trim().toLowerCase());
  const cell = (row, name) => {
    const index = header.indexOf(name);
    return index >= 0 ? String(row[index] ?? '').trim() : '';
  };
  const rows = [];
  for (let index = 1; index < grid.length; index += 1) {
    const row = grid[index];
    const kind = cell(row, 'kind');
    const date = cell(row, 'date');
    if (!kind && !date) continue;
    rows.push({
      kind,
      date,
      photos: cell(row, 'photos') || '1',
      city: cell(row, 'city'),
      lat: cell(row, 'lat'),
      lon: cell(row, 'lon'),
      reason: cell(row, 'reason'),
      timeline_source: cell(row, 'timeline_source'),
      place_id: cell(row, 'place_id'),
      semantic_type: cell(row, 'semantic_type'),
    });
  }
  if (!rows.length) throw new Error('No review rows were found in the CSV.');
  return rows;
};

/* ── Row identity and asset reconstruction ───────────────────── */

const hashText = (text) => {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
};

const reviewIdFor = (row) =>
  `review-${hashText([row.kind, row.date, row.city, row.lat, row.lon, row.reason].join('|'))}`;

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
  Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);

const publicKind = (kind) => (kind === 'no-venue' || kind === 'geocode-failed' ? 'no-venue' : 'no-gps');

const normalisePhotoCount = (raw) => {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 1;
};

const rowMatchKey = (row) =>
  [
    row.kind,
    row.date,
    normalisePhotoCount(row.photos),
    row.city || '',
    row.lat == null ? '' : String(row.lat),
    row.lon == null ? '' : String(row.lon),
    row.reason || '',
  ].join('|');

async function main() {
  if (!config.dryRun && !config.apiKey) {
    throw new Error('IMMICH_API_KEY is not set. Export it or source ~/.config/matheesan-food/env first.');
  }
  if (!existsSync(config.reviewCsv)) {
    throw new Error(`Review CSV not found: ${displayPath(config.reviewCsv)}`);
  }

  const csvRows = parseReviewCsv(await readFile(config.reviewCsv, 'utf8'));
  const assetCacheRaw = await readJson(config.assetCache, {});
  const assetCache = Array.isArray(assetCacheRaw) ? Object.fromEntries(assetCacheRaw.map((entry) => [entry.id, entry])) : assetCacheRaw;
  const exactRows = await readJson(config.rowsJson, null);
  const exactByKey = new Map();
  if (exactRows && Array.isArray(exactRows.rows)) {
    for (const row of exactRows.rows) {
      if (row && row.id && Array.isArray(row.assetIds) && row.assetIds.length) {
        exactByKey.set(rowMatchKey(row), row.assetIds.map(String));
      }
    }
  }

  // Stable ids are assigned in CSV order so uploading the same CSV in the editor
  // produces the same ids as the preloaded feed.
  const usedIds = new Set();
  for (const row of csvRows) {
    const base = reviewIdFor(row);
    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    row.id = id;
    row.assetIds = exactByKey.get(rowMatchKey(row)) ?? null;
  }

  // Reconstruct asset IDs from the cache when the importer's private rows file is
  // unavailable (existing cache entries only carry date + lat/lon).
  const assets = Object.values(assetCache).filter((entry) => entry && entry.id);
  const noGpsByDate = new Map();
  const gpsAssets = [];
  for (const asset of assets) {
    const lat = asset.lat == null || asset.lat === '' ? NaN : Number(asset.lat);
    const lon = asset.lon == null || asset.lon === '' ? NaN : Number(asset.lon);
    if (validGps(lat, lon)) {
      gpsAssets.push({ id: String(asset.id), date: String(asset.date || ''), lat, lon });
    } else if (asset.date) {
      const list = noGpsByDate.get(String(asset.date)) ?? [];
      list.push(String(asset.id));
      noGpsByDate.set(String(asset.date), list);
    }
  }
  for (const list of noGpsByDate.values()) list.sort();
  gpsAssets.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  // no-gps rows share assets by exact date; consume in CSV order.
  const noGpsQueues = new Map([...noGpsByDate.entries()].map(([date, list]) => [date, [...list]]));
  const usedAssetIds = new Set();
  for (const row of csvRows) {
    if (publicKind(row.kind) !== 'no-gps' || row.assetIds) continue;
    const queue = noGpsQueues.get(row.date) ?? [];
    const wanted = Math.min(normalisePhotoCount(row.photos), queue.length);
    row.assetIds = queue.splice(0, wanted);
  }

  // no-venue rows: GPS assets clustered around the centroid; prefer the same date,
  // then closest. Radius 80 m matches the importer's default cluster radius.
  for (const row of csvRows) {
    if (publicKind(row.kind) !== 'no-venue' || row.assetIds) continue;
    const lat = Number(row.lat);
    const lon = Number(row.lon);
    if (!validGps(lat, lon)) {
      row.assetIds = [];
      continue;
    }
    const origin = { lat, lon };
    const candidate = gpsAssets
      .filter((asset) => asset.date <= row.date && haversine(origin, asset) <= 80)
      .map((asset) => ({
        id: asset.id,
        sameDate: asset.date === row.date ? 0 : 1,
        distance: haversine(origin, asset),
      }))
      .sort((a, b) => a.sameDate - b.sameDate || a.distance - b.distance || a.id.localeCompare(b.id));
    const fresh = candidate.filter((entry) => !usedAssetIds.has(entry.id));
    const picked = (fresh.length ? fresh : candidate).slice(0, config.maxThumbs).map((entry) => entry.id);
    for (const id of picked) usedAssetIds.add(id);
    row.assetIds = picked;
  }

  // Build public rows, sorted so no-venue and newer rows are resolved first.
  const rows = csvRows
    .map((row) => ({
      id: row.id,
      kind: publicKind(row.kind),
      date: row.date,
      photos: normalisePhotoCount(row.photos),
      city: row.city ? row.city : null,
      assetIds: [...new Set(row.assetIds ?? [])].slice(0, config.maxThumbs),
    }))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'no-venue' ? -1 : 1;
      return b.date.localeCompare(a.date) || a.id.localeCompare(b.id);
    });

  const withoutAssets = rows.filter((row) => !row.assetIds.length).length;
  log(`Review rows: ${rows.length} (${rows.filter((row) => row.kind === 'no-venue').length} no-venue, ${rows.filter((row) => row.kind === 'no-gps').length} no-GPS); ${withoutAssets} without asset IDs.`);

  if (config.dryRun) {
    for (const row of rows.slice(0, config.verbose ? rows.length : 5)) {
      log(`  ${row.id} ${row.kind} ${row.date} photos=${row.photos} city=${row.city ?? '-'} assets=${row.assetIds.length}`);
    }
    log(`Dry run: would fetch up to ${config.maxThumbs} thumbs/row at ${config.size}px (budget ${(config.maxBytes / 1024 / 1024).toFixed(1)} MB).`);
    return;
  }

  /* ── Fetch + resize thumbnails ─────────────────────────────── */

  const fetched = new Map(); // `${rowId}:${assetId}` -> Buffer | null
  const jobs = [];
  for (const row of rows) {
    for (const assetId of row.assetIds) jobs.push({ rowId: row.id, assetId, key: `${row.id}:${assetId}` });
  }

  const fetchThumb = async (assetId) => {
    const url = `${config.immichUrl}/api/assets/${encodeURIComponent(assetId)}/thumbnail?size=thumbnail`;
    const response = await fetch(url, {
      headers: { 'x-api-key': config.apiKey, accept: 'image/*' },
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const source = Buffer.from(await response.arrayBuffer());
    return sharp(source)
      .rotate()
      .resize({ width: config.size, height: config.size, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 72, mozjpeg: true })
      .toBuffer();
  };

  let cursor = 0;
  let fetchFailures = 0;
  const runners = Array.from({ length: Math.min(4, jobs.length) }, async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      try {
        fetched.set(job.key, await fetchThumb(job.assetId));
      } catch (error) {
        fetchFailures += 1;
        fetched.set(job.key, null);
        if (config.verbose) log(`! thumb ${job.assetId}: ${error.message}`);
      }
    }
  });
  await Promise.all(runners);

  await mkdir(config.imagesDir, { recursive: true });
  const written = new Map(); // filename -> Buffer
  const publicRows = [];
  let totalBytes = 0;
  let budgetHit = false;

  for (const row of rows) {
    const thumbs = [];
    if (!budgetHit) {
      for (const assetId of row.assetIds) {
        const buffer = fetched.get(`${row.id}:${assetId}`);
        if (!buffer) continue;
        if (totalBytes + buffer.length > config.maxBytes) {
          budgetHit = true;
          break;
        }
        const filename = `${row.id}-${thumbs.length + 1}.jpg`;
        written.set(filename, buffer);
        totalBytes += buffer.length;
        thumbs.push(`/food-review/${filename}`);
      }
    }
    publicRows.push({
      id: row.id,
      kind: row.kind,
      date: row.date,
      photos: row.photos,
      city: row.city,
      thumbs,
    });
    if (config.verbose) log(`  ${row.id}: ${thumbs.length} thumb(s)`);
  }

  for (const [filename, buffer] of written) {
    const file = path.join(config.imagesDir, filename);
    const temp = `${file}.tmp-${process.pid}`;
    await writeFile(temp, buffer);
    await rename(temp, file);
  }

  // Drop thumbnails from earlier runs that no longer match an unresolved row.
  let removed = 0;
  for (const existing of await readdir(config.imagesDir)) {
    if (!/^review-.*\.jpg$/.test(existing)) continue;
    if (existing.startsWith('review-') && /\.jpg$/.test(existing) && !written.has(existing)) {
      await unlink(path.join(config.imagesDir, existing));
      removed += 1;
    }
  }

  await writeTextAtomic(config.out, `${JSON.stringify(publicRows, null, 2)}\n`);

  const withThumbs = publicRows.filter((row) => row.thumbs.length > 0).length;
  const noVenueWithThumbs = publicRows.filter((row) => row.kind === 'no-venue' && row.thumbs.length > 0).length;
  log(
    `Wrote ${displayPath(config.out)}: ${publicRows.length} rows (${withThumbs} with thumbnails, ` +
      `${noVenueWithThumbs} no-venue), ${written.size} images, ${(totalBytes / 1024 / 1024).toFixed(2)} MB` +
      `${removed ? `, removed ${removed} stale image${removed === 1 ? '' : 's'}` : ''}.`,
  );
  if (fetchFailures) log(`Thumbnail fetch failures: ${fetchFailures} (rows still listed without those photos).`);
  if (budgetHit) log(`Stopped adding thumbnails at the ${(config.maxBytes / 1024 / 1024).toFixed(1)} MB budget; lower-priority rows have fewer.`);
}

try {
  await main();
} catch (error) {
  log(`food-review-preload: ${error.message}`);
  process.exit(1);
}

#!/usr/bin/env node
/**
 * Offline pipeline test for the food importer discard list and the place preload.
 *
 * Spins up a tiny fake Immich + Nominatim server on localhost, runs
 * scripts/food-import.mjs with and without a discard.json, then runs
 * scripts/food-review-preload.mjs (places + review) against the generated private
 * files. No real Immich/Nominatim keys or network access are needed.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT_SCRIPT = path.join(ROOT, 'scripts/food-import.mjs');
const PRELOAD_SCRIPT = path.join(ROOT, 'scripts/food-review-preload.mjs');

const photoKey = (assetId) => createHash('sha256').update(`food-photo:${assetId}`).digest('hex').slice(0, 12);
const hashText = (text) => {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
};
const reviewIdFor = (kind, date, city, lat, lon, reason) =>
  `review-${hashText([kind, date, city, lat, lon, reason].join('|'))}`;
const slugify = (text) =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

const assets = [
  { id: 'asset-a', date: '2026-05-01', lat: 10, lon: 10 },
  { id: 'asset-b', date: '2026-05-02', lat: 10, lon: 10 },
  { id: 'asset-e', date: '2026-06-01', lat: 30, lon: 30 },
  { id: 'asset-f', date: '2026-06-02', lat: 30, lon: 30 },
  { id: 'asset-c', date: '2026-07-01', lat: 20, lon: 20 },
  { id: 'asset-d', date: '2026-08-02', lat: null, lon: null },
  { id: 'asset-g', date: '2026-08-03', lat: null, lon: null },
];
const venues = [
  { lat: 10, name: 'Test Diner', city: 'Testville', type: 'restaurant' },
  { lat: 30, name: 'Token Cafe', city: 'Testville', type: 'cafe' },
  { lat: 20, name: 'Garbage Grill', city: 'Testville', type: 'restaurant' },
];

const tinyJpeg = await sharp({
  create: { width: 2, height: 2, channels: 3, background: { r: 150, g: 90, b: 40 } },
})
  .jpeg()
  .toBuffer();

let thumbnailRequests = 0;
const smartSearchRequests = [];
const assetDetailRequests = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/api/search/smart') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed = {};
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        parsed = {};
      }
      smartSearchRequests.push({ query: parsed.query, size: parsed.size, page: parsed.page });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ assets: { items: assets.map((asset) => ({ id: asset.id, type: 'IMAGE' })), nextPage: null } }));
    });
    return;
  }
  if (req.method === 'GET' && /^\/api\/assets\/[^/]+\/thumbnail$/.test(url.pathname)) {
    thumbnailRequests += 1;
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(tinyJpeg);
    return;
  }
  if (req.method === 'GET' && /^\/api\/assets\/[^/]+$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split('/').pop());
    assetDetailRequests.push(id);
    const asset = assets.find((entry) => entry.id === id);
    if (!asset) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: asset.id,
        type: 'IMAGE',
        fileCreatedAt: `${asset.date}T12:00:00.000Z`,
        localDateTime: `${asset.date}T12:00:00.000Z`,
        exifInfo: {
          dateTimeOriginal: `${asset.date}T12:00:00.000Z`,
          latitude: asset.lat,
          longitude: asset.lon,
          timeZone: null,
        },
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname === '/reverse') {
    const lat = Number(url.searchParams.get('lat'));
    const venue = venues.find((entry) => Math.abs(entry.lat - lat) < 0.01);
    if (!venue) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        name: venue.name,
        category: 'amenity',
        type: venue.type,
        display_name: `${venue.name}, ${venue.city}`,
        address: { city: venue.city, suburb: 'Downtown' },
        namedetails: { name: venue.name },
        extratags: { cuisine: 'test' },
      }),
    );
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const tmp = mkdtempSync(path.join(tmpdir(), 'food-pipeline-'));

const run = (script, args, env = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        IMMICH_URL: baseUrl,
        IMMICH_API_KEY: 'test-key',
        NOMINATIM_URL: baseUrl,
        NOMINATIM_USER_AGENT: 'food-pipeline-test/1.0',
        GOOGLE_PLACES_API_KEY: '',
        FOOD_TIMELINE_FILE: '',
        FOOD_DISCARD_FILE: '',
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

const results = [];
const test = async (name, fn) => {
  await fn();
  results.push(name);
  console.log(`ok — ${name}`);
};

try {
  let baselinePrivate;
  let baselineOut;
  let baselineSearchRequests = 0;
  let baselineDetailRequests = 0;

  await test('importer baseline clusters places and writes places-assets.json', async () => {
    baselineOut = path.join(tmp, 'baseline-food.json');
    baselinePrivate = path.join(tmp, 'baseline-private');
    const result = await run(IMPORT_SCRIPT, [
      '--out',
      baselineOut,
      '--out-dir',
      baselinePrivate,
      '--no-google-places',
      '--no-timeline',
      '--no-discard',
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const queries = smartSearchRequests.map((entry) => entry.query);
    assert.ok(smartSearchRequests.length >= 10, 'default broad scan runs multiple queries');
    assert.equal(new Set(queries).size, queries.length, 'each default query searched once');
    assert.equal(queries[0], 'food', 'original food query stays first');
    assert.ok(smartSearchRequests.every((entry) => entry.size === 1000), 'uses the larger page size');
    assert.equal(
      Math.max(...assets.map((asset) => assetDetailRequests.filter((id) => id === asset.id).length)),
      1,
      'assets matched by multiple queries are deduped before EXIF fetch',
    );
    baselineSearchRequests = smartSearchRequests.length;
    baselineDetailRequests = assetDetailRequests.length;
    const food = JSON.parse(readFileSync(baselineOut, 'utf8'));
    assert.deepEqual(food.places.map((place) => place.name).sort(), ['Garbage Grill', 'Test Diner', 'Token Cafe']);
    const placeAssets = JSON.parse(readFileSync(path.join(baselinePrivate, 'places-assets.json'), 'utf8'));
    assert.deepEqual(placeAssets[slugify('Test Diner Testville')], ['asset-a', 'asset-b']);
    assert.deepEqual(placeAssets[slugify('Token Cafe Testville')], ['asset-e', 'asset-f']);
    assert.deepEqual(placeAssets[slugify('Garbage Grill Testville')], ['asset-c']);
    const reviewRows = JSON.parse(readFileSync(path.join(baselinePrivate, 'food-review-rows.json'), 'utf8')).rows;
    assert.equal(reviewRows.length, 2);
    assert.deepEqual(reviewRows.map((row) => row.assetIds[0]).sort(), ['asset-d', 'asset-g']);
  });

  await test('importer reuses cached smart-search results and asset details on a re-run', async () => {
    const cachedOut = path.join(tmp, 'cached-food.json');
    const result = await run(IMPORT_SCRIPT, [
      '--out',
      cachedOut,
      '--out-dir',
      baselinePrivate,
      '--no-google-places',
      '--no-timeline',
      '--no-discard',
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(smartSearchRequests.length, baselineSearchRequests, 'search-cache hit avoids Immich smart search');
    assert.equal(assetDetailRequests.length, baselineDetailRequests, 'asset-cache hit avoids EXIF refetch');
    assert.match(result.stderr, /cached quer/);
    const food = JSON.parse(readFileSync(cachedOut, 'utf8'));
    assert.deepEqual(food.places.map((place) => place.name).sort(), ['Garbage Grill', 'Test Diner', 'Token Cafe']);
  });

  await test('importer keeps existing rows untouched by default and recomputes with --recompute-imported', async () => {
    const existingPath = path.join(tmp, 'existing-food.json');
    const existingFood = JSON.parse(readFileSync(baselineOut, 'utf8'));
    const diner = existingFood.places.find((place) => place.name === 'Test Diner');
    diner.firstVisit = '1999-01';
    diner.lastVisit = '1999-01';
    diner.note = 'Owner note';
    diner.sample = false;
    writeFileSync(existingPath, `${JSON.stringify(existingFood, null, 2)}\n`);

    const preserved = await run(IMPORT_SCRIPT, [
      '--out',
      existingPath,
      '--out-dir',
      baselinePrivate,
      '--query',
      'food',
      '--no-google-places',
      '--no-timeline',
      '--no-discard',
    ]);
    assert.equal(preserved.status, 0, preserved.stderr || preserved.stdout);
    assert.match(preserved.stderr, /3 existing row\(s\) preserved/);
    const keptFood = JSON.parse(readFileSync(existingPath, 'utf8'));
    const keptDiner = keptFood.places.find((place) => place.name === 'Test Diner');
    assert.equal(keptDiner.firstVisit, '1999-01', 'existing visit month untouched');
    assert.equal(keptDiner.note, 'Owner note');
    assert.equal(keptDiner.sample, false);
    const keptAssets = JSON.parse(readFileSync(path.join(baselinePrivate, 'places-assets.json'), 'utf8'));
    assert.deepEqual(keptAssets[slugify('Test Diner Testville')], ['asset-a', 'asset-b'], 'existing asset order kept');

    const recomputedPath = path.join(tmp, 'recomputed-food.json');
    const recomputed = await run(IMPORT_SCRIPT, [
      '--out',
      recomputedPath,
      '--out-dir',
      baselinePrivate,
      '--query',
      'food',
      '--no-google-places',
      '--no-timeline',
      '--no-discard',
      '--recompute-imported',
    ]);
    assert.equal(recomputed.status, 0, recomputed.stderr || recomputed.stdout);
    const refreshed = JSON.parse(readFileSync(recomputedPath, 'utf8'));
    const refreshedDiner = refreshed.places.find((place) => place.name === 'Test Diner');
    assert.equal(refreshedDiner.firstVisit, '2026-05', '--recompute-imported refreshes visit months');
    assert.equal(refreshedDiner.note, null);
    assert.ok(!Object.prototype.hasOwnProperty.call(refreshedDiner, 'sample'));
  });

  let discardedOut;
  let discardedPrivate;

  await test('importer --discard excludes raw asset ids, photo tokens, place rows and review rows', async () => {
    discardedOut = path.join(tmp, 'discarded-food.json');
    discardedPrivate = path.join(tmp, 'discarded-private');
    const discardFile = path.join(tmp, 'discard.json');
    const discardedReviewId = reviewIdFor('no-gps', '2026-08-02', '', '', '', 'no GPS in EXIF');
    const discardedPlaceId = slugify('Garbage Grill Testville');
    writeFileSync(
      discardFile,
      JSON.stringify({
        assetIds: ['asset-a', photoKey('asset-e')],
        rows: [discardedReviewId, discardedPlaceId],
      }),
    );
    const result = await run(IMPORT_SCRIPT, [
      '--out',
      discardedOut,
      '--out-dir',
      discardedPrivate,
      '--discard',
      discardFile,
      '--no-google-places',
      '--no-timeline',
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stderr, /Discard .*2 asset\/photo ids, 2 rows excluded/);
    const food = JSON.parse(readFileSync(discardedOut, 'utf8'));
    assert.deepEqual(food.places.map((place) => place.name).sort(), ['Test Diner', 'Token Cafe']);
    assert.ok(!food.places.some((place) => place.name === 'Garbage Grill'), 'discarded place row removed');
    const placeAssets = JSON.parse(readFileSync(path.join(discardedPrivate, 'places-assets.json'), 'utf8'));
    assert.deepEqual(Object.keys(placeAssets).sort(), [slugify('Test Diner Testville'), slugify('Token Cafe Testville')]);
    assert.deepEqual(placeAssets[slugify('Test Diner Testville')], ['asset-b'], 'raw asset id removed from cluster');
    assert.deepEqual(placeAssets[slugify('Token Cafe Testville')], ['asset-f'], 'public photo token removed from cluster');
    const reviewRows = JSON.parse(readFileSync(path.join(discardedPrivate, 'food-review-rows.json'), 'utf8')).rows;
    assert.equal(reviewRows.length, 1);
    assert.deepEqual(reviewRows[0].assetIds, ['asset-g']);
    const reviewCsv = readFileSync(path.join(discardedPrivate, 'food-review.csv'), 'utf8');
    assert.ok(reviewCsv.includes('2026-08-03'), 'kept review row stays');
    assert.ok(!reviewCsv.includes('2026-08-02'), 'discarded review row removed');
    const assetCache = JSON.parse(readFileSync(path.join(discardedPrivate, 'asset-cache.json'), 'utf8'));
    assert.ok(!assetCache['asset-a'], 'discarded raw asset is skipped before detail/cache');
    const outputPrivate = JSON.stringify(placeAssets) + JSON.stringify(reviewRows);
    assert.ok(!assetCache['asset-e'], 'discarded photo-token asset is skipped before detail/cache');
    assert.ok(!outputPrivate.includes('asset-a'), 'discarded raw asset absent from outputs');
    assert.ok(!outputPrivate.includes('asset-e'), 'discarded token asset absent from outputs');
  });

  await test('importer fails clearly when an explicit discard file is missing', async () => {
    const result = await run(IMPORT_SCRIPT, [
      '--out',
      path.join(tmp, 'missing-food.json'),
      '--out-dir',
      path.join(tmp, 'missing-private'),
      '--discard',
      path.join(tmp, 'does-not-exist.json'),
      '--no-google-places',
      '--no-timeline',
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Discard file not found/);
  });

  await test('importer caps review rows while keeping the newest no-GPS dates', async () => {
    const capOut = path.join(tmp, 'capped-food.json');
    const capPrivate = path.join(tmp, 'capped-private');
    const result = await run(IMPORT_SCRIPT, [
      '--out',
      capOut,
      '--out-dir',
      capPrivate,
      '--query',
      'food',
      '--review-cap',
      '1',
      '--no-google-places',
      '--no-timeline',
      '--no-discard',
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stderr, /Review cap: kept 1 of 2 row\(s\)/);
    const reviewRows = JSON.parse(readFileSync(path.join(capPrivate, 'food-review-rows.json'), 'utf8')).rows;
    assert.equal(reviewRows.length, 1);
    assert.equal(reviewRows[0].date, '2026-08-03');
    const food = JSON.parse(readFileSync(capOut, 'utf8'));
    assert.equal(food.review.photosWithoutGps, 1);
    assert.equal(food.places.find((place) => place.name === 'Test Diner').firstVisit, '2026-05');
  });

  await test('importer derives discarded asset ids from old review-row ids', async () => {
    const derivedOut = path.join(tmp, 'derived-food.json');
    const derivedPrivate = path.join(tmp, 'derived-private');
    const discardedReviewId = reviewIdFor('no-gps', '2026-08-02', '', '', '', 'no GPS in EXIF');
    const discardFile = path.join(tmp, 'rows-only-discard.json');
    writeFileSync(discardFile, JSON.stringify({ assetIds: [], rows: [discardedReviewId] }));
    mkdirSync(derivedPrivate, { recursive: true });
    writeFileSync(
      path.join(derivedPrivate, 'food-review-rows.json'),
      JSON.stringify({
        schema: 1,
        updated: '2026-08-05',
        rows: [
          {
            id: discardedReviewId,
            kind: 'no-gps',
            date: '2026-08-02',
            photos: 1,
            city: null,
            lat: null,
            lon: null,
            reason: 'no GPS in EXIF',
            timeline_source: '',
            place_id: '',
            semantic_type: '',
            assetIds: ['asset-d'],
          },
        ],
      }),
    );
    const result = await run(IMPORT_SCRIPT, [
      '--out',
      derivedOut,
      '--out-dir',
      derivedPrivate,
      '--query',
      'food',
      '--discard',
      discardFile,
      '--no-google-places',
      '--no-timeline',
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stderr, /derived 1 hidden asset id/);
    assert.match(result.stderr, /skipped 1 asset before clustering\/review/);
    const reviewRows = JSON.parse(readFileSync(path.join(derivedPrivate, 'food-review-rows.json'), 'utf8')).rows;
    assert.deepEqual(reviewRows.map((row) => row.date), ['2026-08-03']);
    const cache = JSON.parse(readFileSync(path.join(derivedPrivate, 'asset-cache.json'), 'utf8'));
    assert.ok(!cache['asset-d'], 'derived discarded asset never fetched or cached');
    const placeAssets = JSON.parse(readFileSync(path.join(derivedPrivate, 'places-assets.json'), 'utf8'));
    assert.ok(!JSON.stringify(placeAssets).includes('asset-d'));
  });

  await test('preload writes public place thumbs and reuses existing files on the next run', async () => {
    const placesOut = path.join(tmp, 'food-places.json');
    const imagesDir = path.join(tmp, 'food-places');
    const args = [
      '--places-only',
      '--out-dir',
      discardedPrivate,
      '--food',
      discardedOut,
      '--places-assets',
      path.join(discardedPrivate, 'places-assets.json'),
      '--places-out',
      placesOut,
      '--places-images-dir',
      imagesDir,
    ];
    const before = thumbnailRequests;
    const first = await run(PRELOAD_SCRIPT, args);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.equal(thumbnailRequests - before, 2, 'fetches one thumb per remaining place');
    const publicPlaces = JSON.parse(readFileSync(placesOut, 'utf8'));
    assert.equal(publicPlaces.length, 2);
    for (const place of publicPlaces) {
      assert.deepEqual(Object.keys(place).sort(), ['city', 'id', 'name', 'source', 'status', 'thumbs']);
      assert.equal(place.status, 'been');
      assert.equal(place.source, 'immich');
      assert.equal(place.thumbs.length, 1);
    }
    const diner = publicPlaces.find((place) => place.name === 'Test Diner');
    const cafe = publicPlaces.find((place) => place.name === 'Token Cafe');
    assert.equal(diner.id, slugify('Test Diner Testville'));
    assert.equal(diner.city, 'Testville');
    assert.equal(diner.thumbs[0], `/food-places/test-diner-testville-${photoKey('asset-b')}.jpg`);
    assert.equal(cafe.thumbs[0], `/food-places/token-cafe-testville-${photoKey('asset-f')}.jpg`);
    assert.deepEqual(readdirSync(imagesDir).sort(), [
      `test-diner-testville-${photoKey('asset-b')}.jpg`,
      `token-cafe-testville-${photoKey('asset-f')}.jpg`,
    ]);
    for (const file of readdirSync(imagesDir)) {
      assert.ok(existsSync(path.join(imagesDir, file)));
      assert.ok(readFileSync(path.join(imagesDir, file)).length > 0);
    }
    const publicText = readFileSync(placesOut, 'utf8');
    for (const leaked of ['asset-b', 'asset-f', 'address', 'latitude', 'longitude', 'placeId', 'place_id']) {
      assert.ok(!publicText.includes(leaked), `public place feed leaked ${leaked}`);
    }

    const afterFirst = thumbnailRequests;
    const second = await run(PRELOAD_SCRIPT, args);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.equal(thumbnailRequests, afterFirst, 'second preload run reuses existing thumbs without fetching');
    assert.match(second.stderr, /2 reused, 0 new/);
    assert.deepEqual(JSON.parse(readFileSync(placesOut, 'utf8')), publicPlaces);
  });

  await test('preload still builds the public review feed', async () => {
    const reviewOut = path.join(tmp, 'food-review.json');
    const reviewImages = path.join(tmp, 'food-review-images');
    const result = await run(PRELOAD_SCRIPT, [
      '--no-places',
      '--out-dir',
      discardedPrivate,
      '--review-csv',
      path.join(discardedPrivate, 'food-review.csv'),
      '--rows-json',
      path.join(discardedPrivate, 'food-review-rows.json'),
      '--asset-cache',
      path.join(discardedPrivate, 'asset-cache.json'),
      '--out',
      reviewOut,
      '--images-dir',
      reviewImages,
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const rows = JSON.parse(readFileSync(reviewOut, 'utf8'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].date, '2026-08-03');
    assert.equal(rows[0].thumbs.length, 1);
    assert.match(rows[0].thumbs[0], /^\/food-review\/review-[a-z0-9]+-1\.jpg$/);
    assert.ok(existsSync(path.join(reviewImages, rows[0].thumbs[0].split('/').pop())));
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['city', 'date', 'id', 'kind', 'photos', 'thumbs']);
    }
  });

  await test('preload caps public review cards with --max-rows', async () => {
    const cappedOut = path.join(tmp, 'food-review-capped.json');
    const cappedImages = path.join(tmp, 'food-review-capped-images');
    const result = await run(PRELOAD_SCRIPT, [
      '--no-places',
      '--out-dir',
      baselinePrivate,
      '--review-csv',
      path.join(baselinePrivate, 'food-review.csv'),
      '--rows-json',
      path.join(baselinePrivate, 'food-review-rows.json'),
      '--asset-cache',
      path.join(baselinePrivate, 'asset-cache.json'),
      '--out',
      cappedOut,
      '--images-dir',
      cappedImages,
      '--max-rows',
      '1',
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stderr, /Review card cap: kept 1 of 2 row\(s\)/);
    const rows = JSON.parse(readFileSync(cappedOut, 'utf8'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].date, '2026-08-03');
  });

  console.log(`\n${results.length} food pipeline test(s) passed.`);
} finally {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}

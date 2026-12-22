import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLookupServer } from '../server.mjs';
import { NEARBY_TYPES, extractAddressParts, googleCuisine } from '../lookup.mjs';

const KEY = 'test-places-key-do-not-leak';
const ORIGIN = 'https://matheesan.ca';

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const geocodeItems = (q) => {
  const text = q.toLowerCase();
  if (text.includes('scarborough')) return [{ lat: '10.5', lon: '20.5' }];
  if (text.includes('toronto')) return [{ lat: '11.5', lon: '21.5' }];
  return [];
};

const searchItems = (q) => {
  if (!/diner|restaurant|sahan/i.test(q)) return [];
  return [
    {
      osm_type: 'node',
      osm_id: '123',
      lat: '10.1',
      lon: '10.2',
      display_name: 'OSM Diner, Testville',
      name: 'OSM Diner',
      class: 'amenity',
      type: 'restaurant',
      extratags: { cuisine: 'tamil' },
      address: { city: 'Testville', suburb: 'Downtown' },
      namedetails: { name: 'OSM Diner' },
    },
    {
      osm_type: 'way',
      osm_id: '999',
      lat: '10.1',
      lon: '10.2',
      display_name: 'Main Street, Testville',
      name: 'Main Street',
      class: 'highway',
      type: 'residential',
      address: { city: 'Testville' },
      namedetails: { name: 'Main Street' },
    },
  ];
};

const nearbyItems = () => [
  {
    osm_type: 'node',
    osm_id: '2',
    lat: '12.0',
    lon: '21.0',
    display_name: 'Far Bar, Toronto',
    name: 'Far Bar',
    class: 'amenity',
    type: 'bar',
    extratags: {},
    address: { city: 'Toronto' },
    namedetails: { name: 'Far Bar' },
  },
  {
    osm_type: 'node',
    osm_id: '1',
    lat: '11.4',
    lon: '21.45',
    display_name: 'Near Cafe, Toronto',
    name: 'Near Cafe',
    class: 'amenity',
    type: 'cafe',
    extratags: { cuisine: 'coffee' },
    address: { city: 'Toronto', suburb: 'Downtown' },
    namedetails: { name: 'Near Cafe' },
  },
];

const googleTextPlaces = (body) => {
  if (/sahan/i.test(body.textQuery)) {
    return [
      {
        id: 'ChIJ-sahan',
        displayName: { text: 'Sahan Restaurant' },
        formattedAddress: '12 Example St, Scarborough, ON A1B 2C3, Canada',
        addressComponents: [
          { longText: 'Scarborough', shortText: 'Scarborough', types: ['locality', 'political'] },
          { longText: 'Agincourt', shortText: 'Agincourt', types: ['sublocality_level_1', 'political'] },
        ],
        location: { latitude: 10.123456, longitude: 20.654321 },
        primaryType: 'sri_lankan_restaurant',
        primaryTypeDisplayName: { text: 'Sri Lankan restaurant' },
        types: ['sri_lankan_restaurant', 'restaurant', 'food'],
      },
      {
        id: 'ChIJ-sahan-cafe',
        displayName: { text: 'Sahan Cafe' },
        formattedAddress: '5 Sample St, Scarborough, ON',
        addressComponents: [{ longText: 'Scarborough', shortText: 'Scarborough', types: ['locality'] }],
        location: { latitude: 10.2, longitude: 20.6 },
        primaryType: 'cafe',
        primaryTypeDisplayName: { text: 'Cafe' },
        types: ['cafe', 'food'],
      },
    ];
  }
  return [
    {
      id: 'ChIJ-other',
      displayName: { text: 'Other Diner' },
      formattedAddress: '7 Mock Rd, Toronto, ON',
      addressComponents: [{ longText: 'Toronto', shortText: 'Toronto', types: ['locality'] }],
      location: { latitude: 11.65, longitude: 21.38 },
      primaryType: 'diner',
      primaryTypeDisplayName: { text: 'Diner' },
      types: ['diner', 'restaurant'],
    },
  ];
};

const googleNearbyPlaces = () => [
  {
    id: 'ChIJ-near',
    displayName: { text: 'Nearby Cafe' },
    formattedAddress: '10 Test Ave, Toronto, ON',
    addressComponents: [
      { longText: 'Toronto', shortText: 'Toronto', types: ['locality'] },
      { longText: 'Old Toronto', shortText: 'Old Toronto', types: ['sublocality_level_1'] },
    ],
    location: { latitude: 11.45, longitude: 21.45 },
    primaryType: 'coffee_shop',
    primaryTypeDisplayName: { text: 'Coffee shop' },
    types: ['coffee_shop', 'cafe', 'food'],
  },
];

function makeFakeFetch({ googleError = null, log = null } = {}) {
  const calls = { googleText: [], googleNearby: [], nominatim: [], google: 0 };
  const fetchImpl = async (url, options = {}) => {
    const href = String(url);
    const headers = options.headers || {};
    const body = options.body ? JSON.parse(options.body) : null;
    if (href.includes('places.googleapis.com')) {
      calls.google += 1;
      if (googleError) return jsonResponse(googleError, { error: { status: 'PERMISSION_DENIED', message: 'The request is denied.' } });
      if (href.endsWith('/places:searchText')) {
        calls.googleText.push({ headers, body });
        return jsonResponse(200, { places: googleTextPlaces(body) });
      }
      if (href.endsWith('/places:searchNearby')) {
        calls.googleNearby.push({ headers, body });
        return jsonResponse(200, { places: googleNearbyPlaces() });
      }
    }
    if (href.includes('nominatim.openstreetmap.org')) {
      const parsed = new URL(href);
      calls.nominatim.push({ url: parsed, headers });
      if (parsed.pathname.endsWith('/search')) {
        if (parsed.searchParams.get('bounded') === '1') return jsonResponse(200, nearbyItems());
        const q = parsed.searchParams.get('q') || '';
        if (parsed.searchParams.get('extratags') === '1') return jsonResponse(200, searchItems(q));
        return jsonResponse(200, geocodeItems(q));
      }
    }
    if (log) log('unexpected fetch', href);
    return jsonResponse(404, {});
  };
  return { fetchImpl, calls };
}

async function startServer(options = {}) {
  const fake = options.fake || makeFakeFetch();
  const logs = [];
  const server = createLookupServer({
    env: {
      GOOGLE_PLACES_API_KEY: KEY,
      FOOD_LOOKUP_RATE_LIMIT: '1000',
      FOOD_LOOKUP_RATE_WINDOW_MS: '600000',
      ...(options.env || {}),
    },
    fetchImpl: fake.fetchImpl,
    ...(options.cacheFile !== undefined ? { cacheFile: options.cacheFile } : { cacheFile: null }),
    log: (...args) => logs.push(args.map(String).join(' ')),
    now: options.now,
    sleep: async () => {},
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const request = async (pathname, init = {}) => {
    const response = await fetch(`${base}${pathname}`, init);
    let body = null;
    const text = await response.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { response, body, headers: response.headers };
  };
  const lookup = (payload, origin = ORIGIN) =>
    request('/lookup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: JSON.stringify(payload),
    });
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { server, base, request, lookup, close, fake, logs };
}

test('pure helpers map cuisine and address components', () => {
  assert.equal(googleCuisine('sri_lankan_restaurant', ['restaurant']), 'Sri Lankan');
  assert.equal(googleCuisine('cafe', ['cafe', 'food']), 'Cafe');
  assert.equal(googleCuisine('restaurant', ['restaurant', 'food']), null);
  assert.deepEqual(
    extractAddressParts([
      { longText: 'Toronto', types: ['locality'] },
      { longText: 'Old Toronto', types: ['sublocality_level_1'] },
    ]),
    { city: 'Toronto', area: 'Old Toronto' },
  );
  assert.deepEqual(NEARBY_TYPES, ['restaurant', 'cafe', 'bakery', 'bar', 'meal_takeaway', 'meal_delivery']);
});

test('CORS is limited to matheesan.ca and localhost; health exposes no key', async () => {
  const s = await startServer();
  try {
    const health = await s.request('/health');
    assert.equal(health.body.ok, true);
    assert.equal(health.body.googleConfigured, true);
    assert.ok(!JSON.stringify(health.body).includes(KEY), 'health response must not leak the key');

    const preflight = await s.request('/lookup', {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
    });
    assert.equal(preflight.response.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
    assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
    assert.match(preflight.headers.get('access-control-allow-headers'), /content-type/);

    const local = await s.request('/lookup', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:4321' },
    });
    assert.equal(local.response.status, 204);
    assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:4321');

    const localAnyPort = await s.request('/lookup', {
      method: 'OPTIONS',
      headers: { origin: 'http://127.0.0.1:9999' },
    });
    assert.equal(localAnyPort.response.status, 204);

    const evil = await s.lookup({ query: 'Sahan' }, 'https://evil.example');
    assert.equal(evil.response.status, 403);
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    assert.equal(s.fake.calls.googleText.length, 0, 'disallowed origin must not trigger a lookup');

    const ok = await s.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(ok.response.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
    assert.ok(!JSON.stringify(ok.body).includes(KEY), 'lookup response must not leak the key');
  } finally {
    await s.close();
  }
});

test('text search returns name/address/city/area/cuisine/coordinates and biases to city', async () => {
  const s = await startServer();
  try {
    const first = await s.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(first.response.status, 200);
    assert.equal(first.body.source, 'google-places');
    assert.equal(first.body.cached, false);
    assert.equal(first.body.results.length, 2);
    const [sahan, cafe] = first.body.results;
    assert.equal(sahan.name, 'Sahan Restaurant');
    assert.equal(sahan.address, '12 Example St, Scarborough, ON A1B 2C3, Canada');
    assert.equal(sahan.city, 'Scarborough');
    assert.equal(sahan.area, 'Agincourt');
    assert.equal(sahan.cuisine, 'Sri Lankan');
    assert.equal(sahan.type, 'Sri Lankan restaurant');
    assert.equal(sahan.lat, 10.123456);
    assert.equal(sahan.lon, 20.654321);
    assert.equal(sahan.placeId, 'ChIJ-sahan');
    assert.equal(cafe.cuisine, 'Cafe');

    assert.equal(s.fake.calls.nominatim.length, 1);
    assert.equal(s.fake.calls.googleText.length, 1);
    const googleCall = s.fake.calls.googleText[0];
    assert.equal(googleCall.headers['x-goog-api-key'], KEY);
    assert.match(googleCall.headers['x-goog-fieldmask'], /places\.location/);
    assert.match(googleCall.body.textQuery, /Sahan/);
    assert.match(googleCall.body.textQuery, /Scarborough/);
    assert.deepEqual(googleCall.body.locationBias.circle.center, { latitude: 10.5, longitude: 20.5 });
    assert.equal(googleCall.body.maxResultCount <= 10, true);
    assert.ok(!s.logs.join('\n').includes(KEY), 'logs must not contain the key');

    // Cached repeat: no upstream call at all.
    const second = await s.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(second.response.status, 200);
    assert.equal(second.body.cached, true);
    assert.equal(second.body.results.length, 2);
    assert.equal(s.fake.calls.googleText.length, 1);
    assert.equal(s.fake.calls.nominatim.length, 1);
  } finally {
    await s.close();
  }
});

test('nearby browse uses geocoded city, and card coordinates take priority', async () => {
  const s = await startServer();
  try {
    const browse = await s.lookup({ mode: 'nearby', city: 'Toronto' });
    assert.equal(browse.response.status, 200);
    assert.equal(browse.body.source, 'google-places');
    assert.equal(browse.body.results[0].name, 'Nearby Cafe');
    assert.equal(browse.body.results[0].city, 'Toronto');
    assert.equal(browse.body.results[0].area, 'Old Toronto');
    assert.equal(browse.body.results[0].cuisine, 'Coffee Shop');
    assert.deepEqual(s.fake.calls.googleNearby[0].body.includedTypes, NEARBY_TYPES);
    assert.deepEqual(s.fake.calls.googleNearby[0].body.locationRestriction.circle.center, { latitude: 11.5, longitude: 21.5 });
    assert.equal(s.fake.calls.googleNearby[0].body.locationRestriction.circle.radius, 5000);
    assert.equal(s.fake.calls.googleNearby[0].body.rankPreference, 'POPULARITY');

    const pin = await s.lookup({ mode: 'nearby', lat: 10.7, lon: 20.4 });
    assert.equal(pin.response.status, 200);
    assert.equal(pin.body.results[0].name, 'Nearby Cafe');
    assert.deepEqual(s.fake.calls.googleNearby[1].body.locationRestriction.circle.center, { latitude: 10.7, longitude: 20.4 });
    assert.equal(s.fake.calls.googleNearby[1].body.locationRestriction.circle.radius, 1500);
    assert.equal(s.fake.calls.googleNearby[1].body.rankPreference, 'DISTANCE');

    // Text search with a card pin biases around the pin instead of a city.
    const pinSearch = await s.lookup({ query: 'Other Diner', lat: 10.7, lon: 20.4 });
    assert.equal(pinSearch.response.status, 200);
    assert.deepEqual(s.fake.calls.googleText[0].body.locationBias.circle.center, { latitude: 10.7, longitude: 20.4 });
    assert.equal(s.fake.calls.googleText[0].body.locationBias.circle.radius, 20000);
  } finally {
    await s.close();
  }
});

test('OSM/Nominatim fallback works when Google is not configured or errors', async () => {
  const noKey = await startServer({ env: { GOOGLE_PLACES_API_KEY: '' } });
  try {
    const result = await noKey.lookup({ query: 'OSM Diner', city: 'Testville' });
    assert.equal(result.response.status, 200);
    assert.equal(result.body.source, 'osm');
    assert.equal(result.body.cached, false);
    assert.match(result.body.notice, /not configured/i);
    assert.equal(result.body.results.length, 1);
    const diner = result.body.results[0];
    assert.equal(diner.name, 'OSM Diner');
    assert.equal(diner.city, 'Testville');
    assert.equal(diner.area, 'Downtown');
    assert.equal(diner.cuisine, 'Tamil');
    assert.equal(diner.type, 'Restaurant');
    assert.equal(diner.lat, 10.1);
    assert.equal(diner.lon, 10.2);
    assert.equal(diner.placeId, null);
    assert.ok(!result.body.results.some((entry) => entry.name === 'Main Street'), 'non-food OSM streets are filtered');
    assert.equal(noKey.fake.calls.googleText.length, 0);

    const nearby = await noKey.lookup({ mode: 'nearby', city: 'Toronto' });
    assert.equal(nearby.response.status, 200);
    assert.equal(nearby.body.source, 'osm');
    assert.equal(nearby.body.results[0].name, 'Near Cafe');
    const nearbyCall = noKey.fake.calls.nominatim.find((call) => call.url.searchParams.get('bounded') === '1');
    assert.ok(nearbyCall, 'OSM nearby fallback should use a bounded Nominatim search');
    assert.equal(nearbyCall.url.searchParams.get('q'), 'restaurant');
  } finally {
    await noKey.close();
  }

  const fake = makeFakeFetch({ googleError: 403 });
  const errorServer = await startServer({ fake });
  try {
    const first = await errorServer.lookup({ query: 'OSM Diner', city: 'Testville' });
    assert.equal(first.response.status, 200);
    assert.equal(first.body.source, 'osm');
    assert.match(first.body.notice, /unavailable/i);
    assert.equal(first.body.results[0].name, 'OSM Diner');
    assert.equal(fake.calls.google, 1);

    const second = await errorServer.lookup({ query: 'Another Place', city: 'Testville' });
    assert.equal(second.response.status, 200);
    assert.equal(second.body.source, 'osm');
    assert.equal(fake.calls.google, 1, 'fatal Google errors disable further Google calls for a while');
  } finally {
    await errorServer.close();
  }
});

test('daily Places cap falls back to OSM but cached Google results are still served', async () => {
  const s = await startServer({ env: { FOOD_LOOKUP_DAILY_CAP: '1' } });
  try {
    const first = await s.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(first.body.source, 'google-places');
    assert.equal(s.fake.calls.googleText.length, 1);

    const capped = await s.lookup({ query: 'OSM Diner', city: 'Testville' });
    assert.equal(capped.response.status, 200);
    assert.equal(capped.body.source, 'osm');
    assert.match(capped.body.notice, /cap/i);
    assert.equal(capped.body.results[0].name, 'OSM Diner');
    assert.equal(s.fake.calls.googleText.length, 1, 'cap prevents another Google call');

    const cached = await s.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(cached.body.source, 'google-places');
    assert.equal(cached.body.cached, true);
    assert.equal(s.fake.calls.googleText.length, 1);
  } finally {
    await s.close();
  }
});

test('requests validate input, enforce the per-IP rate limit, and ignore wrong methods', async () => {
  const s = await startServer();
  try {
    const empty = await s.lookup({});
    assert.equal(empty.response.status, 400);
    assert.match(empty.body.error, /restaurant name or a city/i);

    const badJson = await s.request('/lookup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: '{not json',
    });
    assert.equal(badJson.response.status, 400);

    const tooLarge = await s.request('/lookup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ query: 'x'.repeat(5000) }),
    });
    assert.equal(tooLarge.response.status, 413);

    const wrongMethod = await s.request('/lookup', { method: 'GET', headers: { origin: ORIGIN } });
    assert.equal(wrongMethod.response.status, 405);
    const unknown = await s.request('/nope', { headers: { origin: ORIGIN } });
    assert.equal(unknown.response.status, 404);
    assert.equal(s.fake.calls.googleText.length, 0, 'invalid requests never reach Google Places');
  } finally {
    await s.close();
  }

  const limited = await startServer({ env: { FOOD_LOOKUP_RATE_LIMIT: '2' } });
  try {
    const first = await limited.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(first.response.status, 200);
    const second = await limited.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(second.response.status, 200);
    const third = await limited.lookup({ query: 'Sahan', city: 'Scarborough' });
    assert.equal(third.response.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) >= 1);
    assert.equal(limited.fake.calls.googleText.length, 1, 'rate-limited caller cannot force extra upstream work');
  } finally {
    await limited.close();
  }
});

test('disk cache persists lookups and geocodes across server restarts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'food-lookup-cache-'));
  const cacheFile = path.join(dir, 'cache.json');
  try {
    const firstFake = makeFakeFetch();
    const first = await startServer({ fake: firstFake, cacheFile });
    try {
      const result = await first.lookup({ query: 'Sahan', city: 'Scarborough' });
      assert.equal(result.body.source, 'google-places');
      assert.equal(firstFake.calls.googleText.length, 1);
      const cacheText = readFileSync(cacheFile, 'utf8');
      const cacheJson = JSON.parse(cacheText);
      const cacheKeys = [...Object.keys(cacheJson.lookups), ...Object.keys(cacheJson.geocodes)].join('\n');
      assert.ok(cacheKeys.length > 0, 'cache has entries');
      assert.ok(!/sahan/i.test(cacheKeys), 'cache keys do not store search text');
      assert.ok(!/scarborough/i.test(cacheKeys), 'cache keys do not store city hints');
      assert.ok(!/10\.5/.test(cacheKeys), 'cache keys do not store geocoded coordinates');
      assert.ok(cacheText.includes('Sahan Restaurant'), 'cache stores the public result payload');
    } finally {
      await first.close();
    }

    const secondFake = makeFakeFetch();
    const second = await startServer({ fake: secondFake, cacheFile });
    try {
      const result = await second.lookup({ query: 'Sahan', city: 'Scarborough' });
      assert.equal(result.body.cached, true);
      assert.equal(result.body.source, 'google-places');
      assert.equal(result.body.results[0].name, 'Sahan Restaurant');
      assert.equal(secondFake.calls.googleText.length, 0);
      assert.equal(secondFake.calls.nominatim.length, 0);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LOCAL_LOOKUP_ENDPOINT,
  MAX_RECENT_LOOKUPS,
  RECENT_LOOKUP_KEY,
  buildLookupRequest,
  fetchLookup,
  formatCoordinates,
  loadRecentLookups,
  normalizeLookupResponse,
  normalizeLookupResult,
  parseCoordinates,
  rememberRecentLookup,
  resolveLookupEndpoint,
  resultMatches,
  saveRecentLookups,
  searchRecentLookups,
  searchRegisteredPlaces,
} from '../src/scripts/food-lookup.mjs';

const memoryStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    dump: () => Object.fromEntries(map),
  };
};

test('endpoint resolution uses the embedded production URL except on localhost', () => {
  assert.equal(
    resolveLookupEndpoint('https://food-api.matheesan.ca/lookup', { hostname: 'matheesan.ca' }),
    'https://food-api.matheesan.ca/lookup',
  );
  assert.equal(
    resolveLookupEndpoint('https://food-api.matheesan.ca/lookup', { hostname: 'www.matheesan.ca' }),
    'https://food-api.matheesan.ca/lookup',
  );
  assert.equal(
    resolveLookupEndpoint('https://food-api.matheesan.ca/lookup', { hostname: 'localhost' }),
    LOCAL_LOOKUP_ENDPOINT,
  );
  assert.equal(
    resolveLookupEndpoint('https://food-api.matheesan.ca/lookup', { hostname: '127.0.0.1' }),
    LOCAL_LOOKUP_ENDPOINT,
  );
  assert.equal(resolveLookupEndpoint('', { hostname: 'matheesan.ca' }), '');
});

test('coordinate parsing/formatting and request building are strict', () => {
  assert.deepEqual(parseCoordinates('10.1234, 20.5678'), { lat: 10.1234, lon: 20.5678 });
  assert.deepEqual(parseCoordinates(' 10.1234 20.5678 '), { lat: 10.1234, lon: 20.5678 });
  assert.equal(parseCoordinates('Toronto'), null);
  assert.equal(parseCoordinates('91, 0'), null);
  assert.equal(parseCoordinates('10.6, 181'), null);
  assert.equal(parseCoordinates(''), null);
  assert.equal(formatCoordinates(10.123456, 20.654321), '10.12346, 20.65432');
  assert.equal(formatCoordinates(null, null), '');

  assert.deepEqual(buildLookupRequest({ query: '  Sahan   Restaurant ', city: ' Scarborough ', mode: 'find' }), {
    query: 'Sahan Restaurant',
    city: 'Scarborough',
    mode: 'find',
  });
  assert.deepEqual(buildLookupRequest({ query: 'Thai', city: 'Toronto', mode: 'nearby', lat: 10.5, lon: 20.5 }), {
    query: 'Thai',
    city: 'Toronto',
    mode: 'nearby',
    lat: 10.5,
    lon: 20.5,
  });
  assert.deepEqual(buildLookupRequest({ query: 'Cafe', lat: 'bad', lon: '' }), {
    query: 'Cafe',
    city: '',
    mode: 'find',
  });
});

test('response normalisation keeps only safe result fields', () => {
  const parsed = normalizeLookupResponse({
    source: 'google-places',
    cached: true,
    notice: 'OSM fallback',
    secret: 'should not survive',
    results: [
      {
        id: 'place-1',
        source: 'google',
        name: '  Sahan Restaurant ',
        address: '99 Test Road',
        city: 'Toronto',
        area: 'Scarborough',
        cuisine: 'Sri Lankan',
        type: 'Sri Lankan restaurant',
        lat: '10.123456',
        lon: 20.654321,
        placeId: 'ChIJ-1',
        extra: 'ignored',
      },
      { name: '', lat: 1, lon: 2 },
      { name: 'Bad coords', lat: 999, lon: 0, source: 'evil' },
    ],
  });
  assert.equal(parsed.source, 'google-places');
  assert.equal(parsed.cached, true);
  assert.equal(parsed.notice, 'OSM fallback');
  assert.equal(parsed.results.length, 2);
  assert.deepEqual(parsed.results[0], {
    id: 'place-1',
    source: 'google',
    name: 'Sahan Restaurant',
    address: '99 Test Road',
    city: 'Toronto',
    area: 'Scarborough',
    cuisine: 'Sri Lankan',
    type: 'Sri Lankan restaurant',
    lat: 10.123456,
    lon: 20.654321,
    placeId: 'ChIJ-1',
  });
  assert.equal(parsed.results[1].source, 'google', 'unknown sources are downgraded');
  assert.equal(parsed.results[1].lat, null);
  assert.ok(!('extra' in parsed.results[0]));
  assert.ok(!('secret' in parsed));
  assert.equal(normalizeLookupResult(null), null);
  assert.equal(normalizeLookupResult({ name: '' }), null);
});

test('fetchLookup posts JSON to the proxy and surfaces friendly errors', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => ({ source: 'google-places', cached: false, results: [{ name: 'Sahan Restaurant', lat: 10.7, lon: 20.7 }] }),
    };
  };
  const response = await fetchLookup(
    'https://food-api.matheesan.ca/lookup',
    { query: 'Sahan', city: 'Scarborough', mode: 'find' },
    { fetchImpl },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://food-api.matheesan.ca/lookup');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].options.body), { query: 'Sahan', city: 'Scarborough', mode: 'find' });
  assert.equal(response.results[0].name, 'Sahan Restaurant');

  await assert.rejects(
    () =>
      fetchLookup(
        'https://food-api.matheesan.ca/lookup',
        { query: 'x' },
        {
          fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ error: 'Too many lookups. Please wait a moment and try again.' }) }),
        },
      ),
    /Too many lookups/,
  );

  await assert.rejects(
    () =>
      fetchLookup(
        'https://food-api.matheesan.ca/lookup',
        { query: 'x' },
        {
          fetchImpl: async () => {
            throw new TypeError('fetch failed');
          },
        },
      ),
    /unreachable/,
  );

  await assert.rejects(
    () => fetchLookup('', { query: 'x' }, { fetchImpl }),
    /not configured/,
  );

  // A slow fetch is aborted by the timeout and produces the same friendly error.
  await assert.rejects(
    () =>
      fetchLookup(
        'https://food-api.matheesan.ca/lookup',
        { query: 'x' },
        {
          timeoutMs: 10,
          fetchImpl: (_url, options) =>
            new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () => {
                const error = new Error('aborted');
                error.name = 'AbortError';
                reject(error);
              });
            }),
        },
      ),
    /timed out/i,
  );
});

test('registered-place search matches name/city and carries private fields locally', () => {
  const places = [
    { id: 'sahan', name: 'Sahan Restaurant', city: 'Toronto', area: 'Scarborough', cuisine: 'Sri Lankan', address: '99 Test Road', lat: 10.5, lon: 20.5, googlePlaceId: 'ChIJ-1', status: 'been' },
    { id: 'pai', name: 'PAI Northern Thai', city: 'Toronto', area: 'Entertainment District', cuisine: 'Thai', status: 'been' },
    { id: 'marathi', name: 'Marathi', city: 'Mississauga', cuisine: 'Indian', status: 'been' },
  ];
  const byName = searchRegisteredPlaces(places, { query: 'sahan' });
  assert.equal(byName.length, 1);
  assert.equal(byName[0].source, 'list');
  assert.equal(byName[0].address, '99 Test Road');
  assert.equal(byName[0].placeId, 'ChIJ-1');
  assert.equal(byName[0].lat, 10.5);
  assert.equal(byName[0].lon, 20.5);

  assert.equal(searchRegisteredPlaces(places, { query: 'thai', city: 'Toronto' }).length, 1);
  assert.equal(searchRegisteredPlaces(places, { query: 'thai', city: 'Mississauga' }).length, 0);
  assert.equal(searchRegisteredPlaces(places, { city: 'Toronto' }).length, 2);
  assert.equal(searchRegisteredPlaces(places, {}).length, 0);
  assert.ok(resultMatches({ name: 'Café Société', city: 'Montréal' }, { query: 'cafe societe' }));
});

test('recent lookups persist, dedupe, search and cap their list', () => {
  const storage = memoryStorage();
  assert.deepEqual(loadRecentLookups(storage), []);

  for (let index = 0; index < MAX_RECENT_LOOKUPS + 3; index += 1) {
    rememberRecentLookup(storage, {
      id: `p-${index}`,
      source: 'google',
      name: `Restaurant ${index}`,
      city: 'Toronto',
      address: `${index} Test St`,
      lat: 10.0 + index * 0.001,
      lon: 20.0,
      placeId: `ChIJ-${index}`,
    });
  }
  let recent = loadRecentLookups(storage);
  assert.equal(recent.length, MAX_RECENT_LOOKUPS);
  assert.equal(recent[0].name, `Restaurant ${MAX_RECENT_LOOKUPS + 2}`, 'newest first');
  assert.equal(recent[0].source, 'recent');
  assert.ok(storage.getItem(RECENT_LOOKUP_KEY));

  // Re-remembering an existing result moves it to the top without duplicating.
  recent = rememberRecentLookup(storage, { name: 'Restaurant 0', city: 'Toronto', address: '0 Test St', placeId: 'ChIJ-0', source: 'google' });
  assert.equal(recent.length, MAX_RECENT_LOOKUPS);
  assert.equal(recent[0].placeId, 'ChIJ-0');
  assert.equal(recent.filter((entry) => entry.placeId === 'ChIJ-0').length, 1);

  const found = searchRecentLookups(recent, { query: 'restaurant 17', city: 'Toronto' });
  assert.equal(found.length, 1);
  assert.equal(found[0].name, 'Restaurant 17');
  assert.equal(searchRecentLookups(recent, {}).length, 4);
  assert.equal(searchRecentLookups(recent, { query: 'restaurant', city: 'Montreal' }).length, 0);

  // Corrupt storage and clearing are safe.
  storage.setItem(RECENT_LOOKUP_KEY, '{bad json');
  assert.deepEqual(loadRecentLookups(storage), []);
  saveRecentLookups(storage, []);
  assert.deepEqual(loadRecentLookups(storage), []);
});

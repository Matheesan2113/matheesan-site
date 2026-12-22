/**
 * food-lookup.mjs — browser-side helper for the /food/editor/ restaurant lookup.
 *
 * The browser only ever talks to our own static-site lookup proxy (food-api/);
 * the Google Places key and OSM/Nominatim fallback live server-side. This
 * module builds the JSON request, normalises the response, searches places
 * already in the editor / recently chosen restaurants, and talks to the proxy.
 */

export const RECENT_LOOKUP_KEY = 'matheesan-food-editor-lookups-v1';
export const LOCAL_LOOKUP_ENDPOINT = 'http://localhost:8788/lookup';
export const MAX_RECENT_LOOKUPS = 15;

const clean = (value, max) => {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
};

const toCoord = (value, min, max) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
};

export const normalizeSearchText = (text) =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const tokensOf = (text) => normalizeSearchText(text).split(' ').filter(Boolean);

/**
 * Production uses the embedded endpoint (https://food-api.matheesan.ca/lookup).
 * Local dev on localhost:4321 talks to the local proxy at :8788 by default.
 */
export function resolveLookupEndpoint(configured, location) {
  const loc = location || (typeof window !== 'undefined' ? window.location : null);
  const host = String(loc?.hostname ?? '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return LOCAL_LOOKUP_ENDPOINT;
  return clean(configured, 300);
}

export function parseCoordinates(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const match = /^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/.exec(raw);
  if (!match) return null;
  const lat = Number(match[1]);
  const lon = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

export const formatCoordinates = (lat, lon) => {
  const latitude = toCoord(lat, -90, 90);
  const longitude = toCoord(lon, -180, 180);
  if (latitude === null || longitude === null) return '';
  return `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
};

export function buildLookupRequest(values = {}) {
  const request = {
    query: clean(values.query, 100),
    city: clean(values.city, 100),
    mode: values.mode === 'nearby' ? 'nearby' : 'find',
  };
  const area = clean(values.area, 100);
  if (area) request.area = area;
  const lat = toCoord(values.lat, -90, 90);
  const lon = toCoord(values.lon, -180, 180);
  if (lat !== null && lon !== null) {
    request.lat = lat;
    request.lon = lon;
  }
  return request;
}

export function normalizeLookupResult(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const name = clean(raw.name, 200);
  if (!name) return null;
  const sourceRaw = clean(raw.source, 20).toLowerCase();
  const source = ['google', 'osm', 'list', 'recent'].includes(sourceRaw) ? sourceRaw : 'google';
  const lat = toCoord(raw.lat, -90, 90);
  const lon = toCoord(raw.lon, -180, 180);
  const hasCoords = lat !== null && lon !== null;
  return {
    id: clean(raw.id, 200) || `lookup-${index}`,
    source,
    name,
    address: clean(raw.address, 300),
    city: clean(raw.city, 100),
    area: clean(raw.area, 100),
    cuisine: clean(raw.cuisine, 80) || null,
    type: clean(raw.type, 80) || null,
    lat: hasCoords ? lat : null,
    lon: hasCoords ? lon : null,
    placeId: clean(raw.placeId, 200) || null,
  };
}

export function normalizeLookupResponse(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const results = (Array.isArray(data.results) ? data.results : [])
    .map((entry, index) => normalizeLookupResult(entry, index))
    .filter(Boolean)
    .slice(0, 12);
  return {
    source: clean(data.source, 40),
    cached: Boolean(data.cached),
    results,
    notice: clean(data.notice, 200),
  };
}

const friendlyFetchError = (error) => {
  if (error?.name === 'AbortError') return 'Lookup timed out. Check the connection and try again.';
  if (error instanceof SyntaxError) return 'Lookup returned an unexpected response.';
  if (error instanceof Error && error.message && !/fetch failed|networkerror|failed to fetch|load failed/i.test(error.message)) {
    return error.message;
  }
  return 'Lookup server is unreachable. You can still type the place details manually.';
};

export async function fetchLookup(endpoint, request, { fetchImpl = globalThis.fetch, timeoutMs = 12_000, signal } = {}) {
  if (!endpoint) throw new Error('Lookup server is not configured. You can still type the place details manually.');
  if (typeof fetchImpl !== 'function') throw new Error('This browser cannot contact the lookup server.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  try {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
    } catch (error) {
      throw new Error(friendlyFetchError(error));
    }
    if (!response?.ok) {
      let message = '';
      try {
        const body = await response.json();
        message = clean(body?.error, 200);
      } catch {
        message = '';
      }
      if (!message) message = response?.status === 429 ? 'Too many lookups right now. Wait a moment and try again.' : 'Lookup failed. Try again or type the details manually.';
      throw new Error(message);
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Error(friendlyFetchError(error));
    }
    return normalizeLookupResponse(payload);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', forwardAbort);
  }
}

export function placeToLookupResult(place, source = 'list') {
  return normalizeLookupResult({
    id: place?.id,
    source,
    name: place?.name,
    address: place?.address || '',
    city: place?.city,
    area: place?.area,
    cuisine: place?.cuisine || place?.type,
    type: place?.type || null,
    lat: place?.lat,
    lon: place?.lon,
    placeId: place?.googlePlaceId || place?.placeId || null,
  });
}

export function resultMatches(result, { query = '', city = '' } = {}) {
  const queryTokens = tokensOf(query);
  if (queryTokens.length) {
    const haystack = normalizeSearchText(
      [result.name, result.city, result.area, result.cuisine, result.type, result.address].join(' '),
    );
    if (!queryTokens.every((token) => haystack.includes(token))) return false;
  }
  const cityTokens = tokensOf(city);
  if (cityTokens.length) {
    const location = normalizeSearchText([result.city, result.area, result.address].join(' '));
    if (!cityTokens.every((token) => location.includes(token))) return false;
  }
  return true;
}

export function searchRegisteredPlaces(places, { query = '', city = '', limit = 5 } = {}) {
  if (!query && !city) return [];
  const list = (Array.isArray(places) ? places : [])
    .map((place) => placeToLookupResult(place, 'list'))
    .filter(Boolean);
  return list.filter((result) => resultMatches(result, { query, city })).slice(0, Math.max(0, limit));
}

const recentKey = (result) =>
  result.placeId
    ? `id:${result.placeId}`
    : `n:${normalizeSearchText(result.name)}|${normalizeSearchText(result.city)}|${normalizeSearchText(result.address)}`;

export function loadRecentLookups(storage) {
  if (!storage || typeof storage.getItem !== 'function') return [];
  try {
    const parsed = JSON.parse(storage.getItem(RECENT_LOOKUP_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry, index) => normalizeLookupResult({ ...entry, source: 'recent' }, index))
      .filter(Boolean)
      .slice(0, MAX_RECENT_LOOKUPS);
  } catch {
    return [];
  }
}

export function saveRecentLookups(storage, list) {
  if (!storage || typeof storage.setItem !== 'function') return;
  try {
    const normalized = (Array.isArray(list) ? list : [])
      .map((entry, index) => normalizeLookupResult({ ...entry, source: 'recent' }, index))
      .filter(Boolean)
      .slice(0, MAX_RECENT_LOOKUPS);
    storage.setItem(RECENT_LOOKUP_KEY, JSON.stringify(normalized));
  } catch {
    // localStorage may be unavailable or full; recent lookups are optional.
  }
}

export function rememberRecentLookup(storage, rawResult) {
  const result = normalizeLookupResult(rawResult);
  if (!result) return loadRecentLookups(storage);
  const recent = loadRecentLookups(storage);
  const key = recentKey(result);
  const next = [
    { ...result, source: 'recent' },
    ...recent.filter((entry) => recentKey(entry) !== key),
  ].slice(0, MAX_RECENT_LOOKUPS);
  saveRecentLookups(storage, next);
  return loadRecentLookups(storage);
}

export function searchRecentLookups(recent, { query = '', city = '', limit = 4 } = {}) {
  const list = Array.isArray(recent) ? recent : [];
  const max = Math.max(0, limit);
  if (!query && !city) return list.slice(0, max);
  return list.filter((result) => resultMatches(result, { query, city })).slice(0, max);
}

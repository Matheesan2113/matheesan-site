/**
 * food-api/lookup.mjs — server-side restaurant lookup for /food/editor/.
 *
 * Uses Google Places API (New) Text Search / Nearby Search with the existing
 * GOOGLE_PLACES_API_KEY, and falls back to OpenStreetMap Nominatim when the key
 * is absent, the API errors, or the daily billable-call cap is reached.
 *
 * The key is only ever read from the server environment (or the private
 * ~/.config/matheesan-food/env file when running locally on VM505). It is
 * never returned to the browser, logged, or included in cache keys.
 *
 * Cost controls:
 *   - every successful lookup is cached on disk (default 30 days for Google,
 *     14 days for OSM)
 *   - geocoded city/area centres are cached (default 90 days)
 *   - Google Places calls are capped per UTC day (FOOD_LOOKUP_DAILY_CAP, 250)
 *   - identical concurrent requests share one in-flight promise
 *   - fatal/rate-limit Google errors disable Google temporarily and use OSM
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

export class LookupError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'LookupError';
    this.status = status;
  }
}

export const DEFAULT_ORIGINS = [
  'https://matheesan.ca',
  'https://www.matheesan.ca',
  'http://localhost:4321',
  'http://127.0.0.1:4321',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

const PLACES_API = 'https://places.googleapis.com/v1';
const NOMINATIM_API = 'https://nominatim.openstreetmap.org';
const NOMINATIM_UA = 'matheesan.ca-food-lookup/1.0 (+https://matheesan.ca/food/editor/)';
const PLACES_FIELDS = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.addressComponents',
  'places.location',
  'places.primaryType',
  'places.primaryTypeDisplayName',
  'places.types',
].join(',');
export const NEARBY_TYPES = ['restaurant', 'cafe', 'bakery', 'bar', 'meal_takeaway', 'meal_delivery'];

const DEFAULT_DAILY_CAP = 250;
const DEFAULT_CACHE_TTL_DAYS = 30;
const DEFAULT_OSM_CACHE_TTL_DAYS = 14;
const DEFAULT_GEOCODE_TTL_DAYS = 90;
const DEFAULT_TEXT_RESULTS = 8;
const DEFAULT_NEARBY_RESULTS = 10;
const NOMINATIM_MIN_INTERVAL_MS = 1100;
const GOOGLE_DISABLE_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 2500;

const SPECIFIC_GOOGLE_TYPES = [
  'coffee_shop',
  'cafe',
  'bakery',
  'bar',
  'pub',
  'ice_cream_shop',
  'dessert_shop',
  'sandwich_shop',
  'tea_house',
  'deli',
  'fast_food_restaurant',
  'food_court',
  'meal_takeaway',
  'meal_delivery',
];
const GENERIC_GOOGLE_TYPES = new Set(['restaurant', 'food', 'food_court', 'point_of_interest', 'establishment']);
const NON_FOOD_GOOGLE_PRIMARY_TYPES = new Set([
  'hotel',
  'lodging',
  'market',
  'grocery_store',
  'night_club',
  'performing_arts_theater',
  'event_venue',
  'shopping_mall',
  'tourist_attraction',
  'movie_theater',
  'casino',
  'amusement_center',
  'brewery',
  'store',
  'establishment',
  'point_of_interest',
]);

const cleanText = (value, max) => {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
};

const cleanCoord = (value, min, max) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
};

const titleize = (value) =>
  String(value ?? '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
    .trim();

export const combineLocation = (...values) => {
  const parts = values
    .flatMap((value) => String(value ?? '').split(','))
    .map((part) => part.trim())
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out.join(', ');
};

export const googleCuisine = (primaryType, types = []) => {
  const candidates = [primaryType, ...(Array.isArray(types) ? types : [])].map(String).filter(Boolean);
  const specific =
    candidates.find((entry) => /_restaurant$/.test(entry) && entry !== 'restaurant') ||
    candidates.find((entry) => SPECIFIC_GOOGLE_TYPES.includes(entry)) ||
    primaryType;
  if (!specific || GENERIC_GOOGLE_TYPES.has(specific)) return null;
  const label = titleize(specific).replace(/ Restaurant$/, '').trim();
  return label || null;
};

export const isGoogleNearbyFoodPlace = (place) => {
  const primary = String(place?.primaryType ?? '').trim();
  if (!primary) return true;
  return !NON_FOOD_GOOGLE_PRIMARY_TYPES.has(primary);
};

export function extractAddressParts(components) {
  const list = Array.isArray(components) ? components : [];
  const pick = (types) => {
    for (const type of types) {
      const match = list.find((component) => Array.isArray(component?.types) && component.types.includes(type));
      if (match) {
        const text = String(match.longText || match.shortText || '').trim();
        if (text) return text;
      }
    }
    return '';
  };
  return {
    city: pick(['locality', 'postal_town', 'administrative_area_level_2']),
    area: pick(['sublocality_level_1', 'sublocality', 'neighborhood', 'administrative_area_level_3']),
  };
}

export function mapGooglePlace(place, input = {}) {
  const name = cleanText(place?.displayName?.text, 200);
  const lat = cleanCoord(place?.location?.latitude, -90, 90);
  const lon = cleanCoord(place?.location?.longitude, -180, 180);
  if (!name || lat === null || lon === null) return null;
  const types = Array.isArray(place?.types) ? place.types.map(String) : [];
  const primaryType = cleanText(place?.primaryType, 80);
  const parts = extractAddressParts(place?.addressComponents);
  const type = cleanText(place?.primaryTypeDisplayName?.text, 80) || titleize(primaryType || types[0] || '');
  const placeId = cleanText(place?.id, 200) || null;
  return {
    id: placeId || `google:${name}:${lat.toFixed(5)},${lon.toFixed(5)}`,
    source: 'google',
    name,
    address: cleanText(place?.formattedAddress, 300),
    city: parts.city || cleanText(input.city, 100),
    area: parts.area || (parts.city ? '' : cleanText(input.area, 100)),
    cuisine: googleCuisine(primaryType, types),
    type,
    lat,
    lon,
    placeId,
  };
}

export function isFoodOsm(item) {
  const type = String(item?.type ?? '').toLowerCase();
  const cls = String(item?.class ?? '').toLowerCase();
  const amenity = String(item?.extratags?.amenity ?? '').toLowerCase();
  const cuisine = String(item?.extratags?.cuisine ?? '').trim();
  if (['restaurant', 'cafe', 'bar', 'pub', 'fast_food', 'food_court', 'ice_cream', 'bakery', 'bistro', 'biergarten'].includes(type)) return true;
  if (['restaurant', 'cafe', 'bar', 'pub', 'fast_food', 'food_court', 'ice_cream', 'bakery'].includes(amenity)) return true;
  if (cls === 'shop' && ['bakery', 'confectionery', 'pastry', 'coffee', 'tea'].includes(type)) return true;
  return Boolean(cuisine);
}

const osmCuisine = (item) => {
  const raw = cleanText(item?.extratags?.cuisine, 100);
  if (raw) {
    return raw
      .split(/[;,]/)
      .map((entry) => titleize(entry))
      .filter(Boolean)
      .join(', ');
  }
  const type = String(item?.type ?? '').toLowerCase();
  if (type && !['restaurant', 'yes', 'food'].includes(type)) return titleize(type);
  return null;
};

export function mapOsmResult(item, input = {}) {
  const name =
    cleanText(item?.namedetails?.name, 200) ||
    cleanText(item?.name, 200) ||
    cleanText(String(item?.display_name ?? '').split(',')[0], 200);
  const lat = cleanCoord(item?.lat, -90, 90);
  const lon = cleanCoord(item?.lon, -180, 180);
  if (!name || lat === null || lon === null) return null;
  const address = item?.address && typeof item.address === 'object' ? item.address : {};
  const city = cleanText(address.city || address.town || address.village || address.municipality || address.county, 100) || cleanText(input.city, 100);
  const area =
    cleanText(address.suburb || address.neighbourhood || address.city_district || address.quarter || address.borough || address.hamlet, 100) ||
    (city ? '' : cleanText(input.area, 100));
  const cls = cleanText(item?.class, 40);
  const typeRaw = cleanText(item?.type, 60).replace(/_/g, ' ');
  const osmType = cleanText(item?.osm_type, 20) || 'place';
  const osmId = cleanText(item?.osm_id, 60) || cleanText(item?.place_id, 60) || `${lat.toFixed(5)},${lon.toFixed(5)}`;
  return {
    id: `osm:${osmType}/${osmId}`,
    source: 'osm',
    name,
    address: cleanText(item?.display_name, 300),
    city,
    area,
    cuisine: osmCuisine(item),
    type: titleize(typeRaw || cls),
    lat,
    lon,
    placeId: null,
  };
}

export function normalizeLookupInput(raw) {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const query = cleanText(body.query, 100);
  const city = cleanText(body.city, 100);
  const area = cleanText(body.area, 100);
  const lat = cleanCoord(body.lat, -90, 90);
  const lon = cleanCoord(body.lon, -180, 180);
  const hasCoords = lat !== null && lon !== null;
  let radius = Number(body.radius);
  radius = Number.isFinite(radius) ? Math.round(Math.min(50_000, Math.max(100, radius))) : null;
  if (!query && !city && !area && !hasCoords) {
    throw new LookupError(400, 'Type a restaurant name or a city/area.');
  }
  return {
    query,
    city,
    area,
    mode: body.mode === 'nearby' ? 'nearby' : 'find',
    lat: hasCoords ? lat : null,
    lon: hasCoords ? lon : null,
    radius,
  };
}

export function buildRequestKey(input) {
  return JSON.stringify([
    input.mode,
    input.query.toLowerCase(),
    input.city.toLowerCase(),
    input.area.toLowerCase(),
    input.lat === null ? '' : input.lat.toFixed(5),
    input.lon === null ? '' : input.lon.toFixed(5),
    input.radius ?? '',
  ]);
}

const emptyCache = () => ({
  version: 1,
  lookups: {},
  geocodes: {},
  usage: { date: '', placesCalls: 0 },
});

// Cache/index keys are hashed so the private cache file never stores card
// queries, cities or pin coordinates verbatim — only fetched public place data.
const cacheId = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 32);

const readCacheFile = (file, log) => {
  if (!file) return emptyCache();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyCache();
    return {
      version: 1,
      lookups: parsed.lookups && typeof parsed.lookups === 'object' && !Array.isArray(parsed.lookups) ? parsed.lookups : {},
      geocodes: parsed.geocodes && typeof parsed.geocodes === 'object' && !Array.isArray(parsed.geocodes) ? parsed.geocodes : {},
      usage: {
        date: typeof parsed.usage?.date === 'string' ? parsed.usage.date : '',
        placesCalls: Number.isFinite(Number(parsed.usage?.placesCalls)) ? Math.max(0, Math.floor(Number(parsed.usage.placesCalls))) : 0,
      },
    };
  } catch (error) {
    if (error?.code !== 'ENOENT') log('lookup cache unreadable', error?.code || error?.name || 'error');
    return emptyCache();
  }
};

export function createLookupService({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (...args) => console.error(...args),
  cacheFile = env.FOOD_LOOKUP_CACHE_FILE ?? null,
} = {}) {
  const apiKey = cleanText(env.GOOGLE_PLACES_API_KEY, 300);
  const dailyCap = Math.max(0, Number(env.FOOD_LOOKUP_DAILY_CAP ?? DEFAULT_DAILY_CAP) || 0);
  const cacheTtlDays = Math.max(1, Number(env.FOOD_LOOKUP_CACHE_TTL_DAYS ?? DEFAULT_CACHE_TTL_DAYS) || DEFAULT_CACHE_TTL_DAYS);
  const osmCacheTtlDays = Math.max(1, Number(env.FOOD_LOOKUP_OSM_CACHE_TTL_DAYS ?? DEFAULT_OSM_CACHE_TTL_DAYS) || DEFAULT_OSM_CACHE_TTL_DAYS);
  const geocodeTtlDays = Math.max(1, Number(env.FOOD_LOOKUP_GEOCODE_TTL_DAYS ?? DEFAULT_GEOCODE_TTL_DAYS) || DEFAULT_GEOCODE_TTL_DAYS);
  const maxTextResults = Math.min(10, Math.max(1, Number(env.FOOD_LOOKUP_TEXT_RESULTS ?? DEFAULT_TEXT_RESULTS) || DEFAULT_TEXT_RESULTS));
  const maxNearbyResults = Math.min(20, Math.max(1, Number(env.FOOD_LOOKUP_NEARBY_RESULTS ?? DEFAULT_NEARBY_RESULTS) || DEFAULT_NEARBY_RESULTS));
  const cache = readCacheFile(cacheFile, log);

  let googleDisabledUntil = 0;
  let googleDisabledLogged = false;
  let lastNominatimAt = -Infinity;
  const inFlight = new Map();

  const pruneCache = () => {
    const time = now();
    for (const bucket of [cache.lookups, cache.geocodes]) {
      for (const [key, entry] of Object.entries(bucket)) {
        if (!entry || Number(entry.expiresAt) <= time) delete bucket[key];
      }
      const keys = Object.keys(bucket);
      if (keys.length > MAX_CACHE_ENTRIES) {
        keys
          .sort((a, b) => Number(bucket[a]?.fetchedAt ? Date.parse(bucket[a].fetchedAt) : 0) - Number(bucket[b]?.fetchedAt ? Date.parse(bucket[b].fetchedAt) : 0))
          .slice(MAX_CACHE_ENTRIES)
          .forEach((key) => delete bucket[key]);
      }
    }
  };
  pruneCache();

  const persist = () => {
    if (!cacheFile) return;
    try {
      mkdirSync(dirname(cacheFile), { recursive: true, mode: 0o700 });
      const temp = `${cacheFile}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
      renameSync(temp, cacheFile);
    } catch (error) {
      log('lookup cache write failed', error?.code || error?.name || 'error');
    }
  };

  const readLookupCache = (key, provider) => {
    const entry = cache.lookups[`${key}|${provider}`];
    if (!entry || Number(entry.expiresAt) <= now() || !Array.isArray(entry.results)) return null;
    return entry;
  };

  const writeLookupCache = (key, provider, source, results, ttlDays) => {
    cache.lookups[`${key}|${provider}`] = {
      fetchedAt: new Date(now()).toISOString(),
      expiresAt: now() + ttlDays * 86_400_000,
      source,
      results,
    };
    persist();
  };

  const resetUsage = () => {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (cache.usage.date !== today) cache.usage = { date: today, placesCalls: 0 };
  };

  const googleAvailable = () => Boolean(apiKey) && now() >= googleDisabledUntil;

  const disableGoogle = (reason) => {
    if (now() < googleDisabledUntil) return;
    googleDisabledUntil = now() + GOOGLE_DISABLE_MS;
    if (!googleDisabledLogged) {
      googleDisabledLogged = true;
      log('places temporarily disabled; using OSM fallback', reason);
    }
  };

  const consumePlacesCall = () => {
    resetUsage();
    if (cache.usage.placesCalls >= dailyCap) return false;
    cache.usage.placesCalls += 1;
    persist();
    return true;
  };

  const nominatim = async (url) => {
    const wait = NOMINATIM_MIN_INTERVAL_MS - (now() - lastNominatimAt);
    if (wait > 0) await sleep(wait);
    lastNominatimAt = now();
    try {
      return await fetchImpl(url, {
        headers: { accept: 'application/json', 'user-agent': NOMINATIM_UA },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      log('nominatim request failed', error?.name || 'error');
      return { ok: false, status: 0, json: async () => [] };
    }
  };

  const geocodeLocation = async (input) => {
    const query = combineLocation(input.area, input.city);
    if (!query) return null;
    const key = cacheId(`geocode|${query.toLowerCase()}`);
    const cached = cache.geocodes[key];
    if (cached && Number(cached.expiresAt) > now()) return { lat: Number(cached.lat), lon: Number(cached.lon) };
    const url = new URL(`${NOMINATIM_API}/search`);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    url.searchParams.set('addressdetails', '0');
    const response = await nominatim(url);
    if (!response?.ok) {
      if (response?.status) log('nominatim geocode error', response.status);
      return null;
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return null;
    }
    const first = Array.isArray(data) ? data[0] : null;
    const lat = cleanCoord(first?.lat, -90, 90);
    const lon = cleanCoord(first?.lon, -180, 180);
    if (lat === null || lon === null) return null;
    cache.geocodes[key] = {
      lat,
      lon,
      fetchedAt: new Date(now()).toISOString(),
      expiresAt: now() + geocodeTtlDays * 86_400_000,
    };
    persist();
    return { lat, lon };
  };

  const googleRequest = async (path, body, fallbackInput, limit, { foodOnly = false } = {}) => {
    if (!apiKey) return { ok: false, reason: 'not-configured' };
    if (now() < googleDisabledUntil) return { ok: false, reason: 'disabled' };
    if (!consumePlacesCall()) return { ok: false, reason: 'cap' };
    let response;
    try {
      response = await fetchImpl(`${PLACES_API}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-goog-api-key': apiKey,
          'x-goog-fieldmask': PLACES_FIELDS,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      log('places request failed', error?.name || 'error');
      return { ok: false, reason: 'error' };
    }
    if (!response?.ok) {
      const status = Number(response?.status) || 0;
      let detail = '';
      try {
        const payload = await response.json();
        detail = cleanText(payload?.error?.status || payload?.error?.message, 120);
      } catch {
        detail = '';
      }
      log('places error', status, detail);
      const fatal =
        status === 401 ||
        status === 403 ||
        status === 429 ||
        (status === 400 && /api key|not authorized|not enabled|disabled|billing|permission|restriction|invalid/i.test(detail));
      if (fatal) disableGoogle(`${status} ${detail}`.trim());
      return { ok: false, reason: 'error' };
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return { ok: false, reason: 'error' };
    }
    const places = Array.isArray(data?.places) ? data.places : [];
    const results = (foodOnly ? places.filter(isGoogleNearbyFoodPlace) : places)
      .map((place) => mapGooglePlace(place, fallbackInput))
      .filter(Boolean)
      .slice(0, limit);
    return { ok: true, results };
  };

  const googleTextSearch = async (input, textQuery, center) => {
    const body = {
      textQuery,
      maxResultCount: maxTextResults,
      languageCode: 'en',
    };
    if (center) {
      body.locationBias = {
        circle: {
          center: { latitude: center.lat, longitude: center.lon },
          radius: input.lat !== null ? 20_000 : 30_000,
        },
      };
    }
    return googleRequest('/places:searchText', body, input, maxTextResults);
  };

  const googleNearbySearch = async (input, center) => {
    const explicit = input.lat !== null && input.lon !== null;
    const radius = input.radius ?? (explicit ? 1500 : 5000);
    const body = {
      includedTypes: NEARBY_TYPES,
      maxResultCount: maxNearbyResults,
      rankPreference: explicit ? 'DISTANCE' : 'POPULARITY',
      locationRestriction: {
        circle: {
          center: { latitude: center.lat, longitude: center.lon },
          radius,
        },
      },
      languageCode: 'en',
    };
    return googleRequest('/places:searchNearby', body, input, maxNearbyResults, { foodOnly: true });
  };

  const osmTextSearch = async (input) => {
    const query = combineLocation(input.query || 'restaurants', input.area, input.city);
    if (!query) return [];
    const url = new URL(`${NOMINATIM_API}/search`);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', String(Math.min(20, maxTextResults * 2)));
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('extratags', '1');
    url.searchParams.set('namedetails', '1');
    const response = await nominatim(url);
    if (!response?.ok) {
      if (response?.status) log('nominatim search error', response.status);
      return [];
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return [];
    }
    const items = Array.isArray(data) ? data : [];
    const filtered = items.filter((item) => {
      if (isFoodOsm(item)) return true;
      const cls = String(item?.class ?? '').toLowerCase();
      const type = String(item?.type ?? '').toLowerCase();
      return ['amenity', 'shop', 'tourism', 'leisure'].includes(cls) && Boolean(type) && type !== 'yes';
    });
    return filtered
      .map((item) => mapOsmResult(item, input))
      .filter(Boolean)
      .slice(0, maxTextResults);
  };

  const osmNearbySearch = async (input, center) => {
    const explicit = input.lat !== null && input.lon !== null;
    const radius = input.radius ?? (explicit ? 1500 : 3000);
    const dLat = radius / 111_320;
    const dLon = radius / (111_320 * Math.max(0.1, Math.cos((center.lat * Math.PI) / 180)));
    const url = new URL(`${NOMINATIM_API}/search`);
    url.searchParams.set('q', input.query || 'restaurant');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '20');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('extratags', '1');
    url.searchParams.set('namedetails', '1');
    url.searchParams.set('bounded', '1');
    url.searchParams.set(
      'viewbox',
      `${(center.lon - dLon).toFixed(6)},${(center.lat + dLat).toFixed(6)},${(center.lon + dLon).toFixed(6)},${(center.lat - dLat).toFixed(6)}`,
    );
    const response = await nominatim(url);
    if (!response?.ok) {
      if (response?.status) log('nominatim nearby error', response.status);
      return [];
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return [];
    }
    const items = Array.isArray(data) ? data : [];
    const mapped = items
      .filter((item) => isFoodOsm(item))
      .map((item) => ({ item, result: mapOsmResult(item, input) }))
      .filter((entry) => entry.result);
    mapped.sort((a, b) => {
      const distance = (entry) => {
        const latDelta = (entry.result.lat - center.lat) * 111_320;
        const lonDelta = (entry.result.lon - center.lon) * 111_320 * Math.cos((center.lat * Math.PI) / 180);
        return Math.hypot(latDelta, lonDelta);
      };
      return distance(a) - distance(b);
    });
    return mapped.slice(0, maxNearbyResults).map((entry) => entry.result);
  };

  const runLookup = async (input) => {
    const requestKey = cacheId(buildRequestKey(input));
    const cachedGoogle = readLookupCache(requestKey, 'google');
    if (cachedGoogle) return { source: cachedGoogle.source, cached: true, results: cachedGoogle.results };

    const hasQuery = Boolean(input.query);
    const hasLocation = Boolean(input.city || input.area);
    const explicitCoords = input.lat !== null && input.lon !== null;
    const googleBlockedByKey = !apiKey;
    const googleBlockedByDisable = Boolean(apiKey) && now() < googleDisabledUntil;
    const googleBlockedByCap = Boolean(apiKey) && !googleBlockedByDisable && (() => {
      resetUsage();
      return cache.usage.placesCalls >= dailyCap;
    })();

    const osmNotice = googleBlockedByKey
      ? 'Google Places is not configured; showing OpenStreetMap results.'
      : googleBlockedByDisable || googleBlockedByCap
        ? 'Google Places is unavailable right now; showing OpenStreetMap results.'
        : '';

    if (!hasQuery && !hasLocation && !explicitCoords) throw new LookupError(400, 'Type a restaurant name or a city/area.');

    // Resolve a centre once for city bias / nearby browsing.
    let center = explicitCoords ? { lat: input.lat, lon: input.lon } : null;
    if (!center && hasLocation) center = await geocodeLocation(input);

    if (googleAvailable()) {
      let textQuery = '';
      let nearby = false;
      if (hasQuery) {
        textQuery = combineLocation(input.query, input.area, input.city);
      } else if (center) {
        nearby = true;
      } else if (hasLocation) {
        // Nominatim geocoding failed: still let Google search by text.
        textQuery = `restaurants in ${combineLocation(input.area, input.city)}`;
      }

      const result = nearby
        ? await googleNearbySearch(input, center)
        : await googleTextSearch(input, textQuery, center);

      if (result.ok) {
        const payload = { source: 'google-places', cached: false, results: result.results };
        writeLookupCache(requestKey, 'google', payload.source, payload.results, cacheTtlDays);
        return payload;
      }
      if (result.reason === 'cap') {
        // fall through to OSM with a cap notice
        const cachedOsm = readLookupCache(requestKey, 'osm');
        if (cachedOsm) return { source: cachedOsm.source, cached: true, results: cachedOsm.results, notice: 'Daily Places lookup cap reached; showing OpenStreetMap results.' };
        const osmResults = hasQuery
          ? await osmTextSearch(input)
          : center
            ? await osmNearbySearch(input, center)
            : await osmTextSearch({ ...input, query: '' });
        writeLookupCache(requestKey, 'osm', 'osm', osmResults, osmCacheTtlDays);
        return { source: 'osm', cached: false, results: osmResults, notice: 'Daily Places lookup cap reached; showing OpenStreetMap results.' };
      }
      if (result.reason === 'error') {
        // keep going to OSM
      }
    }

    const cachedOsm = readLookupCache(requestKey, 'osm');
    if (cachedOsm) {
      return { source: cachedOsm.source, cached: true, results: cachedOsm.results, ...(osmNotice ? { notice: osmNotice } : {}) };
    }
    const osmResults = hasQuery
      ? await osmTextSearch(input)
      : center
        ? await osmNearbySearch(input, center)
        : await osmTextSearch({ ...input, query: '' });
    writeLookupCache(requestKey, 'osm', 'osm', osmResults, osmCacheTtlDays);
    const finalNotice = osmNotice || 'Google Places is unavailable; showing OpenStreetMap results.';
    return { source: 'osm', cached: false, results: osmResults, notice: finalNotice };
  };

  const lookup = (rawInput) => {
    const input = normalizeLookupInput(rawInput);
    const key = buildRequestKey(input);
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = runLookup(input).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  };

  return {
    lookup,
    health: () => {
      resetUsage();
      return {
        ok: true,
        service: 'matheesan-food-lookup',
        googleConfigured: Boolean(apiKey),
        googleAvailable: googleAvailable(),
        placesCallsToday: cache.usage.placesCalls,
        placesDailyCap: dailyCap,
        cacheEntries: Object.keys(cache.lookups).length + Object.keys(cache.geocodes).length,
      };
    },
  };
}

/**
 * food-editor.mjs — local-only browser editor for the public food list.
 *
 * Everything here runs client-side: base data comes from the public
 * `src/data/food.json`, `src/data/food-review.json` and `src/data/food-places.json`
 * embedded in the page, edits/discards live in localStorage, and exports are
 * generated as Blobs. There are no uploads, analytics or third-party browser
 * requests; the optional Find restaurant lookup calls only the site's own
 * server-side proxy (food-api/), which keeps the Google Places key private.
 */

import {
  buildLookupRequest,
  fetchLookup,
  formatCoordinates,
  loadRecentLookups,
  normalizeSearchText,
  parseCoordinates,
  rememberRecentLookup,
  resolveLookupEndpoint,
  saveRecentLookups,
  searchRecentLookups,
  searchRegisteredPlaces,
} from './food-lookup.mjs';

export const STORAGE_KEY = 'matheesan-food-editor-v1';

const STATUSES = new Set(['been', 'want']);

export const slugify = (text) =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

export const dedupeKey = (name, city) =>
  `${String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')}|${String(city ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')}`;

export const month = (raw) => {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})/.exec(String(raw).trim());
  if (!match) return null;
  const numeric = Number(match[2]);
  if (numeric < 1 || numeric > 12) return null;
  return `${match[1]}-${match[2]}`;
};

const normaliseLink = (raw) => {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    return new URL(text).href;
  } catch {
    return null;
  }
};

export const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });

export const uniquePlaceId = (base, usedIds) => {
  const clean = base || 'place';
  let candidate = clean;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${clean}-${suffix}`;
    suffix += 1;
  }
  return candidate;
};

export function normalizePlace(raw, fallbackId = 'place') {
  const name = String(raw?.name ?? '').trim();
  const city = String(raw?.city ?? '').trim();
  const status = STATUSES.has(raw?.status) ? raw.status : 'been';
  const source = String(raw?.source || 'manual').trim() || 'manual';
  const id = String(raw?.id ?? '').trim() || slugify(`${name} ${city}`) || fallbackId;
  const place = {
    id,
    name,
    city,
    area: String(raw?.area ?? '').trim() || null,
    cuisine: String(raw?.cuisine ?? '').trim() || null,
    status,
    firstVisit: month(raw?.firstVisit),
    lastVisit: month(raw?.lastVisit),
    note: String(raw?.note ?? '').trim() || null,
    link: normaliseLink(raw?.link),
    source,
    sample: Boolean(raw?.sample),
    address: String(raw?.address ?? '').trim() || null,
  };
  if (raw?.reviewRowId) place.reviewRowId = String(raw.reviewRowId);
  const googlePlaceId = String(raw?.googlePlaceId ?? raw?.placeId ?? '').trim();
  if (googlePlaceId) place.googlePlaceId = googlePlaceId;
  const rawLat = raw?.lat;
  const rawLon = raw?.lon;
  if (rawLat !== null && rawLat !== undefined && rawLat !== '' && rawLon !== null && rawLon !== undefined && rawLon !== '') {
    const lat = Number(rawLat);
    const lon = Number(rawLon);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      place.lat = lat;
      place.lon = lon;
    }
  }
  const lookupSource = String(raw?.lookupSource ?? '').trim();
  if (lookupSource) place.lookupSource = lookupSource;
  return place;
}

export function normalizePlaces(rawPlaces) {
  const used = new Set();
  return (Array.isArray(rawPlaces) ? rawPlaces : []).map((raw, index) => {
    const place = normalizePlace(raw, `place-${index + 1}`);
    place.id = uniquePlaceId(place.id, used);
    used.add(place.id);
    return place;
  });
}

const normalisePhotoCount = (raw) => {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 1;
};

const hashText = (text) => {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
};

const publicKind = (kind) => (kind === 'no-venue' || kind === 'geocode-failed' ? 'no-venue' : 'no-gps');

const normaliseReviewThumbs = (thumbs) =>
  (Array.isArray(thumbs) ? thumbs : [])
    .map((entry) => String(entry ?? '').trim())
    .filter((entry) => /^\/food-review\/[A-Za-z0-9._-]+$/.test(entry));

const normalisePlaceThumbs = (thumbs) =>
  (Array.isArray(thumbs) ? thumbs : [])
    .map((entry) => String(entry ?? '').trim())
    .filter((entry) => /^\/food-places\/[A-Za-z0-9._-]+$/.test(entry))
    .slice(0, 4);

/** Public place-feed entries only ever expose id/name/city/status/source/thumbs. */
export function normalizePlaceFeed(raw) {
  const used = new Set();
  return (Array.isArray(raw) ? raw : [])
    .map((entry, index) => {
      const id = String(entry?.id ?? '').trim() || `place-${index + 1}`;
      return {
        id,
        name: String(entry?.name ?? '').trim(),
        city: String(entry?.city ?? '').trim(),
        status: STATUSES.has(entry?.status) ? entry.status : 'been',
        source: String(entry?.source || 'manual').trim() || 'manual',
        thumbs: normalisePlaceThumbs(entry?.thumbs),
      };
    })
    .filter((entry) => {
      if (!entry.id || used.has(entry.id)) return false;
      used.add(entry.id);
      return true;
    });
}

/**
 * The public thumbnail filename ends in a short hash of the asset id (never the
 * asset id itself). The editor exports that token in discard.json assetIds, and
 * the importer computes the same token from each candidate asset.
 */
export const photoKeyFromThumb = (src) => {
  const match = /-([a-f0-9]{12})\.jpg$/.exec(String(src ?? ''));
  return match ? match[1] : null;
};

export function normalizeDiscard(raw) {
  const asList = (list) => (list instanceof Set ? [...list] : Array.isArray(list) ? list : []);
  const unique = (list) => [
    ...new Set(
      asList(list)
        .map((entry) => String(entry ?? '').trim())
        .filter(Boolean),
    ),
  ];
  return {
    assetIds: unique(raw?.assetIds),
    rows: unique(raw?.rows),
  };
}

export function parseDiscardJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ''));
  } catch {
    throw new Error('That discard file is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Discard file must be a JSON object with assetIds and rows arrays.');
  }
  if (!Array.isArray(parsed.assetIds) && !Array.isArray(parsed.rows)) {
    throw new Error('Discard file needs assetIds and/or rows arrays.');
  }
  return normalizeDiscard(parsed);
}

export const buildDiscardJson = (discard) => {
  const normalized = normalizeDiscard(discard);
  return {
    assetIds: [...normalized.assetIds].sort(),
    rows: [...normalized.rows].sort(),
  };
};

export const normalizeReviewRow = (raw, fallbackId = 'review') => {
  const kind = publicKind(String(raw?.kind ?? 'no-gps'));
  const date = String(raw?.date ?? '').trim();
  const photos = normalisePhotoCount(raw?.photos);
  const city = String(raw?.city ?? '').trim();
  const reason = String(raw?.reason ?? '').trim();
  const row = {
    id: String(raw?.id || fallbackId),
    kind,
    date,
    photos,
    city,
    reason,
    source: String(raw?.source || 'immich').trim() || 'immich',
    thumbs: normaliseReviewThumbs(raw?.thumbs),
    convertedPlaceId: raw?.convertedPlaceId ? String(raw.convertedPlaceId) : null,
  };
  const rawLat = raw?.lat;
  const rawLon = raw?.lon;
  if (rawLat !== null && rawLat !== undefined && rawLat !== '' && rawLon !== null && rawLon !== undefined && rawLon !== '') {
    const lat = Number(rawLat);
    const lon = Number(rawLon);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      row.lat = lat;
      row.lon = lon;
    }
  }
  return row;
};

export const normalizeReviewRows = (rawRows) => {
  const used = new Set();
  return (Array.isArray(rawRows) ? rawRows : []).map((raw, index) => {
    const row = normalizeReviewRow(raw, `review-${index + 1}`);
    const base = row.id;
    let id = base;
    let suffix = 2;
    while (used.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    row.id = id;
    used.add(id);
    return row;
  });
};

export const parseCsv = (text) => {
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

export function parseReviewCsv(text) {
  const grid = parseCsv(text);
  if (grid.length < 2) throw new Error('That CSV is empty or has no data rows.');
  const header = grid[0].map((cell) => String(cell).trim().toLowerCase());
  const indexOf = (name) => header.indexOf(name);
  if (indexOf('kind') === -1 || indexOf('date') === -1) {
    throw new Error('Review CSV needs a header row with kind and date (and ideally photos,city,lat,lon,reason).');
  }
  const value = (row, name) => {
    const index = indexOf(name);
    return index >= 0 ? String(row[index] ?? '').trim() : '';
  };

  const usedIds = new Set();
  const rows = [];
  for (let index = 1; index < grid.length; index += 1) {
    const gridRow = grid[index];
    const kind = publicKind(value(gridRow, 'kind'));
    const date = value(gridRow, 'date');
    if (!kind && !date) continue;
    const city = value(gridRow, 'city');
    const lat = value(gridRow, 'lat');
    const lon = value(gridRow, 'lon');
    const latNumber = lat === '' ? null : Number(lat);
    const lonNumber = lon === '' ? null : Number(lon);
    const hasCoords =
      Number.isFinite(latNumber) &&
      Number.isFinite(lonNumber) &&
      Math.abs(latNumber) <= 90 &&
      Math.abs(lonNumber) <= 180;
    const reason = value(gridRow, 'reason');
    const baseId = `review-${hashText([value(gridRow, 'kind'), date, city, lat, lon, reason].join('|'))}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    rows.push({
      id,
      kind,
      date,
      photos: normalisePhotoCount(value(gridRow, 'photos')),
      city,
      reason,
      source: 'immich',
      thumbs: [],
      convertedPlaceId: null,
      ...(hasCoords ? { lat: latNumber, lon: lonNumber } : {}),
    });
  }
  if (!rows.length) throw new Error('No review rows were found in that CSV.');
  return rows;
}

export function draftFromReviewRow(row) {
  const visitMonth = month(row?.date) ?? '';
  return {
    name: '',
    city: String(row?.city ?? '').trim(),
    area: '',
    cuisine: '',
    status: 'been',
    firstVisit: visitMonth,
    lastVisit: visitMonth,
    address: '',
    note: '',
    link: '',
    reviewRowId: row?.id || null,
  };
}

export function mergePlaceRecords(primary, incoming) {
  const first = normalizePlace(primary, primary?.id || 'place');
  const second = normalizePlace(incoming, incoming?.id || 'place');
  const merged = { ...first };

  for (const field of ['area', 'cuisine', 'address', 'note', 'link']) {
    if (!merged[field] && second[field]) merged[field] = second[field];
  }
  if (first.status !== 'been' && second.status === 'been') merged.status = 'been';

  const visits = [first.firstVisit, first.lastVisit, second.firstVisit, second.lastVisit].filter(Boolean).sort();
  merged.firstVisit = visits[0] ?? null;
  merged.lastVisit = visits[visits.length - 1] ?? null;

  if (first.source === 'immich' && second.source && second.source !== 'immich') merged.source = second.source;
  else if (!merged.source && second.source) merged.source = second.source;

  merged.sample = Boolean(first.sample && second.sample);
  if (!merged.reviewRowId && second.reviewRowId) merged.reviewRowId = second.reviewRowId;
  if (!merged.googlePlaceId && second.googlePlaceId) merged.googlePlaceId = second.googlePlaceId;
  if ((merged.lat === undefined || merged.lon === undefined) && second.lat !== undefined && second.lon !== undefined) {
    merged.lat = second.lat;
    merged.lon = second.lon;
  }
  if (!merged.lookupSource && second.lookupSource) merged.lookupSource = second.lookupSource;
  return merged;
}

export function mergeDuplicatePlaces(places) {
  const result = [];
  const byKey = new Map();
  const idMap = new Map();
  let mergedCount = 0;

  for (const raw of Array.isArray(places) ? places : []) {
    const place = normalizePlace(raw, raw?.id || 'place');
    const key = dedupeKey(place.name, place.city);
    if (byKey.has(key)) {
      const index = byKey.get(key);
      const merged = mergePlaceRecords(result[index], place);
      result[index] = merged;
      if (place.id && place.id !== merged.id) idMap.set(place.id, merged.id);
      mergedCount += 1;
    } else {
      byKey.set(key, result.length);
      result.push(place);
    }
  }
  return { places: result, mergedCount, idMap };
}

export const publicPlace = (place) => ({
  id: place.id,
  name: place.name,
  city: place.city,
  area: place.area ?? null,
  cuisine: place.cuisine ?? null,
  status: place.status === 'want' ? 'want' : 'been',
  firstVisit: month(place.firstVisit),
  lastVisit: month(place.lastVisit),
  note: place.note ?? null,
  link: normaliseLink(place.link),
  source: place.source || 'manual',
  sample: place.sample === true,
});

const sortPlacesForExport = (a, b) => {
  if (a.status !== b.status) return a.status === 'been' ? -1 : 1;
  if (a.status === 'been') {
    return (
      String(b.lastVisit ?? '').localeCompare(String(a.lastVisit ?? '')) ||
      String(a.city ?? '').localeCompare(String(b.city ?? '')) ||
      String(a.name ?? '').localeCompare(String(b.name ?? ''))
    );
  }
  return String(a.city ?? '').localeCompare(String(b.city ?? '')) || String(a.name ?? '').localeCompare(String(b.name ?? ''));
};

const csvCell = (value) => {
  const text = value == null ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function buildFoodJson(places, options = {}) {
  const updated = options.updated || new Date().toISOString().slice(0, 10);
  const generatedFrom = options.generatedFrom || 'editor';
  const sorted = [...(Array.isArray(places) ? places : [])]
    .map((place) => normalizePlace(place, place?.id || 'place'))
    .sort(sortPlacesForExport);
  return {
    schema: 1,
    updated,
    generatedFrom,
    places: sorted.map(publicPlace),
  };
}

const addressFor = (place) => place.address || [place.area, place.city].filter(Boolean).join(', ');

export function buildBeliCsv(places) {
  const header = ['name', 'address', 'city', 'first_visit', 'last_visit', 'status', 'note'];
  const sorted = [...(Array.isArray(places) ? places : [])]
    .map((place) => normalizePlace(place, place?.id || 'place'))
    .sort(sortPlacesForExport);
  const rows = sorted.map((place) => ({
    name: place.name,
    address: addressFor(place),
    city: place.city,
    first_visit: month(place.firstVisit) ?? '',
    last_visit: month(place.lastVisit) ?? '',
    status: place.status,
    note: place.note ?? '',
  }));
  return [header.join(','), ...rows.map((row) => header.map((key) => csvCell(row[key])).join(','))].join('\n') + '\n';
}

export function buildWantCsv(places) {
  const header = ['name', 'address'];
  const rows = [...(Array.isArray(places) ? places : [])]
    .map((place) => normalizePlace(place, place?.id || 'place'))
    .filter((place) => place.status === 'want')
    .sort((a, b) => String(a.city ?? '').localeCompare(String(b.city ?? '')) || String(a.name ?? '').localeCompare(String(b.name ?? '')))
    .map((place) => ({ name: place.name, address: addressFor(place) }));
  return [header.join(','), ...rows.map((row) => header.map((key) => csvCell(row[key])).join(','))].join('\n') + '\n';
}

/* ── Filtering + sorting (pure, shared by both tabs) ────────── */

export const withinDateRange = (value, from, to) => {
  if (!from && !to) return true;
  if (!value) return false;
  const text = String(value);
  const monthValue = text.slice(0, 7);
  if (from && monthValue < String(from).slice(0, 7)) return false;
  if (to && monthValue > String(to).slice(0, 7)) return false;
  // Rows carry exact days while places only carry YYYY-MM: apply day bounds when
  // both sides have a day, and fall back to the month comparison otherwise.
  if (from && String(from).length >= 10 && text.length >= 10 && text.slice(0, 10) < String(from).slice(0, 10)) {
    return false;
  }
  if (to && String(to).length >= 10 && text.length >= 10 && text.slice(0, 10) > String(to).slice(0, 10)) {
    return false;
  }
  return true;
};

const matchesCityFilter = (city, filterCity) => {
  if (!filterCity || filterCity === 'all') return true;
  if (filterCity === '__none__') return !String(city ?? '').trim();
  return String(city ?? '').trim() === filterCity;
};

const matchesSourceFilter = (source, filterSource) => {
  if (!filterSource || filterSource === 'all') return true;
  return String(source || 'manual') === filterSource;
};

const containsSearch = (haystack, needle) => {
  const query = String(needle ?? '').trim().toLowerCase();
  if (!query) return true;
  return String(haystack ?? '').toLowerCase().includes(query);
};

export function sortItems(items, sort) {
  const list = [...(Array.isArray(items) ? items : [])];
  const dateOf = (item) => String(item.date ?? '');
  const nameOf = (item) => String(item.name ?? '');
  const photosOf = (item) => Number(item.photos) || 0;
  const byDateDesc = (a, b) => dateOf(b).localeCompare(dateOf(a)) || nameOf(a).localeCompare(nameOf(b)) || String(a.id).localeCompare(String(b.id));
  const byDateAsc = (a, b) => dateOf(a).localeCompare(dateOf(b)) || nameOf(a).localeCompare(nameOf(b)) || String(a.id).localeCompare(String(b.id));
  const byName = (dir) => (a, b) =>
    dir * nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: 'base' }) ||
    dateOf(b).localeCompare(dateOf(a)) ||
    String(a.id).localeCompare(String(b.id));
  const byPhotos = (dir) => (a, b) => dir * (photosOf(a) - photosOf(b)) || byDateDesc(a, b);
  switch (sort) {
    case 'date-asc':
      return list.sort(byDateAsc);
    case 'name-asc':
      return list.sort(byName(1));
    case 'name-desc':
      return list.sort(byName(-1));
    case 'photos-desc':
      return list.sort(byPhotos(-1));
    case 'photos-asc':
      return list.sort(byPhotos(1));
    case 'date-desc':
    default:
      return list.sort(byDateDesc);
  }
}

export function filterReviewItems(rows, filters) {
  const f = filters || {};
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (f.kind && f.kind !== 'all' && f.kind !== row.kind) return false;
    if (!matchesCityFilter(row.city, f.city)) return false;
    if (!matchesSourceFilter(row.source || 'immich', f.source)) return false;
    if (!withinDateRange(row.date, f.dateFrom, f.dateTo)) return false;
    return containsSearch(
      [row.city, row.date, row.kind === 'no-venue' ? 'no venue' : 'no gps', row.source || 'immich', row.reason, row.id].join(' '),
      f.search,
    );
  });
}

export function filterPlaceItems(places, filters) {
  const f = filters || {};
  return (Array.isArray(places) ? places : []).filter((place) => {
    if (f.kind && f.kind !== 'all' && f.kind !== 'classified') return false;
    if (!matchesCityFilter(place.city, f.city)) return false;
    if (!matchesSourceFilter(place.source, f.source)) return false;
    if (f.status && f.status !== 'all' && place.status !== f.status) return false;
    if (!withinDateRange(place.lastVisit || place.firstVisit, f.dateFrom, f.dateTo)) return false;
    return containsSearch(
      [place.name, place.city, place.area, place.cuisine, place.note, place.source, place.status, place.lastVisit, place.firstVisit].join(' '),
      f.search,
    );
  });
}

export function initFoodEditor(baseData, baseReviewData = [], basePlacesData = [], options = {}) {
  const $ = (id) => document.getElementById(id);
  const getStorage = () => {
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  };
  const readLookupEndpoint = () => {
    if (typeof options.lookupEndpoint === 'string') return options.lookupEndpoint;
    try {
      const node = $('site-food-lookup-data');
      if (!node) return '';
      return JSON.parse(node.textContent || '{}')?.endpoint || '';
    } catch {
      return '';
    }
  };
  const lookupEndpoint = resolveLookupEndpoint(
    readLookupEndpoint(),
    typeof window !== 'undefined' ? window.location : null,
  );
  const lookupFetch = options.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  const basePlaces = normalizePlaces(baseData?.places ?? []);
  const rawBaseReview = Array.isArray(baseReviewData) ? baseReviewData : (baseReviewData?.rows ?? []);
  const baseReviewRows = normalizeReviewRows(rawBaseReview);
  const placeFeed = normalizePlaceFeed(Array.isArray(basePlacesData) ? basePlacesData : (basePlacesData?.places ?? []));
  const placeThumbsById = new Map(placeFeed.map((entry) => [entry.id, entry.thumbs]));
  const state = {
    places: [],
    reviewRows: [],
    reviewFileName: '',
    reviewSource: 'preloaded',
    generatedFrom: baseData?.generatedFrom || 'immich',
    editingId: null,
    draftReviewRowId: null,
    lookupPick: null,
    draftCoords: null,
    tab: 'unresolved',
    selected: new Set(),
    lastSelectedKey: null,
    discard: { assetIds: new Set(), rows: new Set() },
    recentLookups: loadRecentLookups(getStorage()),
    lookup: {
      loading: false,
      error: false,
      status: '',
      notice: '',
      source: '',
      cached: false,
      results: [],
      displayed: [],
      requestSeq: 0,
      debounceId: null,
    },
    filters: {
      search: '',
      kind: 'all',
      city: 'all',
      source: 'all',
      status: 'all',
      dateFrom: '',
      dateTo: '',
      sort: 'date-desc',
    },
    lightbox: null,
  };

  const reviewKey = (id) => `review:${id}`;
  const placeKey = (id) => `place:${id}`;

  const setStatus = (message, isError = false) => {
    const node = $('editor-status');
    if (!node) return;
    node.textContent = message;
    node.classList.toggle('is-error', Boolean(isError));
  };

  const setFormStatus = (message, isError = false) => {
    const node = $('form-status');
    if (!node) return;
    node.textContent = message;
    node.classList.toggle('is-error', Boolean(isError));
  };

  const saveState = () => {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          version: 3,
          places: state.places,
          reviewRows: state.reviewRows,
          reviewFileName: state.reviewFileName,
          reviewSource: state.reviewSource,
          generatedFrom: state.generatedFrom,
          discard: {
            assetIds: [...state.discard.assetIds],
            rows: [...state.discard.rows],
          },
          savedAt: new Date().toISOString(),
        }),
      );
    } catch {
      setStatus('Could not write to localStorage; edits are only in memory for this session.', true);
    }
  };

  const loadState = () => {
    let saved = null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch {
      saved = null;
    }
    if (saved && Array.isArray(saved.places)) {
      state.places = normalizePlaces(saved.places);
      const savedReview = normalizeReviewRows(Array.isArray(saved.reviewRows) ? saved.reviewRows : []);
      state.generatedFrom = saved.generatedFrom || state.generatedFrom;
      state.reviewSource = saved.reviewSource === 'csv' ? 'csv' : 'preloaded';
      if (state.reviewSource === 'csv') {
        state.reviewRows = savedReview;
        state.reviewFileName = typeof saved.reviewFileName === 'string' ? saved.reviewFileName : '';
      } else {
        // Keep edits/conversions from this browser, refresh metadata and thumbs from
        // the embedded public feed, and add any newly published unresolved rows.
        const baseById = new Map(baseReviewRows.map((row) => [row.id, row]));
        const seen = new Set();
        const merged = [];
        for (const row of savedReview) {
          const base = baseById.get(row.id);
          merged.push(base ? { ...base, convertedPlaceId: row.convertedPlaceId, source: row.source || base.source } : row);
          seen.add(row.id);
        }
        for (const base of baseReviewRows) {
          if (!seen.has(base.id)) merged.push({ ...base });
        }
        state.reviewRows = merged;
        state.reviewFileName = '';
      }
      const savedDiscard = normalizeDiscard(saved.discard);
      state.discard = {
        assetIds: new Set(savedDiscard.assetIds),
        rows: new Set(savedDiscard.rows),
      };
    } else {
      state.places = normalizePlaces(basePlaces);
      state.reviewRows = baseReviewRows.map((row) => ({ ...row }));
      state.reviewSource = 'preloaded';
    }

    // A saved place keeps its source review row resolved even if the flag was lost.
    const placeIds = new Set(state.places.map((place) => place.id));
    for (const place of state.places) {
      if (!place.reviewRowId || !placeIds.has(place.id)) continue;
      const row = state.reviewRows.find((entry) => entry.id === place.reviewRowId);
      if (row && !row.convertedPlaceId) row.convertedPlaceId = place.id;
    }
  };

  const markReviewConverted = (reviewRowId, placeId) => {
    if (!reviewRowId) return;
    const row = state.reviewRows.find((entry) => entry.id === reviewRowId);
    if (row) row.convertedPlaceId = placeId;
  };

  const isDiscardedRow = (id) => state.discard.rows.has(String(id));
  const isPhotoDiscarded = (src) => {
    const key = photoKeyFromThumb(src);
    return Boolean(key && state.discard.assetIds.has(key));
  };
  const discardCount = () => state.discard.rows.size + state.discard.assetIds.size;

  const placeThumbs = (place) => placeThumbsById.get(place.id) || [];
  const activeThumbs = (place) => placeThumbs(place).filter((src) => !isPhotoDiscarded(src));
  const discardedThumbs = (place) => placeThumbs(place).filter(isPhotoDiscarded);

  const unresolvedRows = () => {
    const placeIds = new Set(state.places.map((place) => place.id));
    return state.reviewRows.filter(
      (row) => !(row.convertedPlaceId && placeIds.has(row.convertedPlaceId)) && !isDiscardedRow(row.id),
    );
  };

  const activePlaces = () => state.places.filter((place) => !isDiscardedRow(place.id));
  const discardedReviewRows = () => state.reviewRows.filter((row) => isDiscardedRow(row.id));

  const filteredReviewRows = () =>
    sortItems(
      filterReviewItems(unresolvedRows(), state.filters).map((row) => ({
        ...row,
        date: row.date,
        name: row.city || row.reason || row.id,
        photos: row.photos,
      })),
      state.filters.sort,
    );

  const filteredPlaces = () =>
    sortItems(
      filterPlaceItems(activePlaces(), state.filters).map((place) => ({
        ...place,
        date: place.lastVisit || place.firstVisit || '',
        name: place.name,
        photos: activeThumbs(place).length,
      })),
      state.filters.sort,
    );

  const sortDiscardedItems = (items) => {
    const adapted = items.map((item) => {
      if (item.type === 'row') {
        return { ...item, date: item.row.date, name: item.row.city || item.row.reason || item.row.id, photos: item.row.photos };
      }
      if (item.type === 'place') {
        return {
          ...item,
          date: item.place.lastVisit || item.place.firstVisit || '',
          name: item.place.name,
          photos: item.discardedThumbs.length || activeThumbs(item.place).length,
        };
      }
      return { ...item, date: '', name: '', photos: 0 };
    });
    return sortItems(adapted, state.filters.sort);
  };

  const matchDiscardedRow = (row) => {
    const f = state.filters;
    if (f.kind && f.kind !== 'all' && f.kind !== row.kind) return false;
    if (!matchesCityFilter(row.city, f.city)) return false;
    if (!matchesSourceFilter(row.source || 'immich', f.source)) return false;
    if (!withinDateRange(row.date, f.dateFrom, f.dateTo)) return false;
    return containsSearch([row.city, row.date, row.kind === 'no-venue' ? 'no venue' : 'no gps', row.reason, row.id].join(' '), f.search);
  };

  const matchDiscardedPlace = (place, discardedPhotoList) => {
    const f = state.filters;
    if (f.kind && f.kind !== 'all' && f.kind !== 'classified') return false;
    if (!matchesCityFilter(place.city, f.city)) return false;
    if (!matchesSourceFilter(place.source, f.source)) return false;
    if (f.status && f.status !== 'all' && place.status !== f.status) return false;
    if (!withinDateRange(place.lastVisit || place.firstVisit, f.dateFrom, f.dateTo)) return false;
    return (
      containsSearch(
        [place.name, place.city, place.area, place.cuisine, place.note, place.source, place.status].join(' '),
        f.search,
      ) || (discardedPhotoList.length > 0 && containsSearch(place.name, f.search))
    );
  };

  const discardedItems = () => {
    const items = [];
    for (const row of discardedReviewRows()) {
      if (matchDiscardedRow(row)) items.push({ type: 'row', id: row.id, key: reviewKey(row.id), row });
    }
    for (const place of state.places) {
      const rowDiscarded = isDiscardedRow(place.id);
      const thumbs = discardedThumbs(place);
      if (!rowDiscarded && !thumbs.length) continue;
      if (!matchDiscardedPlace(place, thumbs)) continue;
      items.push({ type: 'place', id: place.id, key: placeKey(place.id), place, rowDiscarded, discardedThumbs: thumbs });
    }
    return sortDiscardedItems(items);
  };

  const knownPhotoKeys = () => {
    const keys = new Set();
    for (const place of state.places) {
      for (const src of placeThumbs(place)) {
        const key = photoKeyFromThumb(src);
        if (key) keys.add(key);
      }
    }
    return keys;
  };

  const unknownDiscards = () => {
    const knownRows = new Set(state.reviewRows.map((row) => row.id));
    for (const place of state.places) knownRows.add(place.id);
    const keys = knownPhotoKeys();
    return {
      assetIds: [...state.discard.assetIds].filter((id) => !keys.has(id)).sort(),
      rows: [...state.discard.rows].filter((id) => !knownRows.has(id)).sort(),
    };
  };

  const visitLabel = (place) => {
    if (!place.firstVisit && !place.lastVisit) return '';
    if (!place.firstVisit) return `last ${place.lastVisit}`;
    if (!place.lastVisit || place.firstVisit === place.lastVisit) return place.firstVisit;
    return `${place.firstVisit} – ${place.lastVisit}`;
  };

  const renderStats = () => {
    const node = $('editor-stats');
    const active = activePlaces();
    const filled = active.length;
    const unresolved = unresolvedRows().length;
    const discarded = discardCount();
    const been = active.filter((place) => place.status === 'been').length;
    const want = active.filter((place) => place.status === 'want').length;
    if (node) {
      node.innerHTML = `
        <span class="stat" data-stat="unresolved"><strong>${unresolved}</strong> unresolved</span>
        <span class="stat" data-stat="filled"><strong>${filled}</strong> filled</span>
        <span class="stat" data-stat="discarded"><strong>${discarded}</strong> discarded</span>
        <span class="stat" data-stat="been"><strong>${been}</strong> been</span>
        <span class="stat" data-stat="want"><strong>${want}</strong> want</span>
      `;
    }
    const progress = $('editor-progress');
    if (progress) {
      const total = filled + unresolved;
      const percent = total ? Math.round((filled / total) * 100) : 0;
      progress.innerHTML = `
        <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${filled}" aria-label="${filled} of ${total} items filled">
          <span class="progress-fill" style="width: ${percent}%"></span>
        </div>
        <p class="progress-label mono">${filled} filled / ${total} total · ${unresolved} unresolved · ${discarded} discarded</p>
      `;
    }
  };

  const renderTabs = () => {
    const counts = {
      unresolved: unresolvedRows().length,
      classified: activePlaces().length,
      discarded: discardCount(),
    };
    for (const tab of ['unresolved', 'classified', 'discarded']) {
      const button = $(`tab-${tab}`);
      const count = $(`tab-count-${tab}`);
      if (count) count.textContent = String(counts[tab]);
      if (button) {
        const active = state.tab === tab;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
      }
    }
    const views = [
      ['unresolved', $('unresolved-view')],
      ['classified', $('places-panel')],
      ['discarded', $('discarded-view')],
    ];
    for (const [name, node] of views) {
      if (node) node.hidden = state.tab !== name;
    }
  };

  const renderCityOptions = () => {
    const cities = new Set();
    for (const row of state.reviewRows) {
      if (row.city) cities.add(String(row.city).trim());
    }
    for (const place of state.places) {
      if (place.city) cities.add(String(place.city).trim());
    }
    const sorted = [...cities].filter(Boolean).sort((a, b) => a.localeCompare(b));
    const select = $('filter-city');
    if (select) {
      const current = state.filters.city || 'all';
      const options = [
        '<option value="all">all cities</option>',
        '<option value="__none__">(no city)</option>',
        ...sorted.map((city) => `<option value="${escapeHtml(city)}">${escapeHtml(city)}</option>`),
      ];
      if (current !== 'all' && current !== '__none__' && !sorted.includes(current)) {
        options.push(`<option value="${escapeHtml(current)}">${escapeHtml(current)}</option>`);
      }
      select.innerHTML = options.join('');
      select.value = current === 'all' || current === '__none__' || sorted.includes(current) ? current : 'all';
      if (select.value !== current) state.filters.city = select.value;
    }
    const datalist = $('city-options');
    if (datalist) {
      datalist.innerHTML = sorted.map((city) => `<option value="${escapeHtml(city)}"></option>`).join('');
    }
    const lookupDatalist = $('lookup-city-options');
    if (lookupDatalist) {
      lookupDatalist.innerHTML = sorted.map((city) => `<option value="${escapeHtml(city)}"></option>`).join('');
    }
  };

  const checkboxHtml = (key, label) => {
    const selected = state.selected.has(key);
    return `<label class="card-select"><input type="checkbox" data-select-key="${escapeHtml(key)}" ${selected ? 'checked' : ''} /><span class="sr-only">${escapeHtml(label)}</span></label>`;
  };

  const renderReviewThumbs = (row) => {
    const thumbs = row.thumbs.slice(0, 4);
    if (!thumbs.length) return '<div class="review-thumbs is-empty"><span class="mono">no thumbnail</span></div>';
    const caption = [row.date || 'undated', row.city || 'city unknown', `${row.photos} photo${row.photos === 1 ? '' : 's'}`].join(' · ');
    return `<div class="review-thumbs thumb-strip">${thumbs
      .map(
        (src, index) =>
          `<button type="button" class="thumb-open" data-action="open-lightbox" data-thumb-index="${index}" data-src="${escapeHtml(src)}" data-caption="${escapeHtml(caption)}" aria-label="Open photo ${index + 1} from ${escapeHtml(row.date || 'unknown date')}"><img src="${escapeHtml(src)}" alt="Food photo from ${escapeHtml(row.date || 'unknown date')}, ${index + 1}" loading="lazy" decoding="async" /></button>`,
      )
      .join('')}</div>`;
  };

  const renderPlaceThumbs = (place) => {
    const all = placeThumbs(place);
    const active = all.filter((src) => !isPhotoDiscarded(src));
    const discarded = all.filter(isPhotoDiscarded);
    if (!active.length) {
      const label = all.length && discarded.length ? 'all photos marked garbage' : 'no thumbnail';
      return `<div class="review-thumbs is-empty"><span class="mono">${label}</span></div>`;
    }
    const caption = [place.name, place.city, `${active.length} photo${active.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
    return `<div class="review-thumbs thumb-strip">${active
      .map((src, index) => {
        const key = photoKeyFromThumb(src);
        return `<div class="thumb-item"><button type="button" class="thumb-open" data-action="open-lightbox" data-thumb-index="${index}" data-src="${escapeHtml(src)}" data-caption="${escapeHtml(caption)}" aria-label="Open photo ${index + 1} of ${escapeHtml(place.name)}"><img src="${escapeHtml(src)}" alt="Food photo from ${escapeHtml(place.name)}" loading="lazy" decoding="async" /></button>${
          key
            ? `<button type="button" class="thumb-discard" data-action="discard-photo" data-photo-key="${escapeHtml(key)}" data-place-id="${escapeHtml(place.id)}" aria-label="Mark photo as garbage" title="Mark photo as garbage">×</button>`
            : ''
        }</div>`;
      })
      .join('')}</div>`;
  };

  const renderReviewCard = (row) => {
    const kindLabel = row.kind === 'no-venue' ? 'no venue' : 'no GPS';
    const kindClass = row.kind === 'no-venue' ? 'venue' : 'gps';
    const cityLabel = row.city ? `near ${row.city}` : 'city unknown — fill it in';
    const photoLabel = `${row.photos} photo${row.photos === 1 ? '' : 's'}`;
    const key = reviewKey(row.id);
    const source = row.source || 'immich';
    return `
      <article class="review-card card" tabindex="0" data-card-key="${escapeHtml(key)}" data-card-type="review" data-card-id="${escapeHtml(row.id)}" data-review-id="${escapeHtml(row.id)}" data-kind="${escapeHtml(row.kind)}" data-city="${escapeHtml(row.city || '')}" data-source="${escapeHtml(source)}" data-date="${escapeHtml(row.date || '')}" data-photos="${row.photos}">
        <div class="card-select-row">
          ${checkboxHtml(key, `select unresolved item ${row.date || row.id}`)}
          <span class="badge badge-source">${escapeHtml(source)}</span>
          <button type="button" class="btn-ghost btn-small danger card-quick" data-action="discard-review" data-review-id="${escapeHtml(row.id)}" title="Discard as garbage (X)">×</button>
        </div>
        ${renderReviewThumbs(row)}
        <div class="review-card-body">
          <div class="review-card-top">
            <span class="badge badge-kind badge-kind-${kindClass}">${escapeHtml(kindLabel)}</span>
            <span class="review-photos mono">${escapeHtml(photoLabel)}</span>
          </div>
          <p class="review-date mono">${escapeHtml(row.date || 'date unknown')}</p>
          <p class="review-city">${escapeHtml(cityLabel)}</p>
          ${row.reason ? `<p class="review-reason">${escapeHtml(row.reason)}</p>` : ''}
          <div class="review-actions">
            <button type="button" class="btn-primary btn-small" data-action="use-review" data-review-id="${escapeHtml(row.id)}">add place</button>
            <button type="button" class="btn-ghost btn-small" data-action="find-review" data-review-id="${escapeHtml(row.id)}">find restaurant</button>
            <button type="button" class="btn-ghost btn-small danger" data-action="discard-review" data-review-id="${escapeHtml(row.id)}" title="Discard as garbage (X)">discard</button>
          </div>
        </div>
      </article>`;
  };

  const renderPlaceCard = (place) => {
    const meta = [place.area, place.city].filter(Boolean).join(' · ');
    const visits = visitLabel(place);
    const active = activeThumbs(place);
    const discardedCount = placeThumbs(place).length - active.length;
    const key = placeKey(place.id);
    const photoLabel = `${active.length} photo${active.length === 1 ? '' : 's'}${discardedCount ? ` · ${discardedCount} discarded` : ''}`;
    return `
      <article class="place-card card review-card" tabindex="0" data-card-key="${escapeHtml(key)}" data-card-type="place" data-card-id="${escapeHtml(place.id)}" data-place-id="${escapeHtml(place.id)}" data-city="${escapeHtml(place.city || '')}" data-source="${escapeHtml(place.source || 'manual')}" data-status="${escapeHtml(place.status)}" data-date="${escapeHtml(place.lastVisit || place.firstVisit || '')}" data-photos="${active.length}">
        <div class="card-select-row">
          ${checkboxHtml(key, `select ${place.name || place.id}`)}
          <span class="badge badge-kind badge-kind-classified">classified</span>
          <span class="badge badge-source">${escapeHtml(place.source || 'manual')}</span>
          <button type="button" class="btn-ghost btn-small danger card-quick" data-action="discard-place" data-id="${escapeHtml(place.id)}" title="Discard as garbage (X)">×</button>
        </div>
        ${renderPlaceThumbs(place)}
        <div class="review-card-body">
          <div class="review-card-top">
            <span class="badge badge-${escapeHtml(place.status)}">${escapeHtml(place.status)}</span>
            <span class="review-photos mono">${escapeHtml(photoLabel)}</span>
          </div>
          <h3>${escapeHtml(place.name || '(unnamed)')}</h3>
          ${meta ? `<p class="place-meta mono">${escapeHtml(meta)}</p>` : ''}
          ${visits ? `<p class="place-when mono">${escapeHtml(visits)}</p>` : ''}
          ${place.cuisine ? `<p class="place-detail">${escapeHtml(place.cuisine)}</p>` : ''}
          ${place.note ? `<p class="place-note">${escapeHtml(place.note)}</p>` : ''}
          <div class="place-actions">
            <button type="button" class="btn-ghost btn-small" data-action="edit" data-id="${escapeHtml(place.id)}">edit</button>
            <button type="button" class="btn-ghost btn-small danger" data-action="delete" data-id="${escapeHtml(place.id)}">delete</button>
            <button type="button" class="btn-ghost btn-small danger" data-action="discard-place" data-id="${escapeHtml(place.id)}">discard</button>
          </div>
        </div>
      </article>`;
  };

  const renderDiscardedThumbs = (place, thumbs) => {
    if (!thumbs.length) return '';
    const caption = [place.name, place.city].filter(Boolean).join(' · ');
    return `<div class="review-thumbs thumb-strip discarded-strip">${thumbs
      .map((src, index) => {
        const key = photoKeyFromThumb(src);
        return `<div class="thumb-item is-discarded"><button type="button" class="thumb-open" data-action="open-lightbox" data-thumb-index="${index}" data-src="${escapeHtml(src)}" data-caption="${escapeHtml(caption || 'discarded photo')}" aria-label="Open discarded photo ${index + 1}"><img src="${escapeHtml(src)}" alt="Discarded food photo" loading="lazy" decoding="async" /></button>${
          key
            ? `<button type="button" class="btn-ghost btn-small" data-action="restore-photo" data-photo-key="${escapeHtml(key)}">restore</button>`
            : ''
        }</div>`;
      })
      .join('')}</div>`;
  };

  const renderDiscardedCard = (item) => {
    if (item.type === 'row') {
      const row = item.row;
      const kindLabel = row.kind === 'no-venue' ? 'no venue' : 'no GPS';
      const kindClass = row.kind === 'no-venue' ? 'venue' : 'gps';
      const key = reviewKey(row.id);
      return `
        <article class="review-card card is-discarded-card" data-card-key="${escapeHtml(key)}" data-card-type="review-discarded" data-card-id="${escapeHtml(row.id)}" data-review-id="${escapeHtml(row.id)}" data-kind="${escapeHtml(row.kind)}" data-city="${escapeHtml(row.city || '')}" data-source="${escapeHtml(row.source || 'immich')}" data-date="${escapeHtml(row.date || '')}" data-photos="${row.photos}">
          <div class="card-select-row">
            ${checkboxHtml(key, `select discarded unresolved item ${row.date || row.id}`)}
            <span class="badge badge-kind badge-kind-${kindClass}">${escapeHtml(kindLabel)}</span>
            <span class="badge badge-source">${escapeHtml(row.source || 'immich')}</span>
            <button type="button" class="btn-ghost btn-small card-quick" data-action="restore-review" data-review-id="${escapeHtml(row.id)}" title="Restore">↺</button>
          </div>
          ${renderReviewThumbs(row)}
          <div class="review-card-body">
            <div class="review-card-top">
              <span class="badge badge-discarded">discarded</span>
              <span class="review-photos mono">${row.photos} photo${row.photos === 1 ? '' : 's'}</span>
            </div>
            <p class="review-date mono">${escapeHtml(row.date || 'date unknown')}</p>
            <p class="review-city">${escapeHtml(row.city ? `near ${row.city}` : 'city unknown')}</p>
            ${row.reason ? `<p class="review-reason">${escapeHtml(row.reason)}</p>` : ''}
            <div class="review-actions">
              <button type="button" class="btn-ghost btn-small" data-action="restore-review" data-review-id="${escapeHtml(row.id)}">restore</button>
            </div>
          </div>
        </article>`;
    }
    const place = item.place;
    const meta = [place.area, place.city].filter(Boolean).join(' · ');
    return `
      <article class="place-card card review-card is-discarded-card" data-card-key="${escapeHtml(placeKey(place.id))}" data-card-type="place-discarded" data-card-id="${escapeHtml(place.id)}" data-place-id="${escapeHtml(place.id)}" data-city="${escapeHtml(place.city || '')}" data-source="${escapeHtml(place.source || 'manual')}" data-status="${escapeHtml(place.status)}" data-date="${escapeHtml(place.lastVisit || place.firstVisit || '')}" data-photos="${item.discardedThumbs.length || activeThumbs(place).length}">
        <div class="card-select-row">
          ${item.rowDiscarded ? checkboxHtml(placeKey(place.id), `select discarded ${place.name || place.id}`) : '<span class="card-select-spacer"></span>'}
          <span class="badge badge-kind badge-kind-classified">classified</span>
          <span class="badge badge-discarded">discarded</span>
          ${item.rowDiscarded ? `<button type="button" class="btn-ghost btn-small card-quick" data-action="restore-place" data-id="${escapeHtml(place.id)}" title="Restore">↺</button>` : ''}
        </div>
        ${renderDiscardedThumbs(place, item.discardedThumbs)}
        ${!item.discardedThumbs.length && item.rowDiscarded ? renderPlaceThumbs(place) : ''}
        <div class="review-card-body">
          <div class="review-card-top">
            <span class="badge badge-${escapeHtml(place.status)}">${escapeHtml(place.status)}</span>
            <span class="review-photos mono">${item.discardedThumbs.length ? `${item.discardedThumbs.length} discarded photo${item.discardedThumbs.length === 1 ? '' : 's'}` : 'discarded place'}</span>
          </div>
          <h3>${escapeHtml(place.name || '(unnamed)')}</h3>
          ${meta ? `<p class="place-meta mono">${escapeHtml(meta)}</p>` : ''}
          ${item.rowDiscarded ? `<p class="review-reason">This place is excluded from exports and future imports until restored.</p>` : '<p class="review-reason">These photos are marked as garbage; the place itself is still classified.</p>'}
          <div class="place-actions">
            ${item.rowDiscarded ? `<button type="button" class="btn-ghost btn-small" data-action="restore-place" data-id="${escapeHtml(place.id)}">restore place</button>` : ''}
          </div>
        </div>
      </article>`;
  };

  const renderUnknownDiscardCard = () => {
    const unknown = unknownDiscards();
    if (!unknown.assetIds.length && !unknown.rows.length) return '';
    const rowsHtml = unknown.rows
      .map(
        (id) =>
          `<li><span class="mono">${escapeHtml(id)}</span> <button type="button" class="btn-ghost btn-small" data-action="restore-row-id" data-row-id="${escapeHtml(id)}">restore</button></li>`,
      )
      .join('');
    const assetsHtml = unknown.assetIds
      .map(
        (id) =>
          `<li><span class="mono">${escapeHtml(id)}</span> <button type="button" class="btn-ghost btn-small" data-action="restore-asset-id" data-asset-id="${escapeHtml(id)}">restore</button></li>`,
      )
      .join('');
    return `
      <article class="review-card token-card">
        <div class="review-card-body">
          <div class="review-card-top">
            <span class="badge badge-discarded">imported discard</span>
          </div>
          <p class="panel-help">These discard entries do not match an item currently loaded in this browser (for example, asset IDs from an earlier preload or a private discard file). They are kept in <code>discard.json</code> until restored.</p>
          ${unknown.rows.length ? `<h4 class="mono">rows (${unknown.rows.length})</h4><ul class="token-list">${rowsHtml}</ul>` : ''}
          ${unknown.assetIds.length ? `<h4 class="mono">asset / photo ids (${unknown.assetIds.length})</h4><ul class="token-list">${assetsHtml}</ul>` : ''}
        </div>
      </article>`;
  };

  const renderReview = () => {
    const node = $('review-list');
    const rows = filteredReviewRows();
    const totalUnresolved = unresolvedRows().length;
    const allRows = state.reviewRows.length;
    const converted = state.reviewRows.filter(
      (row) => row.convertedPlaceId && state.places.some((place) => place.id === row.convertedPlaceId),
    ).length;
    const info = $('review-file-info');
    if (info) {
      const sourceLabel =
        state.reviewSource === 'csv'
          ? `private CSV${state.reviewFileName ? ` (${state.reviewFileName})` : ''}`
          : 'public food-review.json';
      info.textContent = allRows
        ? `${rows.length} shown of ${totalUnresolved} unresolved · ${converted} resolved · ${discardCount()} discarded · source: ${sourceLabel}`
        : 'No unresolved items loaded.';
    }
    if (!node) return;
    if (!totalUnresolved) {
      node.innerHTML =
        '<p class="editor-empty">No unresolved items left. Add another place manually below, click <strong>restore preloaded</strong> to bring the original list back, or check the <strong>Discarded</strong> view.</p>';
      return;
    }
    if (!rows.length) {
      node.innerHTML =
        '<p class="editor-empty">No unresolved items match these filters. <button type="button" class="btn-ghost btn-small" data-action="reset-filters">reset filters</button></p>';
      return;
    }
    node.innerHTML = rows.map((row) => renderReviewCard(row)).join('');
  };

  const renderPlaces = () => {
    const node = $('places-list');
    if (!node) return;
    const places = filteredPlaces();
    if (!activePlaces().length) {
      node.innerHTML =
        '<p class="editor-empty">No places yet. Use a card in the Unresolved tab to add one, or click <strong>reset to site data</strong> / <strong>reset to new place</strong> to add a place manually.</p>';
      return;
    }
    if (!places.length) {
      node.innerHTML =
        '<p class="editor-empty">No classified places match these filters. <button type="button" class="btn-ghost btn-small" data-action="reset-filters">reset filters</button></p>';
      return;
    }
    node.innerHTML = places.map((place) => renderPlaceCard(place)).join('');
  };

  const renderDiscarded = () => {
    const node = $('discarded-list');
    if (!node) return;
    const items = discardedItems();
    const unknownCard = renderUnknownDiscardCard();
    if (!items.length && !unknownCard) {
      node.innerHTML =
        '<p class="editor-empty">Nothing discarded yet. Use the × button or select cards and choose <strong>discard (garbage)</strong> to hide garbage here.</p>';
      return;
    }
    node.innerHTML = items.map((item) => renderDiscardedCard(item)).join('') + unknownCard;
  };

  /* ── Restaurant lookup (server-side proxy + local suggestions) ── */

  const lookupSourceLabel = (source) => {
    switch (source) {
      case 'google':
      case 'google-places':
        return 'Google Places';
      case 'osm':
        return 'OpenStreetMap';
      case 'list':
        return 'your list';
      case 'recent':
        return 'recent';
      default:
        return source ? String(source) : 'lookup';
    }
  };

  const lookupResultKey = (result) =>
    result?.placeId
      ? `id:${result.placeId}`
      : `n:${normalizeSearchText(result?.name)}|${normalizeSearchText(result?.city)}|${normalizeSearchText(result?.address)}`;

  const isPickedLookupResult = (result) => {
    const pick = state.lookupPick;
    if (!pick || !result) return false;
    if (pick.googlePlaceId && result.placeId && pick.googlePlaceId === result.placeId) return true;
    if (pick.lat !== null && pick.lon !== null && result.lat !== null && result.lon !== null) {
      return Math.abs(pick.lat - result.lat) < 1e-6 && Math.abs(pick.lon - result.lon) < 1e-6;
    }
    return false;
  };

  const cancelLookupDebounce = () => {
    if (state.lookup.debounceId) {
      clearTimeout(state.lookup.debounceId);
      state.lookup.debounceId = null;
    }
  };

  const renderLookupContext = () => {
    const node = $('lookup-context');
    if (!node) return;
    const bits = [];
    if (state.editingId) {
      const place = state.places.find((entry) => entry.id === state.editingId);
      if (place?.name) bits.push(`editing ${place.name}`);
    } else if (state.draftReviewRowId) {
      const row = state.reviewRows.find((entry) => entry.id === state.draftReviewRowId);
      if (row) bits.push(`card ${row.date || row.id}`);
    }
    if (state.draftCoords) bits.push('private card pin loaded');
    if (state.lookupPick && state.lookupPick.lat !== null && state.lookupPick.lat !== undefined) {
      bits.push('picked coords kept private');
    }
    node.textContent = bits.join(' · ');
  };

  const renderLookupResults = () => {
    const container = $('lookup-results');
    const statusNode = $('lookup-status');
    const clearRecent = $('lookup-clear-recent');
    renderLookupContext();
    if (clearRecent) clearRecent.hidden = state.recentLookups.length === 0;
    if (statusNode) {
      statusNode.textContent = state.lookup.status || '';
      statusNode.classList.toggle('is-error', Boolean(state.lookup.error));
    }
    if (!container) return;

    const query = String($('lookup-query')?.value ?? '').trim();
    const city = String($('lookup-city')?.value ?? '').trim() || String($('place-city')?.value ?? '').trim();
    const localMatches = searchRegisteredPlaces(activePlaces(), { query, city, limit: 4 });
    const recentMatches = searchRecentLookups(state.recentLookups, { query, city, limit: 4 });
    const remoteResults = Array.isArray(state.lookup.results) ? state.lookup.results : [];
    const seen = new Set();
    for (const result of [...localMatches, ...recentMatches]) seen.add(lookupResultKey(result));
    const remoteFiltered = remoteResults.filter((result) => {
      const key = lookupResultKey(result);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const displayed = [];
    const sections = [];
    const addGroup = (title, items) => {
      if (!items.length) return;
      const rows = items
        .map((result) => {
          const index = displayed.push(result) - 1;
          const meta = [];
          if (result.address) meta.push(result.address);
          const location = [result.area, result.city].filter(Boolean).join(' · ');
          if (location) meta.push(location);
          const cuisineType = [result.cuisine, result.type && result.type !== result.cuisine ? result.type : null]
            .filter(Boolean)
            .join(' · ');
          if (cuisineType) meta.push(cuisineType);
          const coords = formatCoordinates(result.lat, result.lon);
          const picked = isPickedLookupResult(result);
          return `<button type="button" class="lookup-result${picked ? ' is-picked' : ''}" data-action="pick-lookup" data-lookup-index="${index}">
            <span class="lookup-result-top"><span class="lookup-result-name">${escapeHtml(result.name)}</span><span class="lookup-result-source">${escapeHtml(lookupSourceLabel(result.source))}</span></span>
            ${meta.length ? `<span class="lookup-result-meta">${escapeHtml(meta.join(' · '))}</span>` : ''}
            ${coords ? `<span class="lookup-result-coords">${escapeHtml(coords)}</span>` : ''}
          </button>`;
        })
        .join('');
      sections.push(
        `<div class="lookup-group"><p class="lookup-group-title">${escapeHtml(title)}</p><div class="lookup-list">${rows}</div></div>`,
      );
    };

    addGroup('From your list', localMatches);
    addGroup('Recent lookups', recentMatches);
    const remoteTitle =
      state.lookup.source === 'osm'
        ? 'OpenStreetMap results'
        : state.lookup.source === 'google-places'
          ? 'Google Places results'
          : 'Lookup results';
    if (remoteFiltered.length) addGroup(remoteTitle, remoteFiltered);

    let html = '';
    if (state.lookup.notice) html += `<p class="lookup-notice">${escapeHtml(state.lookup.notice)}</p>`;
    if (state.lookup.loading) html += '<p class="lookup-empty">Searching…</p>';
    if (state.lookup.error) html += `<p class="lookup-empty">${escapeHtml(state.lookup.status)}</p>`;
    if (!state.lookup.loading && !state.lookup.error && !sections.length) {
      html += `<p class="lookup-empty">${
        query || city
          ? 'No local matches yet. Press find restaurant to search Google Places (or OSM fallback).'
          : 'Type a restaurant name or a city/area, or use browse nearby. Recent lookups and places already in your list appear here too.'
      }</p>`;
    }
    html += sections.join('');
    container.innerHTML = html;
    state.lookup.displayed = displayed;
  };

  const runLookup = async (mode = 'find') => {
    cancelLookupDebounce();
    const query = String($('lookup-query')?.value ?? '').trim();
    const city = String($('lookup-city')?.value ?? '').trim() || String($('place-city')?.value ?? '').trim();
    const coordsText = String($('lookup-coords')?.value ?? '').trim();
    if (!query && !city && !coordsText) {
      state.lookup = {
        ...state.lookup,
        loading: false,
        error: true,
        status: 'Type a restaurant name or a city/area first.',
        notice: '',
        results: [],
      };
      renderLookupResults();
      return;
    }
    let coords = null;
    if (coordsText) {
      coords = parseCoordinates(coordsText);
      if (!coords) {
        state.lookup = {
          ...state.lookup,
          loading: false,
          error: true,
          status: 'Pin must be two numbers like 10.1234, 20.5678.',
          notice: '',
          results: [],
        };
        renderLookupResults();
        return;
      }
    }
    const request = buildLookupRequest({ query, city, ...(coords || {}), mode });
    const seq = state.lookup.requestSeq + 1;
    state.lookup = {
      ...state.lookup,
      requestSeq: seq,
      loading: true,
      error: false,
      status: 'Searching…',
      notice: '',
      source: '',
      cached: false,
      results: [],
    };
    renderLookupResults();
    try {
      const response = await fetchLookup(lookupEndpoint, request, { fetchImpl: lookupFetch });
      if (seq !== state.lookup.requestSeq) return;
      const count = response.results.length;
      const status = response.notice
        ? `Found ${count} result${count === 1 ? '' : 's'}.`
        : count
          ? `${count} result${count === 1 ? '' : 's'}${response.cached ? ' (cached)' : ''}.`
          : 'No matching restaurants found. Try a shorter name or the city/area.';
      state.lookup = {
        ...state.lookup,
        loading: false,
        error: false,
        status,
        notice: response.notice,
        source: response.source,
        cached: response.cached,
        results: response.results,
      };
      renderLookupResults();
    } catch (error) {
      if (seq !== state.lookup.requestSeq) return;
      state.lookup = {
        ...state.lookup,
        loading: false,
        error: true,
        status: error instanceof Error ? error.message : 'Lookup failed. Try again or type the details manually.',
        notice: '',
        source: '',
        cached: false,
        results: [],
      };
      renderLookupResults();
    }
  };

  const scheduleLookup = () => {
    const query = String($('lookup-query')?.value ?? '').trim();
    cancelLookupDebounce();
    state.lookup = {
      ...state.lookup,
      requestSeq: state.lookup.requestSeq + 1,
      loading: false,
      error: false,
      status: '',
      notice: '',
      source: '',
      cached: false,
      results: [],
    };
    renderLookupResults();
    if (query.length >= 2) {
      state.lookup.debounceId = setTimeout(() => {
        state.lookup.debounceId = null;
        runLookup('find');
      }, 400);
    }
  };

  const clearRecentLookups = () => {
    state.recentLookups = [];
    saveRecentLookups(getStorage(), []);
    state.lookup = { ...state.lookup, status: 'Recent lookups cleared.', error: false, notice: '' };
    renderLookupResults();
  };

  const pickLookupResult = (result) => {
    if (!result) return;
    const set = (id, value) => {
      const node = $(id);
      if (node) node.value = value ?? '';
    };
    const existingCity = String($('place-city')?.value ?? '').trim();
    const existingArea = String($('place-area')?.value ?? '').trim();
    const existingCuisine = String($('place-cuisine')?.value ?? '').trim();
    set('place-name', result.name);
    set('place-city', result.city || existingCity);
    set('place-area', result.area || existingArea);
    const cuisine =
      result.cuisine ||
      (result.type && result.type.toLowerCase() !== 'restaurant' ? result.type : '') ||
      existingCuisine;
    set('place-cuisine', cuisine);
    if (result.address) set('place-address', result.address);
    state.lookupPick = {
      googlePlaceId: result.placeId || null,
      lat: result.lat !== null && result.lat !== undefined ? result.lat : null,
      lon: result.lon !== null && result.lon !== undefined ? result.lon : null,
      source: result.source || null,
    };
    if (result.source !== 'list') {
      state.recentLookups = rememberRecentLookup(getStorage(), result);
    }
    state.lookup = { ...state.lookup, error: false, loading: false, status: `Selected ${result.name}.` };
    setFormStatus(`Filled from ${lookupSourceLabel(result.source)}. Confirm the fields and save the place.`);
    renderLookupResults();
    setStatus(`Picked ${result.name}${result.city ? ` (${result.city})` : ''}.`);
  };

  const resetLookupState = () => {
    cancelLookupDebounce();
    state.lookupPick = null;
    state.draftCoords = null;
    for (const id of ['lookup-query', 'lookup-city', 'lookup-coords']) {
      const node = $(id);
      if (node) node.value = '';
    }
    state.lookup = {
      ...state.lookup,
      requestSeq: state.lookup.requestSeq + 1,
      loading: false,
      error: false,
      status: '',
      notice: '',
      source: '',
      cached: false,
      results: [],
      displayed: [],
    };
    renderLookupResults();
  };

  const currentShownKeys = () => {
    if (state.tab === 'unresolved') return filteredReviewRows().map((row) => reviewKey(row.id));
    if (state.tab === 'classified') return filteredPlaces().map((place) => placeKey(place.id));
    return discardedItems()
      .filter((item) => item.type === 'row' || (item.type === 'place' && item.rowDiscarded))
      .map((item) => item.key);
  };

  const renderSelectionBar = () => {
    const shownKeys = currentShownKeys();
    const selectedCount = state.selected.size;
    const countNode = $('selection-count');
    if (countNode) countNode.textContent = `${selectedCount} selected of ${shownKeys.length} shown`;
    const selectAll = $('select-all-shown');
    if (selectAll) {
      const allSelected = shownKeys.length > 0 && shownKeys.every((key) => state.selected.has(key));
      selectAll.textContent = allSelected
        ? `clear shown selection (${shownKeys.length})`
        : `select all shown (${shownKeys.length})`;
    }
    const main = $('bulk-main');
    const discarded = $('bulk-discarded');
    if (main) main.hidden = state.tab === 'discarded';
    if (discarded) discarded.hidden = state.tab !== 'discarded';
    for (const id of [
      'bulk-discard',
      'bulk-delete',
      'bulk-apply-city',
      'bulk-apply-status',
      'bulk-apply-note',
      'bulk-restore',
    ]) {
      const button = $(id);
      if (button) button.disabled = selectedCount === 0;
    }
  };

  const renderLightbox = () => {
    const node = $('lightbox');
    if (!node) return;
    const current = state.lightbox;
    if (!current || !current.items.length) {
      node.hidden = true;
      node.classList.remove('is-open');
      return;
    }
    const index = Math.max(0, Math.min(current.index, current.items.length - 1));
    current.index = index;
    const item = current.items[index];
    const img = $('lightbox-img');
    const caption = $('lightbox-caption');
    if (img) {
      img.src = item.src;
      img.alt = item.caption || 'Food photo';
    }
    if (caption) {
      caption.textContent = `${item.caption || 'Food photo'}${current.items.length > 1 ? ` · ${index + 1}/${current.items.length}` : ''}`;
    }
    const prev = $('lightbox-prev');
    const next = $('lightbox-next');
    if (prev) prev.hidden = current.items.length <= 1;
    if (next) next.hidden = current.items.length <= 1;
    node.hidden = false;
    node.classList.add('is-open');
  };

  const openLightbox = (items, index) => {
    if (!items.length) return;
    state.lightbox = { items, index: Math.max(0, Number(index) || 0) };
    renderLightbox();
    $('lightbox-close')?.focus?.();
  };

  const closeLightbox = () => {
    state.lightbox = null;
    renderLightbox();
  };

  const renderAll = () => {
    renderStats();
    renderTabs();
    renderCityOptions();
    renderReview();
    renderPlaces();
    renderDiscarded();
    renderSelectionBar();
    renderLightbox();
    renderLookupResults();
  };

  const clearSelection = () => {
    state.selected.clear();
    state.lastSelectedKey = null;
  };

  const field = (id) => $(id);

  const resetForm = () => {
    state.editingId = null;
    state.draftReviewRowId = null;
    const form = field('place-form');
    if (form) form.reset();
    const status = field('place-status');
    if (status) status.value = 'been';
    const title = field('form-title');
    if (title) title.textContent = 'Add a place';
    const cancel = field('cancel-edit');
    if (cancel) cancel.hidden = true;
    setFormStatus('');
    resetLookupState();
  };

  const fillForm = (values) => {
    const set = (id, value) => {
      const node = field(id);
      if (node) node.value = value ?? '';
    };
    set('place-name', values.name);
    set('place-city', values.city);
    set('place-area', values.area);
    set('place-cuisine', values.cuisine);
    set('place-status', values.status === 'want' ? 'want' : 'been');
    set('place-first', values.firstVisit);
    set('place-last', values.lastVisit);
    set('place-address', values.address);
    set('place-note', values.note);
    set('place-link', values.link);
    const cancel = field('cancel-edit');
    if (cancel) cancel.hidden = false;
  };

  const startAdd = (reviewRow = null, focusLookup = false) => {
    resetForm();
    if (reviewRow) {
      state.draftReviewRowId = reviewRow.id;
      fillForm(draftFromReviewRow(reviewRow));
      const hasCoords =
        Number.isFinite(Number(reviewRow.lat)) &&
        Number.isFinite(Number(reviewRow.lon)) &&
        reviewRow.lat !== null &&
        reviewRow.lat !== undefined &&
        reviewRow.lat !== '' &&
        reviewRow.lon !== null &&
        reviewRow.lon !== undefined &&
        reviewRow.lon !== '';
      state.draftCoords = hasCoords ? { lat: Number(reviewRow.lat), lon: Number(reviewRow.lon) } : null;
      const lookupCity = field('lookup-city');
      if (lookupCity) lookupCity.value = String(reviewRow.city ?? '').trim();
      const lookupCoords = field('lookup-coords');
      if (lookupCoords) lookupCoords.value = state.draftCoords ? formatCoordinates(state.draftCoords.lat, state.draftCoords.lon) : '';
      const title = field('form-title');
      if (title) title.textContent = 'New place from unresolved item';
      const place = reviewRow.city ? `near ${reviewRow.city}` : 'city unknown';
      const photoLabel = `${reviewRow.photos} photo${reviewRow.photos === 1 ? '' : 's'}`;
      setFormStatus(
        `Prefilled from ${reviewRow.date || 'undated'} · ${photoLabel} · ${place}. Use Find restaurant to autofill name, address, city/area and cuisine, then confirm and save.`,
      );
    } else {
      const title = field('form-title');
      if (title) title.textContent = 'Add a place';
      setFormStatus('');
    }
    renderLookupResults();
    const focusTarget = focusLookup ? field('lookup-query') : field('place-name');
    if (focusTarget) focusTarget.focus();
    const panel = field('place-form-panel');
    if (panel && typeof panel.scrollIntoView === 'function') panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };

  const startEdit = (placeId) => {
    const place = state.places.find((entry) => entry.id === placeId);
    if (!place) return;
    resetForm();
    state.editingId = place.id;
    state.draftReviewRowId = place.reviewRowId || null;
    fillForm(place);
    const lookupCity = field('lookup-city');
    if (lookupCity) lookupCity.value = [place.area, place.city].filter(Boolean).join(', ');
    const lookupCoords = field('lookup-coords');
    if (lookupCoords) lookupCoords.value = formatCoordinates(place.lat, place.lon);
    state.lookupPick =
      place.googlePlaceId || (place.lat !== undefined && place.lon !== undefined)
        ? {
            googlePlaceId: place.googlePlaceId || null,
            lat: place.lat !== undefined ? place.lat : null,
            lon: place.lon !== undefined ? place.lon : null,
            source: place.lookupSource || null,
          }
        : null;
    renderLookupResults();
    const title = field('form-title');
    if (title) title.textContent = 'Edit place';
    setStatus(`Editing ${place.name}.`);
    const panel = field('place-form-panel');
    if (panel && typeof panel.scrollIntoView === 'function') panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };

  const deletePlace = (placeId) => {
    const place = state.places.find((entry) => entry.id === placeId);
    if (!place) return;
    state.places = state.places.filter((entry) => entry.id !== placeId);
    state.reviewRows = state.reviewRows.map((row) =>
      row.convertedPlaceId === placeId ? { ...row, convertedPlaceId: null } : row,
    );
    state.selected.delete(placeKey(placeId));
    if (state.editingId === placeId) resetForm();
    saveState();
    renderAll();
    const back = place.reviewRowId ? ' Its unresolved card is back in the list.' : '';
    setStatus(`Deleted ${place.name}.${back}`);
  };

  const discardReview = (rowId) => {
    const row = state.reviewRows.find((entry) => entry.id === rowId);
    if (!row) return;
    state.discard.rows.add(rowId);
    state.selected.delete(reviewKey(rowId));
    saveState();
    renderAll();
    setStatus(`Discarded unresolved item ${row.date || rowId}${row.city ? ` near ${row.city}` : ''}.`);
  };

  const discardPlace = (placeId) => {
    const place = state.places.find((entry) => entry.id === placeId);
    if (!place) return;
    state.discard.rows.add(placeId);
    state.selected.delete(placeKey(placeId));
    if (state.editingId === placeId) resetForm();
    saveState();
    renderAll();
    setStatus(`Discarded ${place.name}. It is excluded from exports and future imports.`);
  };

  const restoreReview = (rowId) => {
    const row = state.reviewRows.find((entry) => entry.id === rowId);
    if (!row || !state.discard.rows.has(rowId)) return;
    state.discard.rows.delete(rowId);
    state.selected.delete(reviewKey(rowId));
    saveState();
    renderAll();
    setStatus(`Restored unresolved item ${row.date || rowId}.`);
  };

  const restorePlace = (placeId) => {
    const place = state.places.find((entry) => entry.id === placeId);
    if (!place || !state.discard.rows.has(placeId)) return;
    state.discard.rows.delete(placeId);
    state.selected.delete(placeKey(placeId));
    saveState();
    renderAll();
    setStatus(`Restored ${place.name}.`);
  };

  const discardPhoto = (photoKey, placeId) => {
    if (!photoKey) return;
    state.discard.assetIds.add(photoKey);
    saveState();
    renderAll();
    const place = state.places.find((entry) => entry.id === placeId);
    setStatus(`Marked a photo${place ? ` from ${place.name}` : ''} as garbage.`);
  };

  const restorePhoto = (photoKey) => {
    if (!photoKey || !state.discard.assetIds.has(photoKey)) return;
    state.discard.assetIds.delete(photoKey);
    saveState();
    renderAll();
    setStatus('Restored photo to its place.');
  };

  const restoreAssetId = (assetId) => {
    if (!state.discard.assetIds.delete(assetId)) return;
    saveState();
    renderAll();
    setStatus('Removed that asset id from the discard list.');
  };

  const restoreRowId = (rowId) => {
    if (!state.discard.rows.delete(rowId)) return;
    saveState();
    renderAll();
    setStatus('Removed that row id from the discard list.');
  };

  const savePlaceFromForm = (event) => {
    event.preventDefault();
    const value = (id) => String(field(id)?.value ?? '').trim();
    const name = value('place-name');
    const city = value('place-city');
    if (!name || !city) {
      setFormStatus('Name and city are required.', true);
      (name ? field('place-city') : field('place-name'))?.focus();
      return;
    }
    const linkInput = value('place-link');
    if (linkInput && !normaliseLink(linkInput)) {
      setFormStatus('Link must start with http:// or https:// (or leave it blank).', true);
      field('place-link')?.focus();
      return;
    }
    const firstInput = value('place-first');
    const lastInput = value('place-last');
    if ((firstInput && !month(firstInput)) || (lastInput && !month(lastInput))) {
      setFormStatus('Visit months must use YYYY-MM.', true);
      return;
    }

    const existing = state.editingId ? state.places.find((place) => place.id === state.editingId) : null;
    const draft = normalizePlace({
      id: existing?.id || '',
      name,
      city,
      area: value('place-area'),
      cuisine: value('place-cuisine'),
      status: value('place-status') === 'want' ? 'want' : 'been',
      firstVisit: firstInput || null,
      lastVisit: lastInput || null,
      address: value('place-address'),
      note: value('place-note'),
      link: linkInput,
      source: existing ? (existing.source === 'immich' ? 'manual' : existing.source || 'manual') : 'manual',
      sample: false,
      reviewRowId: state.draftReviewRowId || existing?.reviewRowId || null,
      googlePlaceId: state.lookupPick?.googlePlaceId || existing?.googlePlaceId || null,
      lat: state.lookupPick?.lat ?? existing?.lat ?? null,
      lon: state.lookupPick?.lon ?? existing?.lon ?? null,
      lookupSource: state.lookupPick?.source || existing?.lookupSource || null,
    });

    const key = dedupeKey(draft.name, draft.city);
    const duplicate = state.places.find(
      (place) => place.id !== existing?.id && dedupeKey(place.name, place.city) === key,
    );

    if (duplicate) {
      const merged = mergePlaceRecords(duplicate, draft);
      merged.id = duplicate.id;
      state.places = state.places
        .filter((place) => place.id !== existing?.id)
        .map((place) => (place.id === duplicate.id ? merged : place));
      markReviewConverted(draft.reviewRowId, merged.id);
      resetForm();
      saveState();
      renderAll();
      setStatus(`Merged duplicate into ${merged.name}.`);
      return;
    }

    if (existing) {
      draft.id = existing.id;
      state.places = state.places.map((place) => (place.id === existing.id ? draft : place));
      markReviewConverted(draft.reviewRowId, draft.id);
      resetForm();
      saveState();
      renderAll();
      setStatus(`Updated ${draft.name}.`);
      return;
    }

    const used = new Set(state.places.map((place) => place.id));
    draft.id = uniquePlaceId(slugify(`${draft.name} ${draft.city}`) || 'place', used);
    state.places = [...state.places, draft];
    markReviewConverted(draft.reviewRowId, draft.id);
    resetForm();
    saveState();
    renderAll();
    setStatus(`Added ${draft.name}.`);
  };

  const mergeDuplicates = () => {
    const { places, mergedCount, idMap } = mergeDuplicatePlaces(state.places);
    if (!mergedCount) {
      setStatus('No duplicate name+city rows found.');
      return;
    }
    state.places = places;
    state.reviewRows = state.reviewRows.map((row) =>
      row.convertedPlaceId && idMap.has(row.convertedPlaceId)
        ? { ...row, convertedPlaceId: idMap.get(row.convertedPlaceId) }
        : row,
    );
    saveState();
    renderAll();
    setStatus(`Merged ${mergedCount} duplicate row${mergedCount === 1 ? '' : 's'}.`);
  };

  const resetToSiteData = () => {
    state.places = normalizePlaces(basePlaces);
    state.generatedFrom = baseData?.generatedFrom || 'immich';
    const placeIds = new Set(state.places.map((place) => place.id));
    state.reviewRows = state.reviewRows.map((row) =>
      row.convertedPlaceId && !placeIds.has(row.convertedPlaceId) ? { ...row, convertedPlaceId: null } : row,
    );
    clearSelection();
    resetForm();
    saveState();
    renderAll();
    setStatus('Reset places to the site food.json. Unresolved items and discards kept.');
  };

  const restorePreloadedReview = () => {
    const placeByReviewId = new Map(
      state.places.filter((place) => place.reviewRowId).map((place) => [place.reviewRowId, place.id]),
    );
    state.reviewRows = baseReviewRows.map((row) => ({
      ...row,
      convertedPlaceId: placeByReviewId.get(row.id) || null,
    }));
    state.reviewSource = 'preloaded';
    state.reviewFileName = '';
    const input = field('review-file-input');
    if (input) input.value = '';
    if (state.draftReviewRowId && !state.reviewRows.some((row) => row.id === state.draftReviewRowId)) resetForm();
    clearSelection();
    saveState();
    renderAll();
    setStatus(`Restored ${state.reviewRows.length} preloaded unresolved item${state.reviewRows.length === 1 ? '' : 's'}.`);
  };

  const handleReviewFile = async (file) => {
    if (!file) return;
    try {
      const text = await file.text();
      const rows = parseReviewCsv(text);
      const placeByReviewId = new Map(
        state.places.filter((place) => place.reviewRowId).map((place) => [place.reviewRowId, place.id]),
      );
      const previous = new Map(state.reviewRows.map((row) => [row.id, row.convertedPlaceId]));
      for (const row of rows) {
        row.convertedPlaceId = placeByReviewId.get(row.id) || previous.get(row.id) || null;
      }
      state.reviewRows = rows;
      state.reviewSource = 'csv';
      state.reviewFileName = file.name || 'food-review.csv';
      clearSelection();
      saveState();
      renderAll();
      setStatus(`Loaded ${rows.length} review row${rows.length === 1 ? '' : 's'} from ${file.name || 'CSV'}.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not read that CSV.', true);
    }
  };

  const download = (filename, text, mime) => {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const exportDiscard = () => {
    const data = buildDiscardJson(state.discard);
    download('discard.json', `${JSON.stringify(data, null, 2)}\n`, 'application/json;charset=utf-8');
    setStatus(
      `Exported discard.json (${data.assetIds.length} asset/photo id${data.assetIds.length === 1 ? '' : 's'}, ${data.rows.length} row${data.rows.length === 1 ? '' : 's'}) — private, keep it out of git.`,
    );
  };

  const handleDiscardFile = async (file) => {
    if (!file) return;
    try {
      const text = await file.text();
      const incoming = parseDiscardJson(text);
      for (const id of incoming.assetIds) state.discard.assetIds.add(id);
      for (const id of incoming.rows) state.discard.rows.add(id);
      clearSelection();
      saveState();
      renderAll();
      setStatus(
        `Imported discard.json: ${incoming.assetIds.length} asset/photo id${incoming.assetIds.length === 1 ? '' : 's'}, ${incoming.rows.length} row${incoming.rows.length === 1 ? '' : 's'} added.`,
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not read that discard file.', true);
    }
  };

  const exportFood = () => {
    const data = buildFoodJson(activePlaces(), { generatedFrom: state.generatedFrom });
    download('food.json', `${JSON.stringify(data, null, 2)}\n`, 'application/json;charset=utf-8');
    setStatus(`Exported food.json (${data.places.length} places) — public schema, no addresses or coordinates.`);
  };

  const exportBeli = () => {
    download('beli-import.csv', buildBeliCsv(activePlaces()), 'text/csv;charset=utf-8');
    setStatus('Exported beli-import.csv — private: it may contain addresses and visit dates.');
  };

  const exportWant = () => {
    download('google-maps-want.csv', buildWantCsv(activePlaces()), 'text/csv;charset=utf-8');
    setStatus('Exported google-maps-want.csv.');
  };

  /* ── Selection + bulk actions ──────────────────────────────── */

  const updateSelectionDom = () => {
    for (const checkbox of document.querySelectorAll('input[data-select-key]')) {
      const key = checkbox.getAttribute('data-select-key');
      if (key) checkbox.checked = state.selected.has(key);
    }
    renderSelectionBar();
  };

  const toggleSelectAllShown = () => {
    const shownKeys = currentShownKeys();
    if (!shownKeys.length) return;
    const allSelected = shownKeys.every((key) => state.selected.has(key));
    if (allSelected) {
      for (const key of shownKeys) state.selected.delete(key);
    } else {
      for (const key of shownKeys) state.selected.add(key);
    }
    state.lastSelectedKey = null;
    updateSelectionDom();
    setStatus(
      allSelected
        ? `Cleared selection for ${shownKeys.length} shown item${shownKeys.length === 1 ? '' : 's'}.`
        : `Selected all ${shownKeys.length} shown item${shownKeys.length === 1 ? '' : 's'}.`,
    );
  };

  const handleSelectionChange = (event) => {
    const checkbox = event.target?.closest?.('input[data-select-key]');
    if (!checkbox) return;
    const key = checkbox.getAttribute('data-select-key');
    if (!key) return;
    const shownKeys = currentShownKeys();
    if (event.shiftKey && state.lastSelectedKey && shownKeys.includes(state.lastSelectedKey)) {
      const start = shownKeys.indexOf(state.lastSelectedKey);
      const end = shownKeys.indexOf(key);
      if (start !== -1 && end !== -1) {
        const lo = Math.min(start, end);
        const hi = Math.max(start, end);
        for (let index = lo; index <= hi; index += 1) {
          if (checkbox.checked) state.selected.add(shownKeys[index]);
          else state.selected.delete(shownKeys[index]);
        }
      }
    } else if (checkbox.checked) {
      state.selected.add(key);
    } else {
      state.selected.delete(key);
    }
    state.lastSelectedKey = key;
    updateSelectionDom();
  };

  const selectedTargets = () => {
    const targets = [];
    for (const key of state.selected) {
      const separator = key.indexOf(':');
      if (separator === -1) continue;
      const type = key.slice(0, separator);
      const id = key.slice(separator + 1);
      if (type === 'review') {
        const row = state.reviewRows.find((entry) => entry.id === id);
        if (row) targets.push({ type: 'review', id, row });
      } else if (type === 'place') {
        const place = state.places.find((entry) => entry.id === id);
        if (place) targets.push({ type: 'place', id, place });
      }
    }
    return targets;
  };

  const bulkDiscard = () => {
    const targets = selectedTargets();
    if (!targets.length) return;
    for (const target of targets) state.discard.rows.add(target.id);
    clearSelection();
    saveState();
    renderAll();
    setStatus(`Discarded ${targets.length} item${targets.length === 1 ? '' : 's'} as garbage.`);
  };

  const bulkRestore = () => {
    const targets = selectedTargets();
    if (!targets.length) return;
    let restored = 0;
    for (const target of targets) {
      if (state.discard.rows.delete(target.id)) restored += 1;
    }
    clearSelection();
    saveState();
    renderAll();
    setStatus(`Restored ${restored} item${restored === 1 ? '' : 's'}.`);
  };

  const bulkDelete = () => {
    const targets = selectedTargets();
    if (!targets.length) return;
    const placeIds = new Set(targets.filter((target) => target.type === 'place').map((target) => target.id));
    const reviewIds = new Set(targets.filter((target) => target.type === 'review').map((target) => target.id));
    if (placeIds.size) {
      state.places = state.places.filter((place) => !placeIds.has(place.id));
      state.reviewRows = state.reviewRows.map((row) =>
        row.convertedPlaceId && placeIds.has(row.convertedPlaceId) ? { ...row, convertedPlaceId: null } : row,
      );
      if (state.editingId && placeIds.has(state.editingId)) resetForm();
    }
    if (reviewIds.size) {
      state.reviewRows = state.reviewRows.filter((row) => !reviewIds.has(row.id));
      if (state.draftReviewRowId && reviewIds.has(state.draftReviewRowId)) resetForm();
    }
    clearSelection();
    saveState();
    renderAll();
    setStatus(
      `Deleted ${placeIds.size} place${placeIds.size === 1 ? '' : 's'} and ${reviewIds.size} unresolved item${reviewIds.size === 1 ? '' : 's'}.`,
    );
  };

  const bulkApplyCity = () => {
    const targets = selectedTargets();
    const city = String(field('bulk-city')?.value ?? '').trim();
    if (!targets.length) return;
    if (!city) {
      setStatus('Enter a city before applying it to the selection.', true);
      return;
    }
    for (const target of targets) {
      if (target.type === 'place') target.place.city = city;
      else if (target.type === 'review') target.row.city = city;
    }
    const input = field('bulk-city');
    if (input) input.value = '';
    clearSelection();
    saveState();
    renderAll();
    setStatus(`Set city to ${city} for ${targets.length} item${targets.length === 1 ? '' : 's'}.`);
  };

  const bulkApplyStatus = () => {
    const targets = selectedTargets();
    const statusValue = field('bulk-status')?.value === 'want' ? 'want' : 'been';
    if (!targets.length) return;
    const places = targets.filter((target) => target.type === 'place');
    for (const target of places) target.place.status = statusValue;
    clearSelection();
    saveState();
    renderAll();
    setStatus(
      places.length
        ? `Set status to ${statusValue} for ${places.length} place${places.length === 1 ? '' : 's'}.`
        : 'Status applies to classified places; no places were selected.',
    );
  };

  const bulkApplyNote = () => {
    const targets = selectedTargets();
    const note = String(field('bulk-note')?.value ?? '').trim();
    if (!targets.length) return;
    if (!note) {
      setStatus('Enter a note before adding it to the selection.', true);
      return;
    }
    const places = targets.filter((target) => target.type === 'place');
    for (const target of places) {
      target.place.note = target.place.note ? `${target.place.note}; ${note}` : note;
    }
    const input = field('bulk-note');
    if (input) input.value = '';
    clearSelection();
    saveState();
    renderAll();
    setStatus(
      places.length
        ? `Added the note to ${places.length} place${places.length === 1 ? '' : 's'}.`
        : 'Notes apply to classified places; no places were selected.',
    );
  };

  /* ── Card actions ──────────────────────────────────────────── */

  const resetFilters = () => {
    state.filters = {
      search: '',
      kind: 'all',
      city: 'all',
      source: 'all',
      status: 'all',
      dateFrom: '',
      dateTo: '',
      sort: 'date-desc',
    };
    const values = {
      'filter-search': '',
      'filter-kind': 'all',
      'filter-city': 'all',
      'filter-source': 'all',
      'filter-status': 'all',
      'filter-date-from': '',
      'filter-date-to': '',
      'filter-sort': 'date-desc',
    };
    for (const [id, val] of Object.entries(values)) {
      const node = $(id);
      if (node) node.value = val;
    }
    clearSelection();
    renderAll();
    setStatus('Filters reset.');
  };

  const handleActionClick = (event) => {
    const actionNode = event.target?.closest?.('[data-action]');
    if (!actionNode) return;
    const action = actionNode.dataset.action;
    if (action === 'open-lightbox') {
      event.preventDefault();
      const card = actionNode.closest('[data-card-key], .review-card, .place-card') || actionNode.parentElement;
      const buttons = card ? [...card.querySelectorAll('.thumb-open[data-action="open-lightbox"]')] : [actionNode];
      const items = buttons.map((button) => ({
        src: button.dataset.src || button.querySelector('img')?.getAttribute('src') || '',
        caption: button.dataset.caption || '',
      }));
      const index = buttons.indexOf(actionNode);
      openLightbox(items.filter((item) => item.src), Math.max(0, index));
      return;
    }
    if (action === 'use-review') {
      const row = state.reviewRows.find((entry) => entry.id === actionNode.dataset.reviewId);
      if (row) startAdd(row);
      return;
    }
    if (action === 'find-review') {
      const row = state.reviewRows.find((entry) => entry.id === actionNode.dataset.reviewId);
      if (row) startAdd(row, true);
      return;
    }
    if (action === 'edit') {
      startEdit(actionNode.dataset.id);
      return;
    }
    if (action === 'delete') {
      deletePlace(actionNode.dataset.id);
      return;
    }
    if (action === 'discard-review') {
      discardReview(actionNode.dataset.reviewId);
      return;
    }
    if (action === 'discard-place') {
      discardPlace(actionNode.dataset.id);
      return;
    }
    if (action === 'restore-review') {
      restoreReview(actionNode.dataset.reviewId);
      return;
    }
    if (action === 'restore-place') {
      restorePlace(actionNode.dataset.id);
      return;
    }
    if (action === 'discard-photo') {
      discardPhoto(actionNode.dataset.photoKey, actionNode.dataset.placeId);
      return;
    }
    if (action === 'restore-photo') {
      restorePhoto(actionNode.dataset.photoKey);
      return;
    }
    if (action === 'restore-row-id') {
      restoreRowId(actionNode.dataset.rowId);
      return;
    }
    if (action === 'restore-asset-id') {
      restoreAssetId(actionNode.dataset.assetId);
      return;
    }
    if (action === 'reset-filters') resetFilters();
  };

  const handleCardQuickKey = (event) => {
    if (event.defaultPrevented || state.lightbox) return;
    if (event.key !== 'Enter' && event.key !== 'x' && event.key !== 'X') return;
    const target = event.target;
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('input:not([type="checkbox"]), textarea, select, a, button')
    ) {
      return;
    }
    const card =
      (target && typeof target.closest === 'function' ? target.closest('[data-card-key]') : null) ||
      (document.activeElement && typeof document.activeElement.closest === 'function'
        ? document.activeElement.closest('[data-card-key]')
        : null);
    if (!card) return;
    const type = card.dataset.cardType;
    const id = card.dataset.cardId;
    if (!id) return;
    const isCheckbox = target && typeof target.matches === 'function' && target.matches('input[type="checkbox"]');
    if (event.key === 'Enter' && !isCheckbox) {
      event.preventDefault();
      if (type === 'review') {
        const row = state.reviewRows.find((entry) => entry.id === id);
        if (row) startAdd(row);
      } else if (type === 'place') {
        startEdit(id);
      }
      return;
    }
    if (event.key === 'x' || event.key === 'X') {
      event.preventDefault();
      if (type === 'review') discardReview(id);
      else if (type === 'place') discardPlace(id);
      else if (type === 'review-discarded') restoreReview(id);
      else if (type === 'place-discarded') restorePlace(id);
    }
  };

  const updateFilterFromControl = (id) => {
    const node = $(id);
    if (!node) return;
    const map = {
      'filter-search': 'search',
      'filter-kind': 'kind',
      'filter-city': 'city',
      'filter-source': 'source',
      'filter-status': 'status',
      'filter-date-from': 'dateFrom',
      'filter-date-to': 'dateTo',
      'filter-sort': 'sort',
    };
    const key = map[id];
    if (!key) return;
    state.filters[key] = node.value;
    clearSelection();
    renderAll();
  };

  /* ── Lightbox controls ─────────────────────────────────────── */

  const stepLightbox = (delta) => {
    if (!state.lightbox || !state.lightbox.items.length) return;
    const count = state.lightbox.items.length;
    state.lightbox.index = (state.lightbox.index + delta + count) % count;
    renderLightbox();
  };

  // Wire events.
  field('export-food')?.addEventListener('click', exportFood);
  field('export-beli')?.addEventListener('click', exportBeli);
  field('export-want')?.addEventListener('click', exportWant);
  field('export-discard')?.addEventListener('click', exportDiscard);
  field('add-place')?.addEventListener('click', () => startAdd());
  field('merge-duplicates')?.addEventListener('click', mergeDuplicates);
  field('reset-site')?.addEventListener('click', resetToSiteData);
  field('restore-preloaded')?.addEventListener('click', restorePreloadedReview);
  field('clear-review')?.addEventListener('click', restorePreloadedReview);
  field('cancel-edit')?.addEventListener('click', () => {
    resetForm();
    setStatus('Edit cancelled.');
  });
  field('place-form')?.addEventListener('submit', savePlaceFromForm);
  field('lookup-search')?.addEventListener('click', () => runLookup('find'));
  field('lookup-nearby')?.addEventListener('click', () => runLookup('nearby'));
  field('lookup-clear-recent')?.addEventListener('click', clearRecentLookups);
  field('lookup-results')?.addEventListener('click', (event) => {
    const node = event.target?.closest?.('[data-action="pick-lookup"]');
    if (!node) return;
    const index = Number(node.dataset.lookupIndex);
    const result = state.lookup.displayed[index];
    if (result) pickLookupResult(result);
  });
  for (const id of ['lookup-query', 'lookup-city', 'lookup-coords']) {
    const node = field(id);
    if (!node) continue;
    node.addEventListener('input', scheduleLookup);
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        runLookup('find');
      }
    });
  }
  field('place-city')?.addEventListener('input', () => {
    if (!String(field('lookup-city')?.value ?? '').trim()) renderLookupResults();
  });
  field('review-file-input')?.addEventListener('change', (event) => {
    const input = event.currentTarget;
    handleReviewFile(input?.files?.[0]);
  });
  field('discard-file-input')?.addEventListener('change', (event) => {
    const input = event.currentTarget;
    handleDiscardFile(input?.files?.[0]);
    if (input) input.value = '';
  });

  for (const tab of ['unresolved', 'classified', 'discarded']) {
    field(`tab-${tab}`)?.addEventListener('click', () => {
      if (state.tab === tab) return;
      state.tab = tab;
      clearSelection();
      closeLightbox();
      renderAll();
    });
  }

  field('select-all-shown')?.addEventListener('click', toggleSelectAllShown);
  field('clear-selection')?.addEventListener('click', () => {
    clearSelection();
    updateSelectionDom();
    setStatus('Selection cleared.');
  });
  field('bulk-discard')?.addEventListener('click', bulkDiscard);
  field('bulk-restore')?.addEventListener('click', bulkRestore);
  field('bulk-delete')?.addEventListener('click', bulkDelete);
  field('bulk-apply-city')?.addEventListener('click', bulkApplyCity);
  field('bulk-apply-status')?.addEventListener('click', bulkApplyStatus);
  field('bulk-apply-note')?.addEventListener('click', bulkApplyNote);
  field('filter-reset')?.addEventListener('click', resetFilters);

  for (const id of [
    'filter-search',
    'filter-kind',
    'filter-city',
    'filter-source',
    'filter-status',
    'filter-date-from',
    'filter-date-to',
    'filter-sort',
  ]) {
    const node = $(id);
    if (!node) continue;
    node.addEventListener(id === 'filter-search' ? 'input' : 'change', () => updateFilterFromControl(id));
  }

  for (const id of ['review-list', 'places-list', 'discarded-list']) {
    const node = $(id);
    if (!node) continue;
    node.addEventListener('click', handleActionClick);
    node.addEventListener('change', (event) => {
      if (event.target?.matches?.('input[data-select-key]')) handleSelectionChange(event);
    });
  }

  field('lightbox-close')?.addEventListener('click', closeLightbox);
  field('lightbox-prev')?.addEventListener('click', () => stepLightbox(-1));
  field('lightbox-next')?.addEventListener('click', () => stepLightbox(1));
  field('lightbox')?.addEventListener('click', (event) => {
    if (event.target === field('lightbox') || event.target?.classList?.contains('lightbox-backdrop')) closeLightbox();
  });

  document.addEventListener('keydown', (event) => {
    if (state.lightbox) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeLightbox();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepLightbox(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepLightbox(1);
      }
      return;
    }
    handleCardQuickKey(event);
  });

  loadState();
  resetForm();
  renderAll();
}

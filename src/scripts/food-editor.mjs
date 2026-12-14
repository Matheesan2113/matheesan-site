/**
 * food-editor.mjs — local-only browser editor for the public food list.
 *
 * Everything here runs client-side: base data comes from the public
 * `src/data/food.json` embedded in the page, the preloaded unresolved items come
 * from `src/data/food-review.json`, edits live in localStorage, and exports are
 * generated as Blobs. There are no uploads, analytics, backend calls or
 * third-party requests.
 */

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

const normaliseThumbs = (thumbs) =>
  (Array.isArray(thumbs) ? thumbs : [])
    .map((entry) => String(entry ?? '').trim())
    .filter((entry) => /^\/food-review\/[A-Za-z0-9._-]+$/.test(entry));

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
    thumbs: normaliseThumbs(raw?.thumbs),
    convertedPlaceId: raw?.convertedPlaceId ? String(raw.convertedPlaceId) : null,
  };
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
      thumbs: [],
      convertedPlaceId: null,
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

export function initFoodEditor(baseData, baseReviewData = []) {
  const $ = (id) => document.getElementById(id);
  const basePlaces = normalizePlaces(baseData?.places ?? []);
  const rawBaseReview = Array.isArray(baseReviewData) ? baseReviewData : (baseReviewData?.rows ?? []);
  const baseReviewRows = normalizeReviewRows(rawBaseReview);
  const state = {
    places: [],
    reviewRows: [],
    reviewFileName: '',
    reviewSource: 'preloaded',
    generatedFrom: baseData?.generatedFrom || 'immich',
    editingId: null,
    draftReviewRowId: null,
  };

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
          version: 2,
          places: state.places,
          reviewRows: state.reviewRows,
          reviewFileName: state.reviewFileName,
          reviewSource: state.reviewSource,
          generatedFrom: state.generatedFrom,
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
          merged.push(base ? { ...base, convertedPlaceId: row.convertedPlaceId } : row);
          seen.add(row.id);
        }
        for (const base of baseReviewRows) {
          if (!seen.has(base.id)) merged.push({ ...base });
        }
        state.reviewRows = merged;
        state.reviewFileName = '';
      }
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

  const unresolvedRows = () => {
    const placeIds = new Set(state.places.map((place) => place.id));
    return state.reviewRows.filter((row) => !(row.convertedPlaceId && placeIds.has(row.convertedPlaceId)));
  };

  const renderStats = () => {
    const node = $('editor-stats');
    if (!node) return;
    const been = state.places.filter((place) => place.status === 'been').length;
    const want = state.places.filter((place) => place.status === 'want').length;
    const manual = state.places.filter((place) => place.source !== 'immich').length;
    const unresolved = unresolvedRows().length;
    const resolved = state.reviewRows.length - unresolved;
    node.innerHTML = `
      <span class="stat"><strong>${been}</strong> been</span>
      <span class="stat"><strong>${want}</strong> want</span>
      <span class="stat"><strong>${manual}</strong> manual</span>
      <span class="stat"><strong>${unresolved}</strong> unresolved</span>
      <span class="stat"><strong>${resolved}</strong> resolved</span>
    `;
  };

  const visitLabel = (place) => {
    if (!place.firstVisit && !place.lastVisit) return '';
    if (!place.firstVisit) return `last ${place.lastVisit}`;
    if (!place.lastVisit || place.firstVisit === place.lastVisit) return place.firstVisit;
    return `${place.firstVisit} – ${place.lastVisit}`;
  };

  const renderPlaces = () => {
    const node = $('places-list');
    if (!node) return;
    if (!state.places.length) {
      node.innerHTML =
        '<p class="editor-empty">No places yet. Use a card above to add one, or click <strong>reset to new place</strong> to add a place manually.</p>';
      return;
    }
    const sorted = [...state.places].sort(sortPlacesForExport);
    node.innerHTML = sorted
      .map((place) => {
        const meta = [place.area, place.city].filter(Boolean).join(' · ');
        const visits = visitLabel(place);
        return `
          <article class="place-card" data-place-id="${escapeHtml(place.id)}">
            <div class="place-card-top">
              <span class="badge badge-${escapeHtml(place.status)}">${escapeHtml(place.status)}</span>
              <span class="badge badge-source">${escapeHtml(place.source || 'manual')}</span>
            </div>
            <h3>${escapeHtml(place.name || '(unnamed)')}</h3>
            ${meta ? `<p class="place-meta mono">${escapeHtml(meta)}</p>` : ''}
            ${place.cuisine ? `<p class="place-detail">${escapeHtml(place.cuisine)}</p>` : ''}
            ${visits ? `<p class="place-when mono">${escapeHtml(visits)}</p>` : ''}
            ${place.note ? `<p class="place-note">${escapeHtml(place.note)}</p>` : ''}
            <div class="place-actions">
              <button type="button" class="btn-ghost btn-small" data-action="edit" data-id="${escapeHtml(place.id)}">edit</button>
              <button type="button" class="btn-ghost btn-small danger" data-action="delete" data-id="${escapeHtml(place.id)}">delete</button>
            </div>
          </article>`;
      })
      .join('');
  };

  const renderReview = () => {
    const node = $('review-list');
    if (!node) return;
    const rows = unresolvedRows();
    const allCount = state.reviewRows.length;
    const resolvedCount = allCount - rows.length;
    const info = $('review-file-info');
    if (info) {
      const sourceLabel =
        state.reviewSource === 'csv'
          ? `private CSV${state.reviewFileName ? ` (${state.reviewFileName})` : ''}`
          : 'public food-review.json';
      info.textContent = allCount
        ? `${rows.length} unresolved · ${resolvedCount} resolved · source: ${sourceLabel}`
        : 'No unresolved items loaded.';
    }
    if (!rows.length) {
      node.innerHTML =
        '<p class="editor-empty">No unresolved items left. Add another place manually below, or click <strong>restore preloaded</strong> to bring the original list back.</p>';
      return;
    }
    node.innerHTML = rows
      .map((row) => {
        const kindLabel = row.kind === 'no-venue' ? 'no venue' : 'no GPS';
        const kindClass = row.kind === 'no-venue' ? 'venue' : 'gps';
        const cityLabel = row.city ? `near ${row.city}` : 'city unknown — fill it in';
        const photoLabel = `${row.photos} photo${row.photos === 1 ? '' : 's'}`;
        const thumbs = row.thumbs.length
          ? `<div class="review-thumbs">${row.thumbs
              .map(
                (src, index) =>
                  `<img src="${escapeHtml(src)}" alt="Food photo from ${escapeHtml(row.date || 'unknown date')}, ${index + 1}" loading="lazy" decoding="async" />`,
              )
              .join('')}</div>`
          : '<div class="review-thumbs is-empty"><span class="mono">no thumbnail</span></div>';
        return `
          <article class="review-card" data-review-id="${escapeHtml(row.id)}">
            ${thumbs}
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
              </div>
            </div>
          </article>`;
      })
      .join('');
  };

  const renderAll = () => {
    renderStats();
    renderPlaces();
    renderReview();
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

  const startAdd = (reviewRow = null) => {
    resetForm();
    if (reviewRow) {
      state.draftReviewRowId = reviewRow.id;
      fillForm(draftFromReviewRow(reviewRow));
      const title = field('form-title');
      if (title) title.textContent = 'New place from unresolved item';
      const place = reviewRow.city ? `near ${reviewRow.city}` : 'city unknown';
      const photoLabel = `${reviewRow.photos} photo${reviewRow.photos === 1 ? '' : 's'}`;
      setFormStatus(
        `Prefilled from ${reviewRow.date || 'undated'} · ${photoLabel} · ${place}. Add the restaurant name and any other details, then save.`,
      );
    } else {
      const title = field('form-title');
      if (title) title.textContent = 'Add a place';
      setFormStatus('');
    }
    const name = field('place-name');
    if (name) name.focus();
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
    if (state.editingId === placeId) resetForm();
    saveState();
    renderAll();
    const back = place.reviewRowId ? ' Its unresolved card is back in the list.' : '';
    setStatus(`Deleted ${place.name}.${back}`);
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
    resetForm();
    saveState();
    renderAll();
    setStatus('Reset places to the site food.json. Unresolved items kept.');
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

  const exportFood = () => {
    const data = buildFoodJson(state.places, { generatedFrom: state.generatedFrom });
    download('food.json', `${JSON.stringify(data, null, 2)}\n`, 'application/json;charset=utf-8');
    setStatus(`Exported food.json (${data.places.length} places) — public schema, no addresses or coordinates.`);
  };

  const exportBeli = () => {
    download('beli-import.csv', buildBeliCsv(state.places), 'text/csv;charset=utf-8');
    setStatus('Exported beli-import.csv — private: it may contain addresses and visit dates.');
  };

  const exportWant = () => {
    download('google-maps-want.csv', buildWantCsv(state.places), 'text/csv;charset=utf-8');
    setStatus('Exported google-maps-want.csv.');
  };

  // Wire events.
  field('export-food')?.addEventListener('click', exportFood);
  field('export-beli')?.addEventListener('click', exportBeli);
  field('export-want')?.addEventListener('click', exportWant);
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
  field('review-file-input')?.addEventListener('change', (event) => {
    const input = event.currentTarget;
    const file = input?.files?.[0];
    handleReviewFile(file);
  });

  field('places-list')?.addEventListener('click', (event) => {
    const button = event.target?.closest?.('button[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    const id = button.dataset.id;
    if (action === 'edit') startEdit(id);
    else if (action === 'delete') deletePlace(id);
  });

  field('review-list')?.addEventListener('click', (event) => {
    const button = event.target?.closest?.('button[data-action]');
    if (!button) return;
    if (button.dataset.action === 'use-review') {
      const row = state.reviewRows.find((entry) => entry.id === button.dataset.reviewId);
      if (row) startAdd(row);
    }
  });

  loadState();
  resetForm();
  renderAll();
}

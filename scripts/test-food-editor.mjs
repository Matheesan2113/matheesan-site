#!/usr/bin/env node
/**
 * DOM harness for the food editor (/food/editor/).
 *
 * Loads the built editor page in jsdom, initialises src/scripts/food-editor.mjs
 * against the embedded public data, and exercises the classified tab, filters,
 * selection/bulk actions, lightbox, discard export/import, localStorage and the
 * exports. Run `npm run build` first, then `npm run test:editor`.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILT = path.join(ROOT, 'dist/food/editor/index.html');
const SCRIPT_PATH = path.join(ROOT, 'src/scripts/food-editor.mjs');

if (!existsSync(BUILT)) {
  throw new Error(`Built editor page not found at ${path.relative(ROOT, BUILT)}. Run npm run build first.`);
}
const EDITOR_HTML = readFileSync(BUILT, 'utf8');

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

let editorSeq = 0;

async function createEditor(storage = null, initOptions = {}) {
  editorSeq += 1;
  const dom = new JSDOM(EDITOR_HTML, {
    url: 'https://matheesan.ca/food/editor/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
  };

  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.localStorage = window.localStorage;
  if (storage) {
    for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  }

  const downloads = [];
  const blobs = new Map();
  let blobSeq = 0;
  URL.createObjectURL = (blob) => {
    const url = `blob:test-${editorSeq}-${++blobSeq}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function click() {
    downloads.push({ filename: this.download, url: this.getAttribute('href') });
  };

  const readEmbedded = (id, fallback) => {
    const node = window.document.getElementById(id);
    if (!node) return fallback;
    try {
      return JSON.parse(node.textContent || 'null') ?? fallback;
    } catch {
      return fallback;
    }
  };
  const data = {
    food: readEmbedded('site-food-data', { places: [] }),
    review: readEmbedded('site-food-review-data', []),
    places: readEmbedded('site-food-places-data', []),
  };

  const moduleUrl = `${pathToFileURL(SCRIPT_PATH).href}?test=${editorSeq}-${Date.now()}`;
  const mod = await import(moduleUrl);
  mod.initFoodEditor(data.food, data.review, data.places, initOptions);

  const doc = window.document;
  const readDownload = async (filename) => {
    const entry = [...downloads].reverse().find((item) => item.filename === filename);
    assert.ok(entry, `expected a download named ${filename}; got ${downloads.map((item) => item.filename).join(', ') || 'none'}`);
    const blob = blobs.get(entry.url);
    assert.ok(blob, `no captured blob for ${filename} (${entry.url})`);
    return await blob.text();
  };
  const upload = async (id, content, filename, mime = 'application/json') => {
    const input = doc.getElementById(id);
    assert.ok(input, `missing file input #${id}`);
    const file = new File([content], filename, { type: mime });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick(30);
  };
  const storageSnapshot = () => {
    const snapshot = {};
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      snapshot[key] = window.localStorage.getItem(key);
    }
    return snapshot;
  };

  return {
    dom,
    window,
    doc,
    mod,
    data,
    downloads,
    readDownload,
    upload,
    storageSnapshot,
    getStoredState: () => {
      const raw = window.localStorage.getItem(mod.STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    },
    setControl: async (id, value, eventType = 'change') => {
      const node = doc.getElementById(id);
      assert.ok(node, `missing control #${id}`);
      node.value = value;
      node.dispatchEvent(new window.Event(eventType, { bubbles: true }));
      await tick();
    },
    click: (elementOrSelector) => {
      const node = typeof elementOrSelector === 'string' ? doc.querySelector(elementOrSelector) : elementOrSelector;
      assert.ok(node, `missing clickable node ${elementOrSelector}`);
      node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    },
    setCheckbox: (checkbox, checked, shiftKey = false) => {
      assert.ok(checkbox, 'missing checkbox');
      checkbox.checked = checked;
      checkbox.dispatchEvent(new window.MouseEvent('change', { bubbles: true, shiftKey }));
    },
    close: () => {
      URL.createObjectURL = previous.createObjectURL;
      URL.revokeObjectURL = previous.revokeObjectURL;
      globalThis.window = previous.window;
      globalThis.document = previous.document;
      globalThis.localStorage = previous.localStorage;
      window.close();
    },
  };
}

const cards = (ed, selector) => [...ed.doc.querySelectorAll(selector)];
const cardTexts = (ed, selector) => cards(ed, selector).map((card) => card.textContent.replace(/\s+/g, ' ').trim());
const ensure = (condition, message) => assert.ok(condition, message);

const results = [];
const test = async (name, fn) => {
  await fn();
  results.push(name);
  console.log(`ok — ${name}`);
};

/* ── Tests ───────────────────────────────────────────────────── */

await test('classified tab shows food.json places with Immich place thumbnails', async () => {
  const ed = await createEditor();
  try {
    const { doc, data } = ed;
    const baseCount = data.food.places.length;
    assert.ok(baseCount >= 1, 'expected classified places in food.json');
    assert.equal(doc.getElementById('tab-count-classified').textContent, String(baseCount));
    assert.equal(doc.getElementById('tab-count-unresolved').textContent, String(data.review.length));
    assert.equal(doc.getElementById('tab-count-discarded').textContent, '0');
    assert.equal(doc.getElementById('unresolved-view').hidden, false);
    assert.equal(doc.getElementById('places-panel').hidden, true);

    ed.click('#tab-classified');
    assert.equal(doc.getElementById('places-panel').hidden, false);
    assert.equal(doc.getElementById('unresolved-view').hidden, true);
    assert.equal(doc.getElementById('tab-classified').getAttribute('aria-selected'), 'true');

    const placeCards = cards(ed, '#places-list .place-card');
    assert.equal(placeCards.length, baseCount);
    const thumbSrcs = cards(ed, '#places-list .thumb-open img').map((img) => img.getAttribute('src'));
    assert.ok(thumbSrcs.length >= baseCount, 'every classified place should have at least one thumbnail');
    for (const src of thumbSrcs) {
      assert.match(src, /^\/food-places\/[A-Za-z0-9._-]+-[a-f0-9]{12}\.jpg$/);
    }
    assert.ok(placeCards.some((card) => card.querySelectorAll('.thumb-open').length > 1), 'some places should show multiple thumbs');
    ensure(doc.getElementById('editor-stats').textContent.includes(`${baseCount} filled`), 'stats should show filled count');

    // Public place feed shape: no addresses/coords/placeIds/raw asset IDs.
    const forbidden = ['address', 'lat', 'lon', 'latitude', 'longitude', 'placeId', 'placeIds', 'assetIds', 'key'];
    for (const place of data.places) {
      assert.deepEqual(Object.keys(place).sort(), ['city', 'id', 'name', 'source', 'status', 'thumbs']);
      for (const fieldName of forbidden) assert.ok(!(fieldName in place), `public place feed leaked ${fieldName}`);
      for (const src of place.thumbs) assert.match(src, /^\/food-places\//);
    }
    for (const row of data.review) {
      assert.deepEqual(Object.keys(row).sort(), ['city', 'date', 'id', 'kind', 'photos', 'thumbs']);
      for (const fieldName of forbidden) assert.ok(!(fieldName in row), `public review feed leaked ${fieldName}`);
    }
  } finally {
    ed.close();
  }
});

await test('filters and sort apply to both unresolved and classified tabs', async () => {
  const ed = await createEditor();
  try {
    const { doc, data } = ed;
    const baseCount = data.food.places.length;
    const totalUnresolved = data.review.length;
    const overlapCity = [...new Set(data.review.map((row) => row.city).filter(Boolean))].find((city) =>
      data.food.places.some((place) => place.city === city),
    );
    assert.ok(overlapCity, 'expected at least one city shared by both feeds');

    // Unresolved: text search narrows, reset restores.
    await ed.setControl('filter-search', overlapCity, 'input');
    const searched = cards(ed, '#review-list .review-card');
    assert.ok(searched.length > 0 && searched.length < totalUnresolved, `search should narrow unresolved (${searched.length})`);
    ensure(searched.every((card) => card.dataset.city === overlapCity), 'search results should match the city');
    ed.click('#filter-reset');
    assert.equal(cards(ed, '#review-list .review-card').length, totalUnresolved);

    // Kind filter on unresolved.
    await ed.setControl('filter-kind', 'no-gps');
    assert.ok(cards(ed, '#review-list .review-card').length > 0);
    ensure(cards(ed, '#review-list .review-card').every((card) => card.dataset.kind === 'no-gps'), 'kind=no-gps');
    await ed.setControl('filter-kind', 'no-venue');
    ensure(cards(ed, '#review-list .review-card').every((card) => card.dataset.kind === 'no-venue'), 'kind=no-venue');
    await ed.setControl('filter-kind', 'classified');
    assert.equal(cards(ed, '#review-list .review-card').length, 0, 'classified kind should show no unresolved rows');
    ed.click('#filter-reset');

    // City filter on unresolved, then the same filter carries to classified.
    await ed.setControl('filter-city', overlapCity);
    const unresolvedCityCards = cards(ed, '#review-list .review-card');
    assert.ok(unresolvedCityCards.length > 0);
    ensure(unresolvedCityCards.every((card) => card.dataset.city === overlapCity), 'unresolved city filter');
    await ed.setControl('filter-kind', 'all');

    ed.click('#tab-classified');
    const classifiedCityCards = cards(ed, '#places-list .place-card');
    assert.ok(classifiedCityCards.length > 0);
    ensure(classifiedCityCards.every((card) => card.dataset.city === overlapCity), 'classified city filter');
    ed.click('#filter-reset');
    assert.equal(cards(ed, '#places-list .place-card').length, baseCount);

    // Source + status filters on classified; source also on unresolved.
    const sourceCount = (source) =>
      data.food.places.filter((place) => (place.source || 'manual') === source).length;
    const statusCount = (status) => data.food.places.filter((place) => place.status === status).length;
    await ed.setControl('filter-source', 'manual');
    assert.equal(cards(ed, '#places-list .place-card').length, sourceCount('manual'), 'manual source filter');
    await ed.setControl('filter-source', 'immich');
    assert.equal(cards(ed, '#places-list .place-card').length, sourceCount('immich'), 'immich source filter');
    ed.click('#filter-reset');
    await ed.setControl('filter-status', 'want');
    assert.equal(cards(ed, '#places-list .place-card').length, statusCount('want'), 'want status filter');
    await ed.setControl('filter-status', 'been');
    assert.equal(cards(ed, '#places-list .place-card').length, statusCount('been'), 'been status filter');
    ed.click('#filter-reset');
    ed.click('#tab-unresolved');
    await ed.setControl('filter-source', 'immich');
    assert.equal(cards(ed, '#review-list .review-card').length, totalUnresolved);
    await ed.setControl('filter-source', 'timeline');
    assert.equal(cards(ed, '#review-list .review-card').length, 0);
    ed.click('#filter-reset');

    // Date range on both tabs.
    await ed.setControl('filter-date-from', '2026-08-01');
    await ed.setControl('filter-date-to', '2026-08-31');
    const dateRows = cards(ed, '#review-list .review-card');
    assert.ok(dateRows.length > 0);
    ensure(dateRows.every((card) => card.dataset.date.slice(0, 7) === '2026-08'), 'unresolved date range');
    ed.click('#tab-classified');
    const datePlaces = cards(ed, '#places-list .place-card');
    assert.ok(datePlaces.length > 0);
    ensure(datePlaces.every((card) => card.dataset.date.slice(0, 7) === '2026-08'), 'classified date range');
    ed.click('#filter-reset');

    // Exact-day range narrows unresolved rows whose dates match that day.
    ed.click('#tab-unresolved');
    const sampleDay = data.review.find((row) => row.date === '2026-08-26')?.date || data.review[0].date;
    await ed.setControl('filter-date-from', sampleDay);
    await ed.setControl('filter-date-to', sampleDay);
    const exactDayRows = cards(ed, '#review-list .review-card');
    assert.ok(exactDayRows.length > 0);
    ensure(exactDayRows.every((card) => card.dataset.date === sampleDay), 'exact day filter');
    ed.click('#filter-reset');
    ed.click('#tab-classified');

    // Sort by name and photo count.
    await ed.setControl('filter-sort', 'name-asc');
    const names = cards(ed, '#places-list .place-card h3').map((node) => node.textContent);
    const expectedNames = [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    assert.deepEqual(names, expectedNames, 'name sort');
    await ed.setControl('filter-sort', 'photos-desc');
    const photoCounts = cards(ed, '#places-list .place-card').map((card) => Number(card.dataset.photos));
    assert.deepEqual(photoCounts, [...photoCounts].sort((a, b) => b - a), 'photo count sort');
    ed.click('#tab-unresolved');
    await ed.setControl('filter-sort', 'date-asc');
    const dates = cards(ed, '#review-list .review-card').map((card) => card.dataset.date);
    assert.deepEqual(dates, [...dates].sort(), 'unresolved date sort');
  } finally {
    ed.close();
  }
});

await test('select all shown + shift-range + bulk discard + discarded view restore', async () => {
  const ed = await createEditor();
  try {
    const { doc, data } = ed;
    const baseCount = data.food.places.length;
    const firstRow = data.review.find((row) => row.date === '2026-08-26') || data.review[0];
    await ed.setControl('filter-search', firstRow.id, 'input');
    const shown = cards(ed, '#review-list .review-card');
    assert.ok(shown.length > 0);
    ed.click('#select-all-shown');
    assert.match(doc.getElementById('selection-count').textContent, new RegExp(`^${shown.length} selected of ${shown.length} shown$`));
    ensure(cards(ed, '#review-list input[data-select-key]').every((input) => input.checked), 'all shown checkboxes checked');
    ed.click('#bulk-discard');
    assert.equal(cards(ed, '#review-list .review-card').length, 0);
    assert.equal(Number(doc.getElementById('tab-count-discarded').textContent), shown.length);
    ensure(doc.getElementById('editor-stats').textContent.includes('discarded'), 'stats show discarded');

    ed.click('#tab-discarded');
    assert.equal(doc.getElementById('discarded-view').hidden, false);
    const discardedCards = cards(ed, '#discarded-list .is-discarded-card');
    assert.equal(discardedCards.length, shown.length);
    // Restore one card, then the rest via select-all + bulk restore.
    ed.click(discardedCards[0].querySelector('button[data-action="restore-review"]'));
    assert.equal(cards(ed, '#discarded-list .is-discarded-card').length, shown.length - 1);
    if (shown.length > 1) {
      ed.click('#select-all-shown');
      ed.click('#bulk-restore');
    }
    assert.equal(cards(ed, '#discarded-list .is-discarded-card').length, 0);
    assert.equal(Number(doc.getElementById('tab-count-discarded').textContent), 0);

    // Classified: shift-range selection selects the range.
    ed.click('#tab-classified');
    ed.click('#filter-reset');
    const placeCards = cards(ed, '#places-list .place-card');
    const firstCheckbox = placeCards[0].querySelector('input[data-select-key]');
    const thirdCheckbox = placeCards[2].querySelector('input[data-select-key]');
    ed.setCheckbox(firstCheckbox, true);
    ed.setCheckbox(thirdCheckbox, true, true);
    assert.match(doc.getElementById('selection-count').textContent, new RegExp(`^3 selected of ${baseCount} shown$`));
    ensure(
      cards(ed, '#places-list .place-card')
        .slice(0, 3)
        .every((card) => card.querySelector('input[data-select-key]').checked),
      'shift-range selects first three place cards',
    );
    ed.click('#clear-selection');
    assert.match(doc.getElementById('selection-count').textContent, /^0 selected/);
  } finally {
    ed.close();
  }
});

await test('bulk actions set city, status and note on classified places', async () => {
  const ed = await createEditor();
  try {
    const { doc } = ed;
    const baseCount = ed.data.food.places.length;
    ed.click('#tab-classified');
    const selectPlaceBySearch = async (name) => {
      ed.click('#filter-reset');
      await ed.setControl('filter-search', name, 'input');
      const card = doc.querySelector('#places-list .place-card');
      assert.ok(card, `expected place ${name}`);
      ed.setCheckbox(card.querySelector('input[data-select-key]'), true);
      return card;
    };

    await selectPlaceBySearch('Marathi');
    await ed.setControl('bulk-city', 'Montreal', 'input');
    ed.click('#bulk-apply-city');
    let card = await selectPlaceBySearch('Marathi');
    ensure(card.dataset.city === 'Montreal', 'bulk city');
    await ed.setControl('bulk-status', 'want');
    ed.click('#bulk-apply-status');
    card = await selectPlaceBySearch('Marathi');
    assert.equal(card.dataset.status, 'want');
    card = await selectPlaceBySearch('Marathi');
    await ed.setControl('bulk-note', 'spicy', 'input');
    ed.click('#bulk-apply-note');
    card = await selectPlaceBySearch('Marathi');
    ensure(card.textContent.includes('spicy'), 'bulk note');
    ed.click('#filter-reset');
  } finally {
    ed.close();
  }
});

await test('per-photo discard, lightbox and restore photo', async () => {
  const ed = await createEditor();
  try {
    const { doc, window } = ed;
    ed.click('#tab-classified');
    const cardWithThumbs = cards(ed, '#places-list .place-card').find(
      (card) => card.querySelectorAll('.thumb-open').length >= 2 && card.querySelector('.thumb-discard'),
    );
    assert.ok(cardWithThumbs, 'expected a place with >= 2 thumbnails');
    const placeName = cardWithThumbs.querySelector('h3').textContent;
    const before = cardWithThumbs.querySelectorAll('.thumb-open').length;

    // Lightbox opens, steps and closes with Escape.
    const thumbButtons = [...cardWithThumbs.querySelectorAll('.thumb-open')];
    const firstSrc = thumbButtons[0].dataset.src;
    const secondSrc = thumbButtons[1].dataset.src;
    ed.click(thumbButtons[0]);
    assert.equal(doc.getElementById('lightbox').hidden, false);
    assert.equal(doc.getElementById('lightbox-img').getAttribute('src'), firstSrc);
    ensure(doc.getElementById('lightbox-caption').textContent.includes(placeName), 'lightbox caption names place');
    ed.click('#lightbox-next');
    assert.equal(doc.getElementById('lightbox-img').getAttribute('src'), secondSrc);
    doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(doc.getElementById('lightbox').hidden, true);

    // Mark one photo as garbage.
    const discardButton = cardWithThumbs.querySelector('.thumb-discard');
    const photoKey = discardButton.dataset.photoKey;
    assert.match(photoKey, /^[a-f0-9]{12}$/);
    ed.click(discardButton);
    const afterCard = [...doc.querySelectorAll('#places-list .place-card')].find(
      (card) => card.querySelector('h3')?.textContent === placeName,
    );
    assert.ok(afterCard, 'place remains after photo discard');
    assert.equal(afterCard.querySelectorAll('.thumb-open').length, before - 1);
    assert.equal(Number(doc.getElementById('tab-count-discarded').textContent), 1);

    // Restore it from the Discarded view.
    ed.click('#tab-discarded');
    const discardedPhotoCard = cards(ed, '#discarded-list .is-discarded-card').find((card) =>
      card.textContent.includes(placeName),
    );
    assert.ok(discardedPhotoCard, 'photo discard appears in Discarded view');
    ed.click(discardedPhotoCard.querySelector('button[data-action="restore-photo"]'));
    assert.equal(Number(doc.getElementById('tab-count-discarded').textContent), 0);
    ed.click('#tab-classified');
    const restoredCard = [...doc.querySelectorAll('#places-list .place-card')].find(
      (card) => card.querySelector('h3')?.textContent === placeName,
    );
    assert.equal(restoredCard.querySelectorAll('.thumb-open').length, before);
  } finally {
    ed.close();
  }
});

await test('discard export/import, localStorage persistence and unknown discarded ids', async () => {
  const ed = await createEditor();
  let snapshot;
  let expectedRowId;
  let expectedPhotoKey;
  let exported;
  try {
    const { doc, data, window } = ed;
    // Discard the first unresolved row using its quick X action.
    const firstRow = data.review.find((row) => row.date === '2026-08-26') || data.review[0];
    await ed.setControl('filter-search', firstRow.id, 'input');
    const reviewCard = doc.querySelector('#review-list .review-card');
    expectedRowId = reviewCard.dataset.cardId;
    ed.click(reviewCard.querySelector('button[data-action="discard-review"]'));
    ed.click('#filter-reset');

    // Discard one classified photo.
    ed.click('#tab-classified');
    const thumbDiscard = doc.querySelector('#places-list .thumb-discard');
    assert.ok(thumbDiscard, 'need a classified photo with a discard token');
    expectedPhotoKey = thumbDiscard.dataset.photoKey;
    ed.click(thumbDiscard);

    ed.click('#export-discard');
    exported = await ed.readDownload('discard.json');
    const parsed = JSON.parse(exported);
    assert.deepEqual(Object.keys(parsed).sort(), ['assetIds', 'rows']);
    assert.deepEqual(parsed.assetIds, [expectedPhotoKey]);
    assert.deepEqual(parsed.rows, [expectedRowId]);

    const stored = ed.getStoredState();
    assert.deepEqual(stored.discard.rows, [expectedRowId]);
    assert.deepEqual(stored.discard.assetIds, [expectedPhotoKey]);
    snapshot = ed.storageSnapshot();

    // Importing a discard file merges ids and shows unknown entries in the Discarded view.
    await ed.upload(
      'discard-file-input',
      JSON.stringify({ assetIds: ['deadbeef1234'], rows: ['review-imported'] }),
      'discard.json',
    );
    ensure(doc.getElementById('editor-status').textContent.includes('Imported discard.json'), 'import status');
    const mergedExport = JSON.parse(
      await (async () => {
        ed.click('#export-discard');
        return await ed.readDownload('discard.json');
      })(),
    );
    assert.deepEqual(mergedExport.rows, ['review-imported', expectedRowId].sort());
    assert.deepEqual(mergedExport.assetIds, [expectedPhotoKey, 'deadbeef1234'].sort());
    ed.click('#tab-discarded');
    const discardedText = doc.getElementById('discarded-list').textContent;
    ensure(discardedText.includes('review-imported'), 'unknown discarded row id shown');
    ensure(discardedText.includes('deadbeef1234'), 'unknown discarded asset id shown');
  } finally {
    ed.close();
  }

  // A fresh page with the persisted localStorage keeps the same discards.
  const ed2 = await createEditor(snapshot);
  try {
    const { doc } = ed2;
    assert.equal(Number(doc.getElementById('tab-count-discarded').textContent), 2);
    ed2.click('#tab-classified');
    const hiddenPhotoKey = expectedPhotoKey;
    assert.ok(
      !cards(ed2, '#places-list .thumb-discard').some((button) => button.dataset.photoKey === hiddenPhotoKey),
      'discarded photo stays hidden after reload',
    );
  } finally {
    ed2.close();
  }

  // Invalid discard JSON shows an error and changes nothing.
  const ed3 = await createEditor(snapshot);
  try {
    await ed3.upload('discard-file-input', '{not json', 'discard.json');
    ensure(ed3.doc.getElementById('editor-status').classList.contains('is-error'), 'invalid discard file error');
  } finally {
    ed3.close();
  }
});

await test('exports respect discards and keep public schema clean', async () => {
  const ed = await createEditor();
  try {
    const { doc } = ed;
    const baseCount = ed.data.food.places.length;
    ed.click('#tab-classified');

    // Make Marathi want + note + city.
    await ed.setControl('filter-search', 'Marathi', 'input');
    let card = doc.querySelector('#places-list .place-card');
    ed.setCheckbox(card.querySelector('input[data-select-key]'), true);
    await ed.setControl('bulk-city', 'Montreal', 'input');
    ed.click('#bulk-apply-city');
    card = doc.querySelector('#places-list .place-card');
    ed.setCheckbox(card.querySelector('input[data-select-key]'), true);
    await ed.setControl('bulk-status', 'want');
    ed.click('#bulk-apply-status');
    card = doc.querySelector('#places-list .place-card');
    ed.setCheckbox(card.querySelector('input[data-select-key]'), true);
    await ed.setControl('bulk-note', 'worth the trip', 'input');
    ed.click('#bulk-apply-note');

    // Discard Pizza Hut.
    ed.click('#filter-reset');
    await ed.setControl('filter-search', 'Pizza Hut', 'input');
    card = doc.querySelector('#places-list .place-card');
    assert.ok(card);
    ed.setCheckbox(card.querySelector('input[data-select-key]'), true);
    ed.click('#bulk-discard');
    assert.equal(cards(ed, '#places-list .place-card').length, 0);
    ed.click('#filter-reset');

    ed.click('#export-food');
    const food = JSON.parse(await ed.readDownload('food.json'));
    assert.equal(food.places.length, baseCount - 1);
    assert.ok(!food.places.some((place) => place.id === 'pizza-hut'), 'discarded place excluded from food.json');
    const marathi = food.places.find((place) => place.name === 'Marathi');
    assert.ok(marathi, 'edited place present');
    assert.equal(marathi.status, 'want');
    assert.equal(marathi.city, 'Montreal');
    assert.equal(marathi.note, 'worth the trip');
    const publicKeys = ['area', 'city', 'cuisine', 'firstVisit', 'id', 'lastVisit', 'link', 'name', 'note', 'sample', 'source', 'status'];
    for (const place of food.places) {
      assert.deepEqual(Object.keys(place).sort(), publicKeys, 'food.json public schema');
      for (const forbidden of ['address', 'lat', 'lon', 'latitude', 'longitude', 'placeId', 'assetIds']) {
        assert.ok(!(forbidden in place), `food.json leaked ${forbidden}`);
      }
    }

    ed.click('#export-beli');
    const beli = await ed.readDownload('beli-import.csv');
    ensure(beli.startsWith('name,address,city,first_visit,last_visit,status,note\n'));
    assert.ok(!beli.includes('Pizza Hut'), 'discarded place excluded from Beli CSV');
    ensure(beli.includes('Marathi'), 'Marathi kept in Beli CSV');

    ed.click('#export-want');
    const want = await ed.readDownload('google-maps-want.csv');
    ensure(want.startsWith('name,address\n'));
    ensure(want.includes('Marathi'), 'want CSV includes want place');
    ensure(!want.includes('Pizza Hut'), 'want CSV excludes discarded place');
  } finally {
    ed.close();
  }
});

await test('quick keys (X discard, Enter edit), reset and advanced CSV upload still work', async () => {
  const ed = await createEditor();
  try {
    const { doc, window, data } = ed;
    const baseCount = data.food.places.length;
    // X discards a focused card.
    const card = doc.querySelector('#review-list .review-card');
    const rowId = card.dataset.cardId;
    card.focus();
    card.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', bubbles: true }));
    assert.equal(Number(doc.getElementById('tab-count-discarded').textContent), 1);
    ed.click('#tab-discarded');
    const discarded = doc.querySelector('#discarded-list .is-discarded-card');
    assert.equal(discarded.dataset.cardId, rowId);
    discarded.focus();
    discarded.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', bubbles: true }));
    assert.equal(Number(doc.getElementById('tab-count-discarded').textContent), 0);

    // Enter opens the edit form for a classified place.
    ed.click('#tab-classified');
    const placeCard = doc.querySelector('#places-list .place-card');
    const placeName = placeCard.querySelector('h3').textContent;
    placeCard.focus();
    placeCard.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.equal(doc.getElementById('form-title').textContent, 'Edit place');
    assert.equal(doc.getElementById('place-name').value, placeName);

    // Advanced private review CSV upload replaces the unresolved list.
    const csv = [
      'kind,date,photos,city,lat,lon,reason,timeline_source,place_id,semantic_type',
      'no-gps,2026-01-02,1,,,,no GPS in EXIF,,,',
      'no-venue,2026-01-03,2,Testville,10.0,10.0,no venue name,,,',
    ].join('\n');
    await ed.upload('review-file-input', csv, 'food-review.csv', 'text/csv');
    ed.click('#tab-unresolved');
    assert.equal(cards(ed, '#review-list .review-card').length, 2);
    ensure(doc.getElementById('review-file-info').textContent.includes('private CSV'), 'CSV source label');
    assert.equal(doc.getElementById('tab-count-unresolved').textContent, '2');
    ed.click('#restore-preloaded');
    assert.equal(cards(ed, '#review-list .review-card').length, data.review.length);

    // Reset to site data restores the 26 classified places.
    ed.click('#reset-site');
    assert.equal(cards(ed, '#places-list .place-card').length, baseCount);
  } finally {
    ed.close();
  }
});

await test('find restaurant on an unresolved card autofills, saves private fields and keeps exports clean', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        source: 'google-places',
        cached: false,
        results: [
          {
            id: 'ChIJ-lookup-test',
            source: 'google',
            name: 'Lookup Test Kitchen',
            address: '99 Test Street, Scarborough, ON A1B 2C3, Canada',
            city: 'Toronto',
            area: 'Scarborough',
            cuisine: 'Sri Lankan',
            type: 'Sri Lankan restaurant',
            lat: 10.123456,
            lon: 20.654321,
            placeId: 'ChIJ-lookup-test',
          },
        ],
      }),
    };
  };
  const ed = await createEditor(null, {
    lookupEndpoint: 'https://food-api.matheesan.ca/lookup',
    fetchImpl,
  });
  try {
    const { doc, window, data } = ed;
    const baseCount = data.food.places.length;
    const totalUnresolved = data.review.length;
    const markhamCard = cards(ed, '#review-list .review-card').find((card) => card.dataset.city === 'Markham');
    assert.ok(markhamCard, 'expected an unresolved card with a city hint');

    ed.click(markhamCard.querySelector('button[data-action="find-review"]'));
    assert.equal(doc.getElementById('form-title').textContent, 'New place from unresolved item');
    assert.equal(doc.getElementById('lookup-city').value, 'Markham');
    assert.equal(doc.activeElement?.id, 'lookup-query', 'find restaurant focuses the lookup query');

    const query = doc.getElementById('lookup-query');
    query.value = 'Lookup Test';
    query.dispatchEvent(new window.Event('input', { bubbles: true }));
    ed.click('#lookup-search');
    await tick(20);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://food-api.matheesan.ca/lookup');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(calls[0].body, { query: 'Lookup Test', city: 'Markham', mode: 'find' });

    const results = doc.getElementById('lookup-results');
    ensure(results.textContent.includes('Lookup Test Kitchen'), 'lookup result name shown');
    ensure(results.textContent.includes('99 Test Street'), 'lookup result address shown');
    ensure(results.textContent.includes('Scarborough'), 'lookup result area shown');
    ensure(results.textContent.includes('Sri Lankan'), 'lookup result cuisine shown');
    ensure(results.textContent.includes('10.12346, 20.65432'), 'lookup result coordinates shown');
    const resultButton = doc.querySelector('#lookup-results button[data-action="pick-lookup"]');
    assert.ok(resultButton, 'expected a clickable lookup result');
    ed.click(resultButton);

    assert.equal(doc.getElementById('place-name').value, 'Lookup Test Kitchen');
    assert.equal(doc.getElementById('place-address').value, '99 Test Street, Scarborough, ON A1B 2C3, Canada');
    assert.equal(doc.getElementById('place-city').value, 'Toronto');
    assert.equal(doc.getElementById('place-area').value, 'Scarborough');
    assert.equal(doc.getElementById('place-cuisine').value, 'Sri Lankan');
    ensure(doc.getElementById('form-status').textContent.includes('Filled from Google Places'), 'form status confirms fill');

    doc.getElementById('place-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(Number(doc.getElementById('tab-count-unresolved').textContent), totalUnresolved - 1);
    assert.equal(Number(doc.getElementById('tab-count-classified').textContent), baseCount + 1);
    const stored = ed.getStoredState();
    const saved = stored.places.find((place) => place.name === 'Lookup Test Kitchen');
    assert.ok(saved, 'saved place in localStorage');
    assert.equal(saved.address, '99 Test Street, Scarborough, ON A1B 2C3, Canada');
    assert.equal(saved.googlePlaceId, 'ChIJ-lookup-test');
    assert.equal(saved.lat, 10.123456);
    assert.equal(saved.lon, 20.654321);

    const recent = JSON.parse(window.localStorage.getItem('matheesan-food-editor-lookups-v1'));
    assert.equal(recent[0].name, 'Lookup Test Kitchen', 'picked result remembered locally');
    assert.ok(doc.getElementById('lookup-clear-recent').hidden === false, 'clear recent is available');

    ed.click('#export-food');
    const food = JSON.parse(await ed.readDownload('food.json'));
    assert.equal(food.places.length, baseCount + 1);
    const exported = food.places.find((place) => place.name === 'Lookup Test Kitchen');
    assert.ok(exported, 'picked place present in food.json');
    const publicKeys = ['area', 'city', 'cuisine', 'firstVisit', 'id', 'lastVisit', 'link', 'name', 'note', 'sample', 'source', 'status'];
    assert.deepEqual(Object.keys(exported).sort(), publicKeys, 'food.json public schema');
    for (const forbidden of ['address', 'lat', 'lon', 'latitude', 'longitude', 'placeId', 'googlePlaceId']) {
      assert.ok(!(forbidden in exported), `food.json leaked ${forbidden}`);
    }

    ed.click('#export-beli');
    const beli = await ed.readDownload('beli-import.csv');
    ensure(beli.includes('Lookup Test Kitchen') && beli.includes('99 Test Street'), 'Beli CSV keeps the private address');
    ensure(beli.startsWith('name,address,city,first_visit,last_visit,status,note\n'), 'Beli CSV header unchanged');
  } finally {
    ed.close();
  }
});

await test('lookup browses nearby from a private CSV pin, shows OSM fallback notice, and keeps recent lookups', async () => {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.mode === 'nearby' && body.lat === 10.5 && body.lon === 20.5) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          source: 'osm',
          cached: false,
          notice: 'Google Places is unavailable right now; showing OpenStreetMap results.',
          results: [
            {
              id: 'osm:node/1',
              source: 'osm',
              name: 'OSM Diner',
              address: '1 Test St, Testville',
              city: 'Testville',
              area: 'Downtown',
              cuisine: 'Tamil',
              type: 'Restaurant',
              lat: 10.501,
              lon: 20.501,
              placeId: null,
            },
          ],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ source: 'google-places', cached: false, results: [] }) };
  };
  const ed = await createEditor(null, {
    lookupEndpoint: 'https://food-api.matheesan.ca/lookup',
    fetchImpl,
  });
  let snapshot;
  try {
    const { doc, window } = ed;
    const csv = [
      'kind,date,photos,city,lat,lon,reason,timeline_source,place_id,semantic_type',
      'no-venue,2026-01-03,2,Testville,10.5,20.5,no venue name,,,',
    ].join('\n');
    await ed.upload('review-file-input', csv, 'food-review.csv', 'text/csv');
    ed.click('#tab-unresolved');
    assert.equal(cards(ed, '#review-list .review-card').length, 1);
    ed.click(doc.querySelector('#review-list button[data-action="use-review"]'));
    assert.equal(doc.getElementById('lookup-coords').value, '10.50000, 20.50000');
    ensure(doc.getElementById('lookup-context').textContent.includes('private card pin'), 'context mentions the private pin');

    ed.click('#lookup-nearby');
    await tick(20);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { query: '', city: 'Testville', mode: 'nearby', lat: 10.5, lon: 20.5 });
    const results = doc.getElementById('lookup-results');
    ensure(results.textContent.includes('OSM Diner'), 'OSM result shown');
    ensure(results.textContent.includes('OpenStreetMap results'), 'OSM result group shown');
    ensure(results.textContent.includes('showing OpenStreetMap results'), 'fallback notice shown');
    ensure(results.textContent.includes('10.50100, 20.50100'), 'result coordinates shown');

    ed.click(doc.querySelector('#lookup-results button[data-action="pick-lookup"]'));
    assert.equal(doc.getElementById('place-name').value, 'OSM Diner');
    assert.equal(doc.getElementById('place-address').value, '1 Test St, Testville');
    assert.equal(doc.getElementById('place-city').value, 'Testville');
    assert.equal(doc.getElementById('place-area').value, 'Downtown');
    assert.equal(doc.getElementById('place-cuisine').value, 'Tamil');
    doc.getElementById('place-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    const saved = ed.getStoredState().places.find((place) => place.name === 'OSM Diner');
    assert.ok(saved, 'OSM pick saved');
    assert.equal(saved.lat, 10.501);
    assert.equal(saved.lon, 20.501);
    assert.equal(saved.lookupSource, 'osm');
    snapshot = ed.storageSnapshot();
    assert.ok(window.localStorage.getItem('matheesan-food-editor-lookups-v1')?.includes('OSM Diner'));
  } finally {
    ed.close();
  }

  // Reopen with the same browser storage: recent lookups show before any search and refill the form.
  const ed2 = await createEditor(snapshot, {
    lookupEndpoint: 'https://food-api.matheesan.ca/lookup',
    fetchImpl,
  });
  try {
    const { doc } = ed2;
    ed2.click('#add-place');
    const results = doc.getElementById('lookup-results');
    ensure(results.textContent.includes('Recent lookups'), 'recent lookups section shown');
    const recentButton = [...doc.querySelectorAll('#lookup-results button[data-action="pick-lookup"]')].find((button) =>
      button.textContent.includes('OSM Diner'),
    );
    assert.ok(recentButton, 'recent OSM Diner shown');
    ed2.click(recentButton);
    assert.equal(doc.getElementById('place-name').value, 'OSM Diner');
    assert.equal(doc.getElementById('place-city').value, 'Testville');
    assert.equal(doc.getElementById('place-address').value, '1 Test St, Testville');
    ed2.click('#lookup-clear-recent');
    assert.equal(doc.getElementById('lookup-clear-recent').hidden, true);
    ensure(!doc.getElementById('lookup-results').textContent.includes('Recent lookups'), 'recent lookups cleared');
  } finally {
    ed2.close();
  }
});

await test('lookup errors are shown without breaking manual editing', async () => {
  const ed = await createEditor(null, {
    lookupEndpoint: 'https://food-api.matheesan.ca/lookup',
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Lookup failed. Try again or type the details manually.' }),
    }),
  });
  try {
    const { doc, window } = ed;
    ed.click('#add-place');
    const query = doc.getElementById('lookup-query');
    query.value = 'Sahan';
    query.dispatchEvent(new window.Event('input', { bubbles: true }));
    ed.click('#lookup-search');
    await tick(20);
    const status = doc.getElementById('lookup-status');
    ensure(status.classList.contains('is-error'), 'lookup error is styled as an error');
    ensure(status.textContent.includes('Lookup failed'), 'lookup error message shown');

    // Manual entry still works after a failed lookup.
    doc.getElementById('place-name').value = 'Manual Place';
    doc.getElementById('place-city').value = 'Toronto';
    doc.getElementById('place-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    const saved = ed.getStoredState().places.find((place) => place.name === 'Manual Place');
    assert.ok(saved, 'manual place saved after lookup error');
  } finally {
    ed.close();
  }
});

console.log(`\n${results.length} editor DOM harness test(s) passed.`);

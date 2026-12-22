/**
 * food-api/server.mjs — tiny HTTP proxy for the /food/editor/ restaurant lookup.
 *
 * Routes:
 *   GET  /health   { ok, googleConfigured, googleAvailable, ... }
 *   POST /lookup   body { query, city?, area?, lat?, lon?, mode?, radius? }
 *
 * CORS is restricted to the matheesan.ca site origins (plus localhost for local
 * development). The Google Places key is read server-side and never returned.
 * Lookup requests are POSTed as JSON so search terms and any private card
 * coordinates stay out of access-log URLs.
 */

import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_ORIGINS, LookupError, createLookupService } from './lookup.mjs';

const MAX_BODY_BYTES = 4096;
const DEFAULT_RATE_LIMIT = 180;
const DEFAULT_RATE_WINDOW_MS = 10 * 60 * 1000;
const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

/** Read KEY=VALUE lines from the private food env file (used for local runs). */
export function loadFoodEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (!env.GOOGLE_PLACES_API_KEY) {
    const file = env.FOOD_ENV_FILE || join(env.HOME || homedir(), '.config', 'matheesan-food', 'env');
    if (existsSync(file)) {
      try {
        for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
          if (!match) continue;
          const key = match[1];
          let value = match[2].trim();
          if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
          }
          if (!env[key]) env[key] = value;
        }
      } catch {
        // unreadable env file: continue with the process environment
      }
    }
  }
  return env;
}

export function createOriginChecker(env = process.env) {
  const exact = new Set(
    (env.FOOD_LOOKUP_ALLOWED_ORIGINS || DEFAULT_ORIGINS.join(','))
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
  const allowLocalhost = env.FOOD_LOOKUP_ALLOW_LOCALHOST !== '0';
  return (origin) => {
    if (typeof origin !== 'string' || !origin) return false;
    if (exact.has(origin)) return true;
    return allowLocalhost && LOCALHOST_ORIGIN_RE.test(origin);
  };
}

const corsHeaders = (origin) => ({
  'access-control-allow-origin': origin,
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
  vary: 'Origin',
});

const baseHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const sendJson = (res, status, body, origin) => {
  if (res.writableEnded) return;
  res.writeHead(status, { ...baseHeaders, ...(origin ? corsHeaders(origin) : {}) });
  res.end(JSON.stringify(body));
};

const cleanIp = (value) => {
  const text = String(value ?? '').split(',')[0].trim();
  if (!text) return '';
  return text.replace(/^::ffff:/, '');
};

export function clientIp(req) {
  const real = cleanIp(req.headers['x-real-ip']);
  if (real) return real;
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (forwarded.length) return cleanIp(forwarded[forwarded.length - 1]);
  return cleanIp(req.socket?.remoteAddress || '') || 'unknown';
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new LookupError(413, 'Request body is too large.'));
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(new LookupError(413, 'Request body is too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => reject(new LookupError(400, 'Could not read request body.')));
  });

export function createLookupServer({
  env = process.env,
  fetchImpl,
  now = () => Date.now(),
  sleep,
  log = (...args) => console.error(...args),
  cacheFile,
} = {}) {
  const service = createLookupService({
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    now,
    ...(sleep ? { sleep } : {}),
    log,
    cacheFile: cacheFile !== undefined ? cacheFile : env.FOOD_LOOKUP_CACHE_FILE || null,
  });
  const originAllowed = createOriginChecker(env);
  const rateLimitMax = Math.max(0, Number(env.FOOD_LOOKUP_RATE_LIMIT ?? DEFAULT_RATE_LIMIT) || 0);
  const rateWindowMs = Math.max(1000, Number(env.FOOD_LOOKUP_RATE_WINDOW_MS ?? DEFAULT_RATE_WINDOW_MS) || DEFAULT_RATE_WINDOW_MS);
  const rateHits = new Map();

  const hitRateLimit = (ip) => {
    if (rateLimitMax <= 0) return { allowed: true, retryAfter: 0 };
    const time = now();
    const list = (rateHits.get(ip) || []).filter((stamp) => time - stamp < rateWindowMs);
    if (list.length >= rateLimitMax) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((rateWindowMs - (time - list[0])) / 1000)) };
    }
    list.push(time);
    rateHits.set(ip, list);
    if (rateHits.size > 5000) {
      for (const [key, stamps] of rateHits) {
        const fresh = stamps.filter((stamp) => time - stamp < rateWindowMs);
        if (fresh.length) rateHits.set(key, fresh);
        else rateHits.delete(key);
      }
    }
    return { allowed: true, retryAfter: 0 };
  };

  const server = http.createServer(async (req, res) => {
    const method = String(req.method || '').toUpperCase();
    const url = new URL(req.url || '/', 'http://localhost');
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const originOk = originHeader ? originAllowed(originHeader) : true;
    const allowedOrigin = originHeader && originOk ? originHeader : null;

    if (method === 'OPTIONS') {
      if (originHeader && !originOk) {
        sendJson(res, 403, { error: 'Origin not allowed.' });
        return;
      }
      res.writeHead(204, {
        ...(allowedOrigin ? corsHeaders(allowedOrigin) : { vary: 'Origin' }),
        'content-length': '0',
      });
      res.end();
      return;
    }

    if (url.pathname === '/health' && (method === 'GET' || method === 'HEAD')) {
      const payload = service.health();
      if (method === 'HEAD') {
        res.writeHead(200, { ...baseHeaders, ...(allowedOrigin ? corsHeaders(allowedOrigin) : {}) });
        res.end();
        return;
      }
      sendJson(res, 200, payload, allowedOrigin);
      return;
    }

    if (url.pathname !== '/lookup') {
      sendJson(res, 404, { error: 'Not found.' }, allowedOrigin);
      return;
    }
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Use POST /lookup.' }, allowedOrigin);
      return;
    }
    if (originHeader && !originOk) {
      sendJson(res, 403, { error: 'Origin not allowed.' });
      return;
    }

    const ip = clientIp(req);
    const limit = hitRateLimit(ip);
    if (!limit.allowed) {
      res.setHeader('retry-after', String(limit.retryAfter));
      sendJson(res, 429, { error: 'Too many lookups. Please wait a moment and try again.' }, allowedOrigin);
      return;
    }

    let body;
    try {
      const text = await readBody(req);
      if (!text) throw new LookupError(400, 'Send a JSON lookup request.');
      try {
        body = JSON.parse(text);
      } catch {
        throw new LookupError(400, 'That lookup request was not valid JSON.');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new LookupError(400, 'Send a JSON object with query and/or city.');
      }
    } catch (error) {
      if (error instanceof LookupError) {
        sendJson(res, error.status, { error: error.message }, allowedOrigin);
      } else {
        sendJson(res, 400, { error: 'Could not read request body.' }, allowedOrigin);
      }
      return;
    }

    try {
      const result = await service.lookup(body);
      sendJson(res, 200, result, allowedOrigin);
    } catch (error) {
      if (error instanceof LookupError) {
        sendJson(res, error.status, { error: error.message }, allowedOrigin);
        return;
      }
      log('lookup request failed', error?.name || 'error');
      sendJson(res, 500, { error: 'Lookup failed. Try again or type the details manually.' }, allowedOrigin);
    }
  });

  server.lookupService = service;
  return server;
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const env = loadFoodEnv(process.env);
  const host = env.FOOD_LOOKUP_HOST || '127.0.0.1';
  const port = Number(env.FOOD_LOOKUP_PORT || 8788);
  const cacheFile =
    env.FOOD_LOOKUP_CACHE_FILE || join(env.HOME || homedir(), '.cache', 'matheesan-food-lookup', 'cache.json');
  const server = createLookupServer({ env: { ...env, FOOD_LOOKUP_CACHE_FILE: cacheFile } });
  server.listen(port, host, () => {
    const keyState = env.GOOGLE_PLACES_API_KEY ? 'configured' : 'not configured — OSM fallback';
    console.log(`food lookup proxy listening on http://${host}:${port} (Google Places: ${keyState})`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

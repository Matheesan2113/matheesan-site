#!/usr/bin/env node
/**
 * Submit the live sitemap to IndexNow after a deploy.
 *
 * IndexNow is used by Bing, Yandex, Seznam and Naver. Google does not consume it, but a prompt
 * "did you mean" result in Bing/Copilot is still a loss, and this is the cheapest way to close it.
 * The key file lives in public/ so GitHub Pages can serve it at the site root.
 *
 * Run with --dry-run to print the payload without sending it.
 */

const SITE = 'https://matheesan.ca';
const KEY = '64dbf4ebbcc4d9110b8c470861eeb6bc';
const KEY_LOCATION = `${SITE}/${KEY}.txt`;
const ENDPOINT = 'https://api.indexnow.org/indexnow';
const dryRun = process.argv.includes('--dry-run');

const decode = (value) =>
  value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

const sitemapResponse = await fetch(`${SITE}/sitemap.xml`, { headers: { accept: 'application/xml' } });
if (!sitemapResponse.ok) {
  throw new Error(`Could not read sitemap: ${sitemapResponse.status}`);
}

const sitemap = await sitemapResponse.text();
const urlList = [...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => decode(match[1]));

if (urlList.length === 0) {
  throw new Error('Sitemap contained no URLs.');
}

const payload = {
  host: new URL(SITE).hostname,
  key: KEY,
  keyLocation: KEY_LOCATION,
  urlList,
};

console.log(`IndexNow: ${urlList.length} URLs for ${payload.host}`);
if (dryRun) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

let lastStatus = 0;
for (let attempt = 1; attempt <= 4; attempt += 1) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });
  lastStatus = response.status;

  if (response.ok) {
    console.log(`IndexNow accepted the submission (${response.status}).`);
    process.exit(0);
  }

  console.warn(`IndexNow attempt ${attempt} returned ${response.status}; retrying.`);
  await new Promise((resolve) => setTimeout(resolve, 15_000));
}

throw new Error(`IndexNow rejected the submission after 4 attempts (last status ${lastStatus}).`);

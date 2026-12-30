#!/usr/bin/env node
/**
 * Opt-in IndexNow URL submission script for https://lody.ai.
 *
 * Requires an IndexNow key supplied via INDEXNOW_KEY (never committed to git)
 * and a matching verification file at public/<INDEXNOW_KEY>.txt deployed at
 * https://lody.ai/<INDEXNOW_KEY>.txt.
 *
 * Defaults to dry-run mode. Pass --submit to POST batches to api.indexnow.org.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SITE_URL } from '../lib/site-url.mjs';

const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
const INDEXNOW_BATCH_SIZE = 10_000;
const KEY_PATTERN = /^[a-zA-Z0-9-]{8,128}$/u;

export function collectSitemapUrls(publicDir) {
  const urls = new Set();
  for (const name of readdirSync(publicDir).sort()) {
    if (!/^sitemap-[a-z-]+\.xml$/u.test(name)) continue;
    const xml = readFileSync(path.join(publicDir, name), 'utf8');
    for (const match of xml.matchAll(/<loc>([^<]+)<\/loc>/gu)) {
      urls.add(match[1].trim());
    }
  }
  return [...urls].sort();
}

export function buildIndexNowPayloads({ host, key, keyLocation, urls }) {
  if (!KEY_PATTERN.test(key)) {
    throw new Error('INDEXNOW_KEY must be 8–128 alphanumeric or hyphen characters');
  }
  const payloads = [];
  for (let i = 0; i < urls.length; i += INDEXNOW_BATCH_SIZE) {
    payloads.push({
      host,
      key,
      keyLocation,
      urlList: urls.slice(i, i + INDEXNOW_BATCH_SIZE),
    });
  }
  return payloads;
}

async function main() {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const publicDir = path.join(packageRoot, 'public');
  const submit = process.argv.includes('--submit');
  const key = process.env.INDEXNOW_KEY?.trim() ?? '';
  const urls = collectSitemapUrls(publicDir);

  if (urls.length === 0) {
    throw new Error(
      'No sitemap URLs found under public/sitemap-*.xml. Run pnpm run generate first.'
    );
  }

  if (!key) {
    console.log(
      `IndexNow dry-run: found ${urls.length} sitemap URLs. Set INDEXNOW_KEY and place public/<INDEXNOW_KEY>.txt, then re-run with --submit.`
    );
    return;
  }

  const keyFile = path.join(publicDir, `${key}.txt`);
  if (!existsSync(keyFile)) {
    throw new Error(
      `Missing IndexNow verification file ${path.relative(packageRoot, keyFile)} (must contain the exact key).`
    );
  }

  const host = new URL(SITE_URL).host;
  const keyLocation = `${SITE_URL}/${key}.txt`;
  const payloads = buildIndexNowPayloads({ host, key, keyLocation, urls });

  if (!submit) {
    console.log(
      `IndexNow dry-run: ready to submit ${urls.length} URLs in ${payloads.length} batch(es) using ${keyLocation}. Pass --submit to send.`
    );
    return;
  }

  for (const [index, payload] of payloads.entries()) {
    const response = await fetch(INDEXNOW_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `IndexNow batch ${index + 1}/${payloads.length} failed with HTTP ${response.status}: ${body}`
      );
    }
    console.log(
      `IndexNow batch ${index + 1}/${payloads.length} submitted (${payload.urlList.length} URLs, HTTP ${response.status}).`
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

#!/usr/bin/env node
/**
 * IndexNow URL submission script for https://lody.ai.
 *
 * Uses INDEXNOW_KEY if set, or auto-discovers the committed public verification
 * file `public/<32-hex-key>.txt` (deployed at `https://lody.ai/<key>.txt`, which
 * is intentionally public per the IndexNow protocol).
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
const COMMITTED_KEY_FILE_PATTERN = /^([0-9a-f]{32})\.txt$/u;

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

export function resolveIndexNowKey(publicDir, envKey = '') {
  const explicit = envKey.trim();
  if (explicit) {
    if (!KEY_PATTERN.test(explicit)) {
      throw new Error('INDEXNOW_KEY must be 8–128 alphanumeric or hyphen characters');
    }
    const keyFile = path.join(publicDir, `${explicit}.txt`);
    if (!existsSync(keyFile)) {
      throw new Error(
        `Missing IndexNow verification file ${path.basename(keyFile)} (must contain the exact key).`
      );
    }
    const content = readFileSync(keyFile, 'utf8').trim();
    if (content !== explicit) {
      throw new Error(
        `IndexNow verification file ${path.basename(keyFile)} content does not match INDEXNOW_KEY.`
      );
    }
    return { key: explicit, keyFile };
  }

  const matches = [];
  for (const name of readdirSync(publicDir).sort()) {
    const match = COMMITTED_KEY_FILE_PATTERN.exec(name);
    if (!match) continue;
    const key = match[1];
    const keyFile = path.join(publicDir, name);
    const content = readFileSync(keyFile, 'utf8').trim();
    if (content !== key) {
      throw new Error(
        `IndexNow verification file ${name} content must match its filename key (${key}).`
      );
    }
    matches.push({ key, keyFile });
  }

  if (matches.length > 1) {
    throw new Error(
      `Multiple IndexNow key files found in public/: ${matches.map((m) => path.basename(m.keyFile)).join(', ')}. Keep only one or set INDEXNOW_KEY.`
    );
  }
  return matches[0] ?? null;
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
  const urls = collectSitemapUrls(publicDir);

  if (urls.length === 0) {
    throw new Error(
      'No sitemap URLs found under public/sitemap-*.xml. Run pnpm run generate first.'
    );
  }

  const resolved = resolveIndexNowKey(publicDir, process.env.INDEXNOW_KEY ?? '');
  if (!resolved) {
    console.log(
      `IndexNow dry-run: found ${urls.length} sitemap URLs. Set INDEXNOW_KEY and place public/<INDEXNOW_KEY>.txt, then re-run with --submit.`
    );
    return;
  }

  const { key } = resolved;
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

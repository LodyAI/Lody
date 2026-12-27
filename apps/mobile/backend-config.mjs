import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const defaults = {
  CONVEX_URL: 'https://convex.lody.ai',
  CONVEX_SITE_URL: 'https://backend.lody.ai',
  CF_WORKER_URL: 'https://api.lody.ai',
};

function validateHttpsOrigin(key, value) {
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/.test(value))
    throw new Error(`Invalid ${key}: expected an HTTPS origin`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${key}: expected an HTTPS origin`);
  }
  if (
    url.port === '0' ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['', '/'].includes(url.pathname)
  )
    throw new Error(`Invalid ${key}: expected an HTTPS origin without credentials or path`);
  return url.origin;
}

// Local files are data, not shell scripts. Never evaluate substitutions or export secrets.
export function resolveBackendConfig(text = '', environment = process.env) {
  const file = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = line.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (!match) throw new Error('Invalid mobile .env.local assignment');
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1);
    file[match[1]] = value;
  }
  const result = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const raw = (environment[key] ?? file[key] ?? '').trim();
    const value = raw || fallback;
    result[key] = validateHttpsOrigin(key, value);
  }
  // Local self-host can serve Streams separately from the pairing and attachment Worker.
  const streams = (
    environment.LODY_MOBILE_STREAMS_URL ??
    file.LODY_MOBILE_STREAMS_URL ??
    ''
  ).trim();
  if (streams) {
    const origin = validateHttpsOrigin('LODY_MOBILE_STREAMS_URL', streams);
    if (Object.entries(defaults).some(([key, value]) => result[key] === value))
      throw new Error('LODY_MOBILE_STREAMS_URL requires all three self-host origins');
    if (origin !== result.CF_WORKER_URL) result.LODY_MOBILE_STREAMS_URL = origin;
  }
  // Preserve existing production stores; every other endpoint tuple has its own namespace.
  result.STORAGE_SUFFIX = Object.entries(defaults).every(([key, value]) => result[key] === value)
    ? ''
    : '-' + createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 24);
  const webSocket = environment.LODY_LORO_STREAMS_WS_ENABLED ?? file.LODY_LORO_STREAMS_WS_ENABLED;
  result.LORO_STREAMS_WS_ENABLED = webSocket === '1' || webSocket === 'true' ? '1' : '0';
  const rawPostHogKey = (
    environment.POSTHOG_KEY ??
    environment.LODY_POSTHOG_KEY ??
    environment.VITE_PUBLIC_POSTHOG_KEY ??
    file.POSTHOG_KEY ??
    file.LODY_POSTHOG_KEY ??
    file.VITE_PUBLIC_POSTHOG_KEY ??
    ''
  ).trim();
  if (rawPostHogKey && !/^[A-Za-z0-9_-]{1,128}$/.test(rawPostHogKey))
    throw new Error('Invalid POSTHOG_KEY: expected an opaque PostHog project key');
  const rawPostHogHost = (
    environment.POSTHOG_HOST ??
    environment.VITE_PUBLIC_POSTHOG_HOST ??
    file.POSTHOG_HOST ??
    file.VITE_PUBLIC_POSTHOG_HOST ??
    ''
  ).trim();
  result.POSTHOG_KEY = rawPostHogKey;
  result.POSTHOG_HOST = rawPostHogHost ? validateHttpsOrigin('POSTHOG_HOST', rawPostHogHost) : '';
  return result;
}

export function loadBackendConfig() {
  let text = '';
  try {
    text = readFileSync(new URL('.env.local', import.meta.url), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return resolveBackendConfig(text);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(loadBackendConfig()));

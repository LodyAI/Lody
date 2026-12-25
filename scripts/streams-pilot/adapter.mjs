// Compiled next to the iOS selector inside streams-client. Keep SDK URL, grant,
// producer keys and pool identity logical. Never intercept arbitrary global fetch.
const shards = new Set();
for (const [kind, ids] of [
  ['control', 'abc'],
  ['write', 'abcd'],
  ['api', 'ab'],
]) {
  for (const id of ids) shards.add('https://' + kind + '-' + id + '.streams-api-x.loro.dev');
}
shards.add('https://presence.streams-api-x.loro.dev');
for (let i = 1; i <= 32; i++)
  shards.add('https://presence-' + String(i).padStart(2, '0') + '.streams-api-x.loro.dev');

// Renderer and Capacitor remember the last route so the next start skips the
// startup wait. Node has no persistent store here and keeps the wait.
try {
  const store = globalThis.window?.localStorage;
  if (store) streamsRoutes.memory = store;
} catch {
  /* Storage blocked: keep the startup wait. */
}

let installed = false;
function watchNetwork() {
  const changed = () => streamsRoutes.online();
  globalThis.addEventListener?.('online', changed);
  globalThis.navigator?.connection?.addEventListener?.('change', changed);
  // Node has no network change event. Compare locally only, never log addresses.
  const os = globalThis.process?.getBuiltinModule?.('os');
  if (!os) return;
  let previous;
  const timer = setInterval(() => {
    try {
      const current = JSON.stringify(os.networkInterfaces());
      if (previous && current !== previous) changed();
      previous = current;
    } catch {
      /* Restricted host: rely on transport failures and TTL. */
    }
  }, 5000);
  timer.unref?.();
}

// The grant decides, as on iOS. One selector serves the whole process, which
// may hold grants for several workspaces or accounts, and per-user overrides
// can differ. Route only through what EVERY live grant for the managed gateway
// offers; one grant without a route keeps the whole process on the gateway.
// A grant for any other gateway offers nothing, so it also keeps the process direct.
// `owner` identifies the grant holder (one token provider or one read); release it
// when done. `expiresAtMs` is on the local clock.
const offers = new Map();
let nextExpiry = Infinity;
export function configureLodyStreamsRoutes(grant, owner) {
  if (typeof owner !== 'object' || owner === null) throw new TypeError('A grant owner is required');
  let origin = '';
  try {
    origin = new URL(grant?.gatewayBaseUrl).origin;
  } catch {
    // A live grant without a usable gateway offers nothing, so it constrains too.
  }
  if (Number.isFinite(grant?.expiresAtMs))
    offers.set(owner, {
      origin,
      candidates:
        managedGatewayFor(origin) === origin && Array.isArray(grant.routeCandidates)
          ? grant.routeCandidates
          : [],
      expires: grant.expiresAtMs,
    });
  else offers.delete(owner);
  return apply();
}

export function releaseLodyStreamsRoutes(owner) {
  if (offers.delete(owner)) apply();
}

function apply() {
  const now = Date.now();
  let origin;
  let common;
  // Routes every live grant offers stay allowed until the LAST of them expires;
  // the first expiry only re-applies, which can only widen the offer.
  let expires = -Infinity;
  nextExpiry = Infinity;
  for (const [owner, offer] of offers) {
    if (!(offer.expires > now)) {
      offers.delete(owner);
      continue;
    }
    if (origin !== undefined && origin !== offer.origin) common = [];
    origin ??= offer.origin;
    common =
      common === undefined
        ? [...offer.candidates]
        : common.filter((route) => offer.candidates.includes(route));
    expires = Math.max(expires, offer.expires);
    nextExpiry = Math.min(nextExpiry, offer.expires);
  }
  if (origin === undefined || managedGatewayFor(origin) !== origin) return streamsRoutes.reset();
  if ((common.includes('tokyo') || common.includes('gcp')) && !installed) {
    installed = true;
    watchNetwork();
  }
  return streamsRoutes.configure(origin, common, expires, shards, null);
}

// Inert until a grant configures the selector: every call then takes the original path.
function pilot(target) {
  // A holder that expired without closing stops constraining at the next request.
  if (Date.now() >= nextExpiry) void apply();
  if (typeof WebSocket !== 'function' || target.username || target.password || target.hash) return;
  const ws = target.protocol === 'wss:' && target.pathname === '/ds/ws' && !target.search;
  if (
    !ws &&
    !(
      target.protocol === 'https:' &&
      (target.pathname.startsWith('/ds/lody/') || target.pathname.startsWith('/ds/lody-ec/'))
    )
  )
    return;
  const origin = target.origin.replace(/^wss:/, 'https:');
  const gateway = managedGatewayFor(origin);
  if (!gateway || (origin !== gateway && !shards.has(origin))) return;
  return streamsRoutes;
}

export function pilotFetch(original, stream) {
  if (!original || !pilot(stream)) return original;
  return (input, init) => {
    if (typeof input !== 'string' && !(input instanceof URL)) return original(input, init);
    const url = new URL(input);
    return pilot(url)?.fetch(original, url, input, init) ?? original(input, init);
  };
}

// The capability probe and the first socket wait on the same race: share one
// 900 ms budget instead of granting each stage its own.
const startupWaits = new WeakMap();
function waitForStartup(route, decision) {
  let wait = startupWaits.get(decision);
  if (!wait) startupWaits.set(decision, (wait = route.waitForStartup(decision)));
  return wait;
}

export function pilotStartup(url) {
  const route = pilot(new URL(url));
  const decision = route?.refresh();
  return decision && waitForStartup(route, decision);
}

export function pilotSocket(url, original) {
  const route = pilot(new URL(url));
  if (!route) return original;
  return (address, init) => route.webSocketFactory(address, init, original);
}

// The SDK checks GET /ds/ws before it even constructs a WebSocket. Run that
// credential-free capability check through the same bounded startup race.
export async function pilotProbe(original, input, init) {
  const target = new URL(input);
  if (target.protocol !== 'https:') return original(input, init);
  const socket = new URL(target);
  socket.protocol = 'wss:';
  const route = pilot(socket);
  if (!route) return original(input, init);
  const decision = route.refresh();
  if (decision) await waitForStartup(route, decision);
  return route.fetch(original, target, input, init);
}

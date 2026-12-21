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

// The grant decides, as on iOS: route only while the latest grant for the
// managed gateway lists `tokyo`. A grant without it withdraws the offer.
// Every provider in the process shares this selector, and the backend switch
// is global, so the most recently issued grant wins: a stale grant restored
// from another workspace's cache must not undo a newer decision.
let applied;
export function configureLodyStreamsRoutes(grant) {
  let origin;
  try {
    origin = new URL(grant?.gatewayBaseUrl).origin;
  } catch {
    return;
  }
  if (managedGatewayFor(origin) !== origin) return;
  const issued = Number.isFinite(grant.issuedAtMs) ? grant.issuedAtMs : 0;
  if (applied && issued < applied.issued && Date.now() < applied.expires) return;
  applied = { issued, expires: grant.expiresAtMs };
  const candidates = Array.isArray(grant.routeCandidates) ? grant.routeCandidates : undefined;
  if ((candidates?.includes('tokyo') || candidates?.includes('gcp')) && !installed) {
    installed = true;
    watchNetwork();
  }
  return streamsRoutes.configure(origin, candidates, grant.expiresAtMs, shards, null);
}

// Inert until a grant configures the selector: every call then takes the original path.
function pilot(target) {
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

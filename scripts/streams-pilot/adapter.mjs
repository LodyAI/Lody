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

const NETWORK_POLL_MS = 5000;
const NETWORK_DEBOUNCE_MS = 500;
const VIRTUAL_IFACE =
  /^(?:lo\d*|docker\d*|br-[0-9a-f]+|veth\S*|virbr\d*|cni\d*|flannel\S*|kube-\S*|podman\S*|utun\d*|tun\d*|tap\d*|wg\d*|tailscale\d*|zt\S*|awdl\d*|llw\d*|anpi\d*|bridge\d*|gif\d*|stf\d*|vmnet\d*|vboxnet\d*)$/i;

// Normalize global unicast IPv6 addresses to their /64 prefix so RFC 8981
// temporary privacy address rotations on the same network keep the same digest.
function ipv6Prefix64(address) {
  const clean = address.split('%')[0].toLowerCase();
  if (!clean || clean.includes('.')) return null;
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (head.length + tail.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const groups = [...head, ...Array(missing).fill('0'), ...tail].map((part) =>
    Number.parseInt(part, 16)
  );
  if (groups.length !== 8 || groups.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff))
    return null;
  const first = groups[0];
  // Exclude unspecified (::), loopback (::1), link-local (fe80::/10), and multicast (ff00::/8).
  const isZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
  if (isZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return null;
  if ((first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return null;
  return groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':');
}

function stableInterfacesFingerprint(os) {
  const tokens = new Set();
  const interfaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces ?? {})) {
    if (VIRTUAL_IFACE.test(name) || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal || !entry.address) continue;
      if (entry.family === 'IPv4' || entry.family === 4) {
        if (entry.address.startsWith('127.') || entry.address.startsWith('169.254.')) continue;
        tokens.add(name + ':v4:' + entry.address);
      } else if (entry.family === 'IPv6' || entry.family === 6) {
        const prefix = ipv6Prefix64(entry.address);
        if (prefix) tokens.add(name + ':v6:' + prefix);
      }
    }
  }
  return [...tokens].sort().join(',');
}

function probeDefaultRoute(dgram) {
  if (!dgram?.createSocket) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    let socket;
    const finish = (value) => {
      if (done) return;
      done = true;
      try {
        socket?.close();
      } catch {
        /* Ignore close failure on partially initialized socket. */
      }
      resolve(value);
    };
    try {
      socket = dgram.createSocket('udp4');
      socket.unref?.();
      socket.once?.('error', () => finish(null));
      // Ask the OS routing table for the default egress IP; no packet is sent.
      socket.connect(9, '192.0.2.1', (err) => {
        if (err) return finish(null);
        try {
          const addr = socket.address()?.address;
          finish(addr ? 'v4:' + addr : null);
        } catch {
          finish(null);
        }
      });
    } catch {
      finish(null);
    }
  });
}

async function readNetworkFingerprint(dgram, os) {
  const route = await probeDefaultRoute(dgram);
  if (route) return route;
  if (!os) return null;
  try {
    return 'if:' + stableInterfacesFingerprint(os);
  } catch {
    return null;
  }
}

let installed = false;
function watchNetwork() {
  let eventDebounce;
  const scheduleOnline = () => {
    clearTimeout(eventDebounce);
    eventDebounce = setTimeout(() => {
      eventDebounce = undefined;
      streamsRoutes.online();
    }, NETWORK_DEBOUNCE_MS);
    eventDebounce.unref?.();
  };
  globalThis.addEventListener?.('online', scheduleOnline);
  globalThis.navigator?.connection?.addEventListener?.('change', scheduleOnline);
  // Node has no network change event. Compare locally only, never log addresses.
  const getBuiltin = globalThis.process?.getBuiltinModule;
  if (typeof getBuiltin !== 'function') return;
  let dgram;
  let os;
  try {
    dgram = getBuiltin('dgram');
  } catch {
    /* Optional builtin. */
  }
  try {
    os = getBuiltin('os');
  } catch {
    /* Optional builtin. */
  }
  if (!dgram && !os) return;

  let notified;
  let pending;
  let confirmTimer;
  let polling = false;

  const scheduleConfirm = (candidate) => {
    pending = candidate;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      confirmTimer = undefined;
      void (async () => {
        const confirmed = await readNetworkFingerprint(dgram, os);
        if (confirmed === null) return;
        if (confirmed === notified) {
          pending = undefined;
          return;
        }
        if (confirmed === pending) {
          notified = confirmed;
          pending = undefined;
          streamsRoutes.online();
        } else {
          scheduleConfirm(confirmed);
        }
      })();
    }, NETWORK_DEBOUNCE_MS);
    confirmTimer.unref?.();
  };

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const current = await readNetworkFingerprint(dgram, os);
      if (current === null) return;
      if (notified === undefined) {
        notified = current;
        return;
      }
      if (current === notified) {
        pending = undefined;
        clearTimeout(confirmTimer);
        confirmTimer = undefined;
        return;
      }
      if (current === pending && confirmTimer) return;
      scheduleConfirm(current);
    } catch {
      /* Restricted host: rely on transport failures and TTL. */
    } finally {
      polling = false;
    }
  };

  void poll();
  const timer = setInterval(() => void poll(), NETWORK_POLL_MS);
  timer.unref?.();
}

// The grant decides, as on iOS. One selector serves the managed gateway and its
// shards in this process (`pilot()` never intercepts any other origin).
// Security boundary:
// - Owners sharing the same managed gateway intersect their `routeCandidates`,
//   so an account without a proxy offer on that gateway never routes through
//   another account's proxy.
// - Owners for a different valid non-managed origin (e.g. a self-hosted or
//   custom gateway) are scoped separately and never clear or reset the managed
//   gateway's active proxied connections.
// - A live grant without a valid gateway origin fails closed and constrains the
//   managed gateway until it expires or is released.
// `owner` identifies the grant holder (one token provider or one read); release it
// when done. `expiresAtMs` is on the local clock.
const offers = new Map();
let nextExpiry = Infinity;
export function configureLodyStreamsRoutes(grant, owner) {
  if (typeof owner !== 'object' || owner === null) throw new TypeError('A grant owner is required');
  const now = Date.now();
  let origin = '';
  try {
    const parsed = new URL(grant?.gatewayBaseUrl);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin !== 'null') {
      origin = parsed.origin;
    }
  } catch {
    // Missing or invalid gatewayBaseUrl: cannot prove it is another origin, so
    // while live it conservatively constrains the managed gateway.
  }
  if (Number.isFinite(grant?.expiresAtMs) && grant.expiresAtMs > now) {
    const managedGateway = origin ? (managedGatewayFor(origin) ?? null) : '';
    offers.set(owner, {
      origin,
      managedGateway,
      candidates:
        managedGateway === origin && origin !== '' && Array.isArray(grant.routeCandidates)
          ? [...grant.routeCandidates]
          : [],
      expires: grant.expiresAtMs,
    });
  } else {
    offers.delete(owner);
  }
  return apply(now);
}

export function releaseLodyStreamsRoutes(owner) {
  if (offers.delete(owner)) apply();
}

function apply(now = Date.now()) {
  const managedByGateway = new Map();
  let hasUnknownOrigin = false;
  let unknownExpiry = Infinity;
  // Routes every live grant for the managed gateway offers stay allowed until
  // the LAST of them expires; an earlier expiry only prunes that single owner
  // and re-applies the remaining live owners without resetting healthy sockets.
  for (const [owner, offer] of offers) {
    if (!(offer.expires > now)) {
      offers.delete(owner);
      continue;
    }
    // Non-managed valid origins are isolated from the managed gateway selector
    // (`pilot()` bypasses them completely), so they must not clear or reset it.
    if (offer.managedGateway === null) continue;
    if (offer.managedGateway === '') {
      hasUnknownOrigin = true;
      unknownExpiry = Math.min(unknownExpiry, offer.expires);
      continue;
    }
    let group = managedByGateway.get(offer.managedGateway);
    if (!group) {
      group = {
        common: [...offer.candidates],
        expires: offer.expires,
        nextExpiry: offer.expires,
      };
      managedByGateway.set(offer.managedGateway, group);
    } else {
      group.common = group.common.filter((route) => offer.candidates.includes(route));
      group.expires = Math.max(group.expires, offer.expires);
      group.nextExpiry = Math.min(group.nextExpiry, offer.expires);
    }
  }

  nextExpiry = hasUnknownOrigin ? unknownExpiry : Infinity;
  if (managedByGateway.size === 0) return streamsRoutes.reset();
  if (managedByGateway.size > 1) {
    for (const group of managedByGateway.values())
      nextExpiry = Math.min(nextExpiry, group.nextExpiry);
    return streamsRoutes.reset();
  }

  const [[origin, group]] = managedByGateway;
  nextExpiry = Math.min(nextExpiry, group.nextExpiry);
  const common = hasUnknownOrigin ? [] : group.common;
  if ((common.includes('tokyo') || common.includes('gcp')) && !installed) {
    installed = true;
    watchNetwork();
  }
  return streamsRoutes.configure(origin, common, group.expires, shards, null);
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

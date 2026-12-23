import sdk from '@loro-dev/streams-client/package.json' with { type: 'json' };
import crdt from '@loro-dev/streams-crdt/package.json' with { type: 'json' };

const entries = ['mcp', 'cli', 'ui', 'background', 'shared'] as const;
const actions = [
  'session_history',
  'session_status',
  'session_list',
  'session_chat',
  'session_create',
  'export',
  'sync',
  'prefetch',
  'machine_rpc',
  'unknown',
] as const;
const runtimes = ['oneshot', 'daemon', 'renderer', 'worker'] as const;
const platforms = ['macos', 'windows', 'linux', 'web', 'electron', 'unknown'] as const;
const cursorReasons = [
  'empty_store',
  'coverage_failed',
  'pending',
  'deadline',
  'snapshot_cheaper',
  'decode_failed',
] as const;
export type StreamsSource = {
  entry: (typeof entries)[number];
  action: (typeof actions)[number];
};
export type CursorReason = (typeof cursorReasons)[number];
export type StreamsHost = {
  runtime: (typeof runtimes)[number];
  platform: (typeof platforms)[number];
  version?: string;
  /** Local consent generation. Never serialized. Null disables all request context. */
  sharingRevision: () => number | null;
  source: (revision: number) => StreamsSource;
};
type Send = (url: string, init?: RequestInit) => Promise<Response>;
type Shards = Partial<Record<'bootstrap' | 'catchup' | 'largePost' | 'other', readonly string[]>>;
type Options = {
  target: string;
  wsTarget?: string;
  shardUrls?: Shards;
  fetch?: Send;
  action?: 'machine_rpc';
};
const rotationMs = 15 * 60_000;

function diagnosticId() {
  try {
    return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
  } catch {
    return undefined;
  }
}

// One in-memory window per JS realm. Rotate room tokens with it so they
// cannot link requests across two instance windows, even after a clock reset.
let currentWindow: { started: number; revision: number; instance?: string } | undefined;
function attributionWindow(revision: number) {
  const now = Date.now();
  if (
    !currentWindow ||
    revision !== currentWindow.revision ||
    now < currentWindow.started ||
    now - currentWindow.started >= rotationMs
  ) {
    currentWindow = { started: now, revision, instance: diagnosticId() };
  }
  return currentWindow;
}

export function streamsClientHeader(host: StreamsHost): string {
  if (!runtimes.includes(host.runtime) || !platforms.includes(host.platform)) return 'v=1;app=lody';
  const version = host.version;
  const release =
    version &&
    version.length <= 32 &&
    /^\d{1,10}\.\d{1,10}\.\d{1,10}(?:-(?:alpha|beta|rc|nightly|dev|canary)(?:\.\d{1,10})*)?$/u.test(
      version
    )
      ? ';app_version=' + version
      : '';
  return (
    'v=1;app=lody' +
    release +
    ';runtime=' +
    host.runtime +
    ';platform=' +
    host.platform +
    ';sdk=js;sdk_version=' +
    sdk.version +
    ';crdt_version=' +
    crdt.version
  );
}

function requestPhase(url: URL, init: RequestInit & { loroWsCatchup?: boolean }) {
  if (init.loroWsCatchup) return 'ws_catchup';
  if (url.pathname.endsWith('/ds/ws')) return 'ws_probe';
  if (url.pathname.endsWith('/bootstrap')) return 'bootstrap';
  if (url.searchParams.has('live')) return 'live';
  if (init.method === 'HEAD') return 'initial';
  if (/\/snapshot(?:\/[^/]+)?$/u.test(url.pathname)) return 'snapshot';
  if (url.searchParams.has('offset')) return 'catchup';
  return 'initial';
}

// Scoped to one Streams adapter. Never wrap global fetch or token acquisition.
export function createStreamsAttribution(host: StreamsHost, options: Options) {
  const send = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const allowed = new Set<string>();
  const shards = options.shardUrls;
  for (const endpoint of [
    options.target,
    options.wsTarget,
    ...(shards?.bootstrap ?? []),
    ...(shards?.catchup ?? []),
    ...(shards?.largePost ?? []),
    ...(shards?.other ?? []),
  ]) {
    if (!endpoint) continue;
    try {
      const url = new URL(endpoint);
      if (url.protocol === 'wss:') url.protocol = 'https:';
      if (url.protocol === 'ws:') url.protocol = 'http:';
      if (url.protocol === 'https:' || url.protocol === 'http:') allowed.add(url.origin);
    } catch {
      /* A malformed SDK target has no diagnostic authority. */
    }
  }
  const client = streamsClientHeader(host);
  const reasons = new Map<string, CursorReason>();
  let revision: number | null = null;
  const sharing = () => {
    const next = host.sharingRevision();
    if (next !== revision) {
      reasons.clear();
      revision = next;
    }
    return next;
  };
  const cursor = (stream: string, reason?: CursorReason) => {
    if (sharing() === null) return;
    reasons.delete(stream);
    if (reason) {
      if (reasons.size >= 128) reasons.delete(reasons.keys().next().value!);
      reasons.set(stream, reason);
    }
  };

  // Each Repo room gets a separate counter. The WS probe keeps its original
  // adapter-wide fetch identity so the SDK can coalesce simultaneous probes.
  const scoped = (stream?: string, probe = false): Send => {
    let window: ReturnType<typeof attributionWindow> | undefined;
    let sync: string | undefined;
    let attempt = 0;
    return (input, init = {}) => {
      let url: URL;
      try {
        url = new URL(input);
      } catch {
        return send(input, init);
      }
      if (!allowed.has(url.origin) || !url.pathname.includes('/ds/')) return send(input, init);
      const headers = new Headers(init.headers);
      headers.delete('X-Loro-Context');
      headers.delete('X-Loro-Client');
      // GET /snapshot redirects to the current offset. Browser manual redirects
      // are opaque, so leave redirect handling to fetch, without diagnostic headers.
      if (
        (init.method ?? 'GET').toUpperCase() === 'GET' &&
        /\/ds\/[^/]+\/[^/]+\/snapshot$/u.test(url.pathname)
      ) {
        return send(input, { ...init, headers });
      }
      if (client.length <= 512 && /^[A-Za-z0-9=;_.+-]+$/u.test(client))
        headers.set('X-Loro-Client', client);
      const deliver = () =>
        send(input, {
          ...init,
          headers,
          redirect: init.redirect === 'manual' ? 'manual' : 'error',
        });
      const consent = sharing();
      if (consent === null) {
        window = undefined;
        sync = undefined;
        currentWindow = undefined;
        return deliver();
      }
      const { entry, action } = host.source(consent);
      if (!entries.includes(entry) || !actions.includes(action)) return deliver();
      const active = attributionWindow(consent);
      if (active !== window) {
        window = active;
        sync = diagnosticId();
        attempt = 0;
      }
      const phase = probe ? 'snapshot_probe' : requestPhase(url, init);
      const reason = phase === 'bootstrap' && stream ? reasons.get(stream) : undefined;
      const fields = [
        'entry=' + entry,
        'action=' +
          (action === 'sync' && options.action === 'machine_rpc' ? 'machine_rpc' : action),
        'phase=' + phase,
      ];
      if (active.instance) fields.push('instance=' + active.instance);
      if (sync) fields.push('sync=' + sync, 'attempt=' + ++attempt);
      if (reason && cursorReasons.includes(reason)) {
        fields.push('cursor=' + reason);
        if (stream) reasons.delete(stream);
      }
      const context = fields.join(';');
      if (context.length <= 512 && /^[A-Za-z0-9=;_.+-]+$/u.test(context))
        headers.set('X-Loro-Context', context);
      return deliver();
    };
  };
  return {
    fetch: Object.assign(scoped(), { forLoroStream: (stream: string) => scoped(stream) }),
    probe: () => scoped(undefined, true),
    cursor,
  };
}

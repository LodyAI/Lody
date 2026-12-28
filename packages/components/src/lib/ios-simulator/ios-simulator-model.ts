import * as shared from '@lody/shared';

export type SimRuntime = { key: string; name: string; platform: string; version: string };
export type SimFamily = 'iphone' | 'ipad' | 'watch' | 'tv' | 'vision' | 'other';
export type SimError = {
  code: NonNullable<shared.IosSimulatorResponse['error']> | 'timeout';
  message?: string;
};
export type SimViewerState = 'connecting' | 'ready' | 'disconnected' | 'error';
export type SimButton = Extract<shared.IosSimulatorDeviceControl, { kind: 'button' }>['button'];
export type SimTurns = 0 | 1 | 2 | 3;
export type SimControlId =
  | SimButton
  | 'back'
  | 'rotate-left'
  | 'rotate-right'
  | 'shake'
  | 'text'
  | 'appearance'
  | 'open-url';
export type SimDevice = shared.IosSimulatorDevice & {
  runtimeKey: string;
  family: SimFamily;
  state: 'booted' | 'booting' | 'shutdown' | 'shutting-down' | 'unknown';
};
type Op = { udid: string; operationId: string };
type Tr = 'local' | 'remote';
export type SimStatus =
  | { phase: 'idle' }
  | {
      phase: 'preparing';
      udid: string;
      operationId?: string;
      stage: 'preparing' | 'booting' | 'connecting';
    }
  | (Op & { phase: 'ready'; viewerUrl: string; viewerOrigin: string; transport: Tr })
  | (Op & { phase: 'closed'; transport: Tr; message?: string })
  | { phase: 'failed'; udid?: string; operationId?: string; error: SimError };
export type SimDiagnostics = {
  transport: 'webrtc' | 'websocket' | 'connecting';
  codec: 'h264' | 'mjpeg';
  fallbackReason?: 'unsupported' | 'timeout' | 'configuration' | 'negotiation' | 'connection';
};
export type SimScope = {
  accountId?: string;
  workspaceId: string;
  machineId: string;
  sessionId: string;
};

export const IOS_SIMULATOR_TEXT_MAX_LENGTH = 4096;
export const IOS_SIMULATOR_URL_MAX_LENGTH = 2048;
export const IOS_SIMULATOR_CAPTURE_MAX_BYTES = 16 * 1024 * 1024;
export const VIEWER_MSG = 'lody:ios-simulator:';

const PLAT = ['iOS', 'iPadOS', 'watchOS', 'tvOS', 'visionOS'];
const P_ORD = PLAT.map((p) => p.toLowerCase());
const FAMS: SimFamily[] = ['iphone', 'ipad', 'watch', 'tv', 'vision', 'other'];
const FAM_RE: [SimFamily, RegExp][] = [
  ['ipad', /ipad/],
  ['iphone', /iphone|ipod/],
  ['watch', /watch/],
  ['tv', /apple ?tv|\btv\b/],
  ['vision', /vision/],
];
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const col = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const rk = (l: string[], v: string) => (l.includes(v) ? l.indexOf(v) : l.length);
const prefKey = (s: SimScope) =>
  `lody:iosSimulatorSelectedDevice:${s.accountId ?? 'local'}:${s.workspaceId}:${s.machineId}:${s.sessionId}`;

export const getIosSimulatorPanelAvailability = (
  m:
    | { os?: string | null; protocolCapabilities?: shared.MachineProtocolCapabilities }
    | null
    | undefined,
  _mode?: 'plaintext' | 'e2ee'
): 'hidden' | 'upgrade-required' | 'available' =>
  m?.os !== 'darwin'
    ? 'hidden'
    : shared.machineSupportsIosSimulatorProtocol(m)
      ? 'available'
      : 'upgrade-required';

function describeRuntime(rt: string): SimRuntime {
  const idM = /SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)$/.exec(rt);
  const m = idM ?? /^([A-Za-z]+)\s+(\d+(?:\.\d+)*)/.exec(rt.trim());
  if (!m?.[1] || !m[2]) return { key: rt, name: rt, platform: '', version: '' };
  const lo = m[1].toLowerCase();
  const platform = PLAT[P_ORD.indexOf(lo)] ?? (lo === 'xros' ? 'visionOS' : m[1]);
  const version = idM ? m[2].replace(/-/g, '.') : m[2];
  return { key: rt, name: idM ? `${platform} ${version}` : rt.trim(), platform, version };
}

export const toIosSimulatorDeviceEntry = (d: shared.IosSimulatorDevice): SimDevice => {
  const t = `${d.deviceType} ${d.name}`.toLowerCase();
  const st = d.state.toLowerCase().replace(/[\s_-]+/g, '');
  return {
    ...d,
    runtimeKey: d.runtime,
    family: FAM_RE.find(([, re]) => re.test(t))?.[0] ?? 'other',
    state:
      st === 'shuttingdown'
        ? 'shutting-down'
        : /^(booted|booting|shutdown)$/.test(st)
          ? (st as SimDevice['state'])
          : 'unknown',
  };
};

export function toIosSimulatorCatalog(devices: readonly shared.IosSimulatorDevice[]) {
  const rts = new Map<string, SimRuntime>();
  for (const d of devices) if (!rts.has(d.runtime)) rts.set(d.runtime, describeRuntime(d.runtime));
  return { runtimes: [...rts.values()], devices: devices.map(toIosSimulatorDeviceEntry) };
}

export function groupIosSimulatorDevices(
  devices: readonly SimDevice[],
  runtimes: readonly SimRuntime[]
) {
  const rtByKey = new Map(runtimes.map((r) => [r.key, r]));
  const byRt = new Map<string, { runtime: SimRuntime; devices: SimDevice[] }>();
  for (const d of devices) {
    const g = byRt.get(d.runtimeKey) ?? {
      runtime: rtByKey.get(d.runtimeKey) ?? describeRuntime(d.runtimeKey),
      devices: [],
    };
    g.devices.push(d);
    byRt.set(d.runtimeKey, g);
  }
  return [...byRt.values()]
    .map((g) => ({
      ...g,
      devices: g.devices.sort(
        (a, b) =>
          rk(FAMS, a.family) - rk(FAMS, b.family) ||
          col.compare(a.name, b.name) ||
          a.udid.localeCompare(b.udid)
      ),
    }))
    .sort(
      ({ runtime: a }, { runtime: b }) =>
        rk(P_ORD, a.platform.toLowerCase()) - rk(P_ORD, b.platform.toLowerCase()) ||
        col.compare(a.platform, b.platform) ||
        col.compare(b.version, a.version) ||
        col.compare(a.name, b.name)
    );
}

export const statusUdid = (s: SimStatus) => (s.phase === 'idle' ? null : (s.udid ?? null));
export const statusOpId = (s: SimStatus) => (s.phase === 'idle' ? null : (s.operationId ?? null));

export function toIosSimulatorPanelStatus(
  res: shared.IosSimulatorResponse,
  { udid, appOrigin }: { udid?: string; appOrigin: string }
): SimStatus {
  const p = res.preview;
  const fail = (message?: string, code: SimError['code'] = 'failed'): SimStatus => ({
    phase: 'failed',
    udid: p?.udid ?? udid,
    operationId: p?.operationId,
    error: { code, message },
  });
  if (!res.success) return fail(res.message, res.error ?? 'failed');
  if (!p) return { phase: 'idle' };
  const base = { udid: p.udid, operationId: p.operationId };
  if (p.phase === 'ready') {
    try {
      const u = new URL(p.viewerUrl ?? '');
      if (p.viewerUrl && /^https?:$/.test(u.protocol) && u.origin !== appOrigin)
        return {
          ...base,
          phase: 'ready',
          viewerUrl: p.viewerUrl,
          viewerOrigin: u.origin,
          transport: p.transport,
        };
    } catch {}
    return fail('The machine returned no usable viewer address.');
  }
  if (p.phase === 'closed')
    return { ...base, phase: 'closed', transport: p.transport, message: p.message };
  if (p.phase === 'failed') return fail(p.message);
  return {
    ...base,
    phase: 'preparing',
    stage: p.phase === 'booting' || p.phase === 'connecting' ? p.phase : 'preparing',
  };
}

export function getIosSimulatorDeviceAction(dev: SimDevice, status: SimStatus) {
  if (statusUdid(status) === dev.udid && (status.phase === 'preparing' || status.phase === 'ready'))
    return { kind: 'current' as const };
  if (!dev.available) return { kind: 'unavailable' as const, reason: dev.unavailableReason };
  if (dev.occupancy === 'other-session') return { kind: 'occupied' as const };
  if (dev.state === 'shutting-down') return { kind: 'settling' as const };
  return {
    kind: (dev.state === 'booted' || dev.state === 'booting' ? 'preview' : 'start-and-preview') as
      | 'preview'
      | 'start-and-preview',
  };
}

export function resolveIosSimulatorSelection(
  devices: readonly SimDevice[],
  {
    chosenUdid = null,
    preferredUdid = null,
    status,
  }: { chosenUdid?: string | null; preferredUdid?: string | null; status: SimStatus }
) {
  const known = new Set(devices.map((d) => d.udid));
  const hit = [
    chosenUdid,
    status.phase !== 'failed' ? statusUdid(status) : null,
    preferredUdid,
  ].find((id) => id && known.has(id));
  if (hit) return hit;
  const held = devices.find((d) => d.occupancy === 'this-session');
  if (held) return held.udid;
  const free = devices.filter((d) => d.available && d.occupancy === 'available');
  return (free.find((d) => d.state === 'booted') ?? free[0])?.udid ?? null;
}

export const matchViewerMessage = (data: unknown, suffix: string, opId: string, reqId?: string) => {
  const m = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  return m &&
    m.type === `${VIEWER_MSG}${suffix}` &&
    m.operationId === opId &&
    (reqId === undefined || m.requestId === reqId)
    ? m
    : null;
};

export const parseIosSimulatorViewerState = (
  data: unknown,
  opId: string
): SimViewerState | null => {
  const s = matchViewerMessage(data, 'state', opId)?.state;
  return typeof s === 'string' && /^(connecting|ready|disconnected|error)$/.test(s)
    ? (s as SimViewerState)
    : null;
};

export function parseIosSimulatorViewerDiagnostics(data: unknown): SimDiagnostics | null {
  const d =
    data && typeof data === 'object'
      ? (data as { diagnostics?: Record<string, unknown> }).diagnostics
      : null;
  if (!d || typeof d !== 'object') return null;
  const { transport: tr, codec: co, fallbackReason: fb } = d;
  if (
    typeof tr !== 'string' ||
    !/^(webrtc|websocket|connecting)$/.test(tr) ||
    (co !== 'h264' && co !== 'mjpeg')
  )
    return null;
  const fallbackReason =
    typeof fb === 'string' &&
    /^(unsupported|timeout|configuration|negotiation|connection)$/.test(fb)
      ? (fb as SimDiagnostics['fallbackReason'])
      : undefined;
  return { transport: tr as SimDiagnostics['transport'], codec: co, fallbackReason };
}

export const getIosSimulatorAspectRatio = (f?: SimFamily) =>
  f === 'ipad'
    ? 3 / 4
    : f === 'watch'
      ? 410 / 502
      : f === 'tv' || f === 'vision'
        ? 16 / 9
        : 9 / 19.5;

export const readIosSimulatorSelectedDevice = (s: SimScope | null) => {
  try {
    const v = s && typeof window !== 'undefined' ? window.localStorage.getItem(prefKey(s)) : null;
    return v && v.length <= 128 ? v : null;
  } catch {
    return null;
  }
};
export const writeIosSimulatorSelectedDevice = (s: SimScope | null, udid: string) => {
  try {
    if (s && typeof window !== 'undefined') window.localStorage.setItem(prefKey(s), udid);
  } catch {}
};

export const redactIosSimulatorText = (text: string) =>
  text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(
      /\b(token|secret|key|password|auth|authorization|proof|nonce|signature)(\s*[=:]\s*)[^\s,;&]+/gi,
      '$1$2<redacted>'
    )
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '<redacted>')
    .replace(/(\/(?:Users|home)\/)[^/\s]+/g, '$1<user>');

export function buildIosSimulatorDiagnostics(i: {
  now: Date;
  machine: { os?: string | null; cliVersion?: string | null; online: string; local: boolean };
  availability: string;
  status: SimStatus;
  viewerState: SimViewerState | null;
  viewerDiagnostics?: SimDiagnostics | null;
  client?: { online: boolean; visible: boolean; webRtc: boolean; webCodecs: boolean };
  device?: SimDevice | null;
  runtime?: SimRuntime | null;
  catalog: { phase: string; deviceCount?: number; errorCode?: string; errorMessage?: string };
}) {
  const { status: s, device: dev, client: c, viewerDiagnostics: d, catalog: cat, machine: m } = i;
  const pv =
    s.phase === 'idle'
      ? ['preview: idle']
      : s.phase === 'preparing'
        ? [`preview: preparing stage=${s.stage}`]
        : s.phase === 'ready'
          ? [`preview: ready transport=${s.transport} viewer=${i.viewerState ?? 'unbound'}`]
          : s.phase === 'closed'
            ? [
                `preview: closed transport=${s.transport}`,
                s.message && `preview-message: ${s.message}`,
              ]
            : [
                `preview: failed code=${s.error.code}`,
                s.error.message && `preview-error: ${s.error.message}`,
              ];
  return redactIosSimulatorText(
    [
      'Lody iOS Simulator diagnostics',
      `time: ${i.now.toISOString()}`,
      `machine: os=${m.os ?? 'unknown'} cli=${m.cliVersion ?? 'unknown'} presence=${m.online} local=${m.local}`,
      `protocol: ${i.availability}`,
      `catalog: ${cat.phase}${cat.deviceCount == null ? '' : ` devices=${cat.deviceCount}`}${cat.errorCode ? ` error=${cat.errorCode}` : ''}`,
      c &&
        `client: online=${c.online} visible=${c.visible} webrtc=${c.webRtc} webcodecs=${c.webCodecs}`,
      d
        ? `connection: ${d.transport} codec=${d.codec} fallback=${d.fallbackReason ?? 'none'}`
        : 'connection: unknown',
      cat.errorMessage && `catalog-error: ${cat.errorMessage}`,
      dev &&
        `device: ${dev.name} family=${dev.family} state=${dev.state} available=${dev.available} occupancy=${dev.occupancy}`,
      dev?.unavailableReason && `device-unavailable: ${dev.unavailableReason}`,
      i.runtime && `runtime: ${i.runtime.name}`,
      ...pv,
    ]
      .filter(Boolean)
      .join('\n')
  );
}

export const androidEmulatorResponseForPanel = (
  r: shared.AndroidEmulatorResponse
): shared.IosSimulatorResponse => ({
  ...r,
  type: 'ios-simulator/control_response',
  devices: r.devices?.map(({ id, ...dev }) => ({ ...dev, udid: id })),
  preview: r.preview && (({ id, ...p }) => ({ ...p, udid: id }))(r.preview),
});

export function hasActionButton(family: SimFamily, deviceType: string, name = '') {
  const t = (deviceType.trim() || name)
    .replace(/^com\.apple\.CoreSimulator\.SimDeviceType\./, '')
    .replace(/[-\s]+/g, ' ')
    .trim()
    .toLowerCase();
  if (family === 'watch') return /ultra/.test(t);
  if (family !== 'iphone' || /iphone se/.test(t)) return false;
  if (/iphone air/.test(t)) return true;
  const n = Number.parseInt(/iphone (\d+)/.exec(t)?.[1] ?? '', 10);
  return n >= 16 || (n === 15 && /pro/.test(t));
}

export function getIosSimulatorControlAvailability(
  device: { family: SimFamily; deviceType?: string; name?: string } | null | undefined,
  keyboardToggle = false
): Record<SimControlId, boolean> {
  const f = device?.family ?? 'iphone';
  const h = f === 'iphone' || f === 'ipad';
  return {
    back: false,
    home: f !== 'vision',
    'app-switcher': h,
    lock: h || f === 'watch',
    'rotate-left': h,
    'rotate-right': h,
    'software-keyboard': h && keyboardToggle,
    shake: h,
    'volume-up': h,
    'volume-down': h,
    action: hasActionButton(f, device?.deviceType ?? '', device?.name ?? ''),
    text: true,
    appearance: true,
    'open-url': true,
  };
}

export function getIosSimulatorExteriorGeometry(
  { width: w, height: h, screen: s }: shared.IosSimulatorExterior,
  turns: SimTurns
) {
  const inset = [s.y, w - s.x - s.width, h - s.y - s.height, s.x];
  const r = (i: number) => inset[(i - turns + 4) % 4] ?? 0;
  return {
    width: turns % 2 ? h : w,
    height: turns % 2 ? w : h,
    screen: { top: r(0), right: r(1), bottom: r(2), left: r(3) },
    portrait: { width: w, height: h },
  };
}

export const validateIosSimulatorText = (t: string) =>
  !t.length ? 'empty' : t.length > IOS_SIMULATOR_TEXT_MAX_LENGTH ? 'too-long' : null;

export function validateIosSimulatorUrl(input: string) {
  const url = input.trim();
  if (!url) return 'empty';
  if (url.length > IOS_SIMULATOR_URL_MAX_LENGTH) return 'too-long';
  if (/[\x00-\x20\x7f]/.test(url)) return 'invalid';
  try {
    const { protocol } = new URL(url);
    return !/^[a-z][a-z0-9+.-]*:$/i.test(protocol)
      ? 'invalid'
      : /^(javascript|data|file|vbscript|blob|about):$/i.test(protocol)
        ? 'scheme'
        : null;
  } catch {
    return 'invalid';
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
export const getIosSimulatorScreenshotFileName = (name: string, at: Date) =>
  `${name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Simulator'} ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}.${pad(at.getMinutes())}.${pad(at.getSeconds())}.png`;

export function parseIosSimulatorCaptureResult(data: unknown, opId: string, reqId: string) {
  const m = matchViewerMessage(data, 'capture-result', opId, reqId);
  if (!m) return null;
  if (m.error !== undefined)
    return {
      ok: false as const,
      error: (m.error === 'unavailable' || m.error === 'too-large' ? m.error : 'failed') as
        | 'unavailable'
        | 'failed'
        | 'too-large'
        | 'timeout',
    };
  if (m.mimeType !== 'image/png' || !(m.data instanceof ArrayBuffer))
    return { ok: false as const, error: 'failed' as const };
  if (m.data.byteLength > IOS_SIMULATOR_CAPTURE_MAX_BYTES)
    return { ok: false as const, error: 'too-large' as const };
  const head = m.data.byteLength >= 8 ? new Uint8Array(m.data, 0, 8) : null;
  return head && PNG_SIG.every((b, i) => head[i] === b)
    ? { ok: true as const, bytes: m.data }
    : { ok: false as const, error: 'failed' as const };
}

export function parseIosSimulatorControlResult(data: unknown, opId: string, reqId: string) {
  const m = matchViewerMessage(data, 'control-result', opId, reqId);
  if (!m) return null;
  const err =
    typeof m.error === 'string' && /^(unavailable|unsupported|busy)$/.test(m.error)
      ? m.error
      : 'failed';
  return m.success === true
    ? { success: true as const }
    : {
        success: false as const,
        error: err as 'unavailable' | 'unsupported' | 'failed' | 'busy' | 'timeout',
      };
}

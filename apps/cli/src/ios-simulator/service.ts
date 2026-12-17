import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import { WebSocket } from 'ws';
import { z } from 'zod';
import {
  IosSimulatorDeviceControlSchema,
  IosSimulatorUdidSchema,
  type IosSimulatorDevice,
  type IosSimulatorRequest,
  type IosSimulatorResponse,
} from '@lody/shared';
import { startProcessLegacy } from '@lody/shared/node/process';
import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import { deferred, ensureManagedRuntime, sha256File } from '@/utils/managed-runtime';
import { createDevicePreviewGateway, type H264Packet } from '../device-preview/gateway';
import {
  DevicePreviewService,
  type DevicePreviewDependencies,
  type DeviceRequest,
  type DeviceResponse,
} from '../device-preview/service';
import type { SimulatorIceServer } from '../device-preview/webrtc';
import manifest from './baguette-manifest.json';
import notices from './baguette-notices.json';
import {
  UUID,
  createSimulatorDeviceControls,
  readIdleSimulatorExterior,
  readSimulatorExterior,
  runProc,
  runProcOk,
  type SimulatorHostControl,
} from './controls';

/** Bounded parser for the pinned VideoToolbox encoder's progressive AVC and frame_num continuity. */
class Bits {
  private o = 0;
  constructor(private readonly b: Uint8Array) {}
  read(n: number) {
    if (n > 32 || this.o + n > this.b.length * 8) throw Error('AVC bits');
    let v = 0;
    for (let i = 0; i < n; i++)
      v = v * 2 + (((this.b[this.o >> 3] ?? 0) >> (7 - (this.o++ & 7))) & 1);
    return v;
  }
  ue() {
    let z = 0;
    while (this.read(1) === 0) if (++z > 24) throw Error('AVC exp-golomb');
    return 2 ** z - 1 + this.read(z);
  }
  se() {
    const n = this.ue();
    return n & 1 ? (n + 1) / 2 : -n / 2;
  }
}
function bits(nal: Buffer) {
  const rbsp: number[] = [];
  for (let i = 1; i < nal.length; i++)
    if (!(nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0)) rbsp.push(nal[i] ?? 0);
  return new Bits(Uint8Array.from(rbsp));
}
export type AvcDescription = { bytes: Buffer; frameBits: number; ppsId: number };
const HIGH = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

export function parseAvcDescription(bytes: Buffer): AvcDescription {
  const bad = bytes.length < 12 || bytes.length > 4096 || bytes[0] !== 1;
  if (bad || bytes[4] !== 255 || bytes[5] !== 225) throw Error('AVC description');
  const spsLen = bytes.readUInt16BE(6);
  const end = 8 + spsLen;
  if (spsLen < 5 || end + 3 > bytes.length || (bytes[8] ?? 0) % 32 !== 7 || bytes[end] !== 1)
    throw Error('AVC SPS');
  const ppsLen = bytes.readUInt16BE(end + 1);
  if (end + 3 + ppsLen > bytes.length || (bytes[end + 3] ?? 0) % 32 !== 8) throw Error('AVC PPS');
  const s = bits(bytes.subarray(8, end));
  const profile = s.read(8);
  const spsId = (s.read(16), s.ue());
  if (HIGH.has(profile)) {
    if (s.ue() !== 1 || s.ue() !== 0 || s.ue() !== 0) throw Error('AVC chroma');
    if ((s.read(1), s.read(1)))
      for (let i = 0; i < 8; i++)
        if (s.read(1))
          for (let j = 0, last = 8, next = 8; j < (i < 6 ? 16 : 64); j++) {
            if (next) next = (last + s.se() + 256) % 256;
            last = next || last;
          }
  } else if (![66, 77, 88].includes(profile)) throw Error('AVC profile');
  const frameBits = s.ue() + 4;
  if (frameBits > 16) throw Error('AVC frame number');
  const poc = s.ue();
  if (poc === 0) s.ue();
  else if (poc === 1) {
    const n = (s.read(1), s.se(), s.se(), s.ue());
    if (n > 255) throw Error('AVC cycle');
    for (let i = 0; i < n; i++) s.se();
  } else if (poc !== 2) throw Error('AVC POC');
  if ((s.ue(), s.read(1), s.ue(), s.ue(), s.read(1) !== 1)) throw Error('AVC interlaced');
  const p = bits(bytes.subarray(end + 3, end + 3 + ppsLen));
  const ppsId = p.ue();
  if (p.ue() !== spsId) throw Error('AVC parameter set');
  return { bytes, frameBits, ppsId };
}

export function avcFrameInfo(payload: Buffer, desc: AvcDescription) {
  let offset = 0;
  let res: { frameNum: number; key: boolean; reference: boolean } | undefined;
  while (offset < payload.length) {
    if (offset + 4 > payload.length) throw Error('AVC NAL');
    const size = payload.readUInt32BE(offset);
    offset += 4;
    if (size < 1 || size > payload.length - offset) throw Error('AVC NAL length');
    const nal = payload.subarray(offset, (offset += size));
    const hdr = nal[0] ?? 0;
    const type = hdr & 31;
    if (hdr & 128) throw Error('AVC forbidden bit');
    if (type !== 1 && type !== 5) {
      if (![6, 9, 12].includes(type)) throw Error('AVC unexpected NAL');
      continue;
    }
    const b = bits(nal.subarray(0, 128));
    const st = (b.ue(), b.ue() % 5);
    if ((st !== 0 && st !== 2) || b.ue() !== desc.ppsId) throw Error('AVC slice');
    const [frameNum, key, reference] = [b.read(desc.frameBits), type === 5, (hdr & 96) !== 0];
    if (res && (frameNum !== res.frameNum || key !== res.key || reference !== res.reference))
      throw Error('AVC mixed picture');
    res = { frameNum, key, reference };
  }
  if (!res || (res.key && res.frameNum !== 0)) throw Error('AVC picture');
  return res;
}

export function createBaguetteH264Parser() {
  let desc: AvcDescription | undefined;
  let ref: number | undefined;
  return (message: Buffer): H264Packet[] => {
    const [tag, payload] = [message[0], message.subarray(1)];
    if (tag === 4) return [];
    if (tag === 1) {
      ((desc = parseAvcDescription(payload)), (ref = undefined));
      return [{ type: 'configuration', data: desc.bytes }];
    }
    if ((tag !== 2 && tag !== 3) || !desc || payload.length > 2 * 1024 * 1024)
      throw Error('AVC packet');
    const info = avcFrameInfo(payload, desc);
    if (info.key !== (tag === 2)) throw Error('AVC key tag');
    const gap =
      !info.key && (ref === undefined || info.frameNum !== (ref + 1) % 2 ** desc.frameBits);
    if (info.reference) ref = info.frameNum;
    const f: H264Packet = { type: 'frame', key: info.key, data: payload };
    return gap ? [{ type: 'discontinuity' }, f] : [f];
  };
}

const assertUdid = (u: string) => {
  if (!UUID.test(u)) throw Error('Invalid UDID.');
  return u;
};
const simctl = (args: string[], timeout: number, maxOutputBytes: number) => ({
  command: '/usr/bin/xcrun',
  args: ['simctl', ...args],
  timeout,
  maxOutputBytes,
});

const DevicesSchema = z.object({
  devices: z.record(
    z.string(),
    z.array(
      z.object({
        udid: IosSimulatorUdidSchema,
        name: z.string(),
        deviceTypeIdentifier: z.string().optional(),
        state: z.string(),
        isAvailable: z.boolean(),
        availabilityError: z.string().optional(),
      })
    )
  ),
});
export const parseSimulatorDevices = (value: unknown): IosSimulatorDevice[] =>
  Object.entries(DevicesSchema.parse(value).devices)
    .filter(([rt]) => rt.includes('.iOS-'))
    .flatMap(([rt, list]) =>
      list.map((d) => ({
        udid: d.udid,
        name: d.name,
        runtime: rt.replace(/^.*\.iOS-/, 'iOS ').replace(/(?<=\d)-/g, '.'),
        deviceType: (d.deviceTypeIdentifier?.split('.').at(-1) ?? '').replaceAll('-', ' '),
        state: d.state,
        available: d.isAvailable,
        unavailableReason: d.availabilityError,
        occupancy: 'available' as const,
      }))
    );

export async function listSimulatorDevices(signal?: AbortSignal) {
  if (process.platform !== 'darwin') throw Error('iOS Simulator requires macOS.');
  const { stdout } = await runProcOk(
    simctl(['list', 'devices', '--json'], 15000, 4 * 1024 * 1024),
    signal
  );
  return parseSimulatorDevices(JSON.parse(stdout.toString('utf8')));
}
export const bootSimulator = (udid: string, signal: AbortSignal) =>
  runProcOk(simctl(['bootstatus', assertUdid(udid), '-b'], 180000, 2 * 1024 * 1024), signal).then(
    () => {}
  );
export async function shutdownSimulator(udid: string, signal?: AbortSignal) {
  if (process.platform !== 'darwin') throw Error('iOS Simulator requires macOS.');
  const res = await runProc(simctl(['shutdown', assertUdid(udid)], 30000, 1024 * 1024), signal);
  const out = `${res.stdout.toString('utf8')}\n${res.stderr.toString('utf8')}`;
  if (res.code !== 0 && !/Unable to shutdown device in current state:\s*Shutdown/i.test(out))
    throw Error(`Unable to shut down simulator (exit ${String(res.code ?? 'unknown')}).`);
}

/** Uses the platform public artifact channel; never PATH/Homebrew or an upstream fallback. */
export async function ensureBaguetteBinary(signal: AbortSignal, runtimeBaseUrl: string) {
  if (`${process.platform}-${process.arch}` !== manifest.platform)
    throw Error('Baguette requires Apple Silicon macOS 15 or newer.');
  const verifyExec = async (p: string) => {
    if ((await sha256File(p)) !== manifest.executableSha256)
      throw Error('Baguette integrity check failed. Remove its versioned runtime cache and retry.');
  };
  return ensureManagedRuntime({
    name: 'baguette',
    version: manifest.version,
    installDir: manifest.platform,
    binaryName: 'Baguette',
    urlPath: `/api/runtimes/baguette/${manifest.version}/${manifest.platform}/${manifest.fileName}`,
    runtimeBaseUrl,
    size: manifest.size,
    sha256: manifest.sha256,
    noticesText: notices.text,
    timeoutMs: 300_000,
    lockTimeoutMs: 300_000,
    signal,
    verifyInstalled: verifyExec,
    install: async (scratch, archive) => {
      const unpacked = join(scratch, 'unpacked');
      await mkdir(unpacked);
      await tar.x({
        file: archive,
        cwd: unpacked,
        strip: 1,
        strict: true,
        filter: (p, e) =>
          !p.split('/').includes('..') &&
          'type' in e &&
          (e.type === 'Directory' || e.type === 'File'),
      });
      const bin = join(unpacked, 'Baguette');
      (await verifyExec(bin), await chmod(bin, 0o700));
      return unpacked;
    },
  });
}

const ReplySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready'), port: z.number().int().min(1).max(65535) }),
  z.strictObject({
    type: z.literal('control-result'),
    id: z.number().int().positive(),
    success: z.boolean(),
  }),
]);
export type BaguetteProcess = {
  port: number;
  closed: Promise<void>;
  stop(): Promise<void>;
  control(udid: string, control: SimulatorHostControl): Promise<void>;
};
export async function startBaguetteProcess(
  binary: string,
  signal: AbortSignal,
  workerPath = fileURLToPath(new URL('./baguette-worker.js', import.meta.url))
): Promise<BaguetteProcess> {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {};
  for (const k of ['HOME', 'PATH', 'TMPDIR', 'DEVELOPER_DIR', 'ELECTRON_RUN_AS_NODE'])
    if (process.env[k]) env[k] = process.env[k];
  const { child: worker } = startProcessLegacy({
    command: getCliNodeExecutable(),
    args: [workerPath, binary],
    processGroup: false,
    options: { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  });
  const stop = () => void (worker.connected && worker.disconnect());
  const ready = deferred<number>();
  let seq = 0;
  let pending: [number, () => void, (e: Error) => void] | undefined;
  const closed = new Promise<void>((resolve) => {
    const end = () => {
      signal.removeEventListener('abort', stop);
      ready.reject(Error('Simulator capture process stopped.'));
      pending?.[2](Error('Simulator control stopped.'));
      ((pending = undefined), resolve());
    };
    worker.once('exit', end).once('error', () => (worker.pid ? stop() : end()));
  });
  worker.on('message', (raw: unknown) => {
    const p = ReplySchema.safeParse(raw);
    if (!p.success) return (ready.reject(Error('Invalid simulator worker response.')), stop());
    if (p.data.type === 'ready') return ready.resolve(p.data.port);
    if (pending?.[0] !== p.data.id) return stop();
    p.data.success ? pending[1]() : pending[2](Error('Simulator control failed.'));
    pending = undefined;
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    const port = await ready.promise;
    signal.throwIfAborted();
    return {
      port,
      closed,
      control: (udid, control) =>
        new Promise<void>((res, rej) => {
          if (pending || !worker.connected) return rej(Error('Simulator control unavailable.'));
          pending = [++seq, res, rej];
          worker.send({ type: 'control', id: seq, udid, control }, (err) => err && stop());
        }),
      stop: async () => (stop(), await closed),
    };
  } catch (e) {
    (stop(), await closed);
    throw e;
  }
}

export function createSimulatorGateway(o: {
  operationId: string;
  udid: string;
  port: number;
  softwareKeyboard?: boolean;
  remote?: boolean;
  iceServers?: () => Promise<SimulatorIceServer[]>;
  signal?: AbortSignal;
  hostControl(control: SimulatorHostControl): Promise<void>;
  active(): boolean;
  renew(): void;
}) {
  const controls = createSimulatorDeviceControls({
    ...o,
    signal: o.signal ?? new AbortController().signal,
  });
  const wsUrl = (h264: boolean) =>
    `ws://127.0.0.1:${o.port}/simulators/${o.udid}/stream?format=${h264 ? 'avcc' : 'mjpeg'}&version=1`;
  return createDevicePreviewGateway({
    ...o,
    backend: {
      supportsMjpeg: true,
      nativeRotation: false,
      initialize: controls.initialize,
      rotation: controls.rotation,
      execute: (control, signal) =>
        controls.execute(IosSimulatorDeviceControlSchema.parse(control), signal),
      openStream: (h264) => new WebSocket(wsUrl(h264), { maxPayload: 16 * 1024 * 1024 }),
      parseH264: createBaguetteH264Parser,
      exterior: (signal) => readSimulatorExterior({ ...o, signal }),
    },
  });
}

type Dependencies = Omit<DevicePreviewDependencies, 'adapter' | 'authorize'> & {
  authorize(request: IosSimulatorRequest): Promise<void | string>;
  list?: typeof listSimulatorDevices;
  boot?: typeof bootSimulator;
  shutdown?: typeof shutdownSimulator;
  exterior?: typeof readIdleSimulatorExterior;
  binary?: (signal: AbortSignal) => Promise<string>;
  process?: typeof startBaguetteProcess;
  gateway?: typeof createSimulatorGateway;
};
const fromReq = ({ command: c, ...r }: IosSimulatorRequest): DeviceRequest => ({
  ...r,
  command: c.action === 'start' || c.action === 'exterior' ? { action: c.action, id: c.udid } : c,
});
const toReq = ({ command: c, ...r }: DeviceRequest): IosSimulatorRequest => ({
  ...r,
  command: c.action === 'start' || c.action === 'exterior' ? { action: c.action, udid: c.id } : c,
});
const toRes = (r: DeviceResponse): IosSimulatorResponse => ({
  ...r,
  type: 'ios-simulator/control_response',
  devices: r.devices?.map(({ id, ...d }) => ({ ...d, udid: id })),
  preview: r.preview && (({ id, ...p }) => ({ ...p, udid: id }))(r.preview),
});

/** Old wire contract, one shared operation owner. */
export class IosSimulatorService {
  private readonly core: DevicePreviewService;
  constructor(deps: Dependencies) {
    const getBinary = (s: AbortSignal) =>
      deps.binary?.(s) ?? ensureBaguetteBinary(s, deps.runtimeBaseUrl);
    this.core = new DevicePreviewService({
      ...deps,
      authorize: (r) => deps.authorize(toReq(r)),
      adapter: {
        platform: 'ios',
        normalize: (id) => id.toUpperCase(),
        environmentMessage:
          'Unable to manage iOS Simulator. Check machine access, Xcode and the installed iOS runtime.',
        list: async (s) =>
          (await (deps.list ?? listSimulatorDevices)(s)).map(({ udid, ...d }) => ({
            ...d,
            id: udid,
          })),
        prepare: getBinary,
        boot: deps.boot ?? bootSimulator,
        shutdown: deps.shutdown ?? shutdownSimulator,
        exterior: async (id, s) =>
          (deps.exterior ?? readIdleSimulatorExterior)(await getBinary(s), id, s),
        open: async (binary, device, s) => {
          const proc = await (deps.process ?? startBaguetteProcess)(binary, s);
          return {
            closed: proc.closed,
            stop: () => proc.stop(),
            gateway: (ctx) =>
              (deps.gateway ?? createSimulatorGateway)({
                ...ctx,
                udid: device.id,
                port: proc.port,
                softwareKeyboard: /iphone|ipad/i.test(device.deviceType),
                hostControl: (c) => proc.control(device.id, c),
              }),
          };
        },
      },
    });
  }
  controlFromAgent = async (req: IosSimulatorRequest) =>
    toRes(await this.core.controlFromAgent(fromReq(req)));
  control = async (
    req: IosSimulatorRequest,
    remote: boolean,
    auth?: () => Promise<unknown>,
    cur?: () => boolean
  ) => toRes(await this.core.control(fromReq(req), remote, auth, cur));
  closeSession = (id: string) => this.core.closeSession(id);
  closeAll = () => this.core.closeAll();
  enableRemote = () => this.core.enableRemote();
  revokeRemote = () => this.core.revokeRemote();
}

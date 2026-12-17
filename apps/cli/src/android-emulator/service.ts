import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AndroidEmulatorRequest, AndroidEmulatorResponse } from '@lody/shared';
import { runCommandTextLegacy, startProcessLegacy } from '@lody/shared/node/process';
import {
  DevicePreviewService,
  type DeviceEntry,
  type DevicePreviewDependencies,
} from '../device-preview/service';
import {
  ANDROID_PREVIEW_VIEWER_GRACE_MS,
  ensureScrcpyServer,
  openAndroidConnection,
} from './connection';

const AVD = /^[a-zA-Z0-9_.-]{1,200}$/;
const assertAvd = (n: string) => {
  if (!AVD.test(n)) throw Error('Invalid AVD');
};
export function parseAvdNames(value: string): string[] {
  const names = value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.some((n) => !AVD.test(n))) throw Error('Invalid AVD catalog');
  return [...new Set(names)];
}
export function matchAvdSerial(name: string, running: Array<{ name: string; serial: string }>) {
  const m = running.filter((d) => d.name === name);
  if (m.length > 1) throw Error('Multiple running instances of this AVD');
  return m[0]?.serial;
}
export async function androidTools() {
  const h = homedir();
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(h, 'Library', 'Android', 'sdk'),
    join(h, 'Android', 'Sdk'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
  ].filter((s): s is string => !!s);
  const paths = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const ext = process.platform === 'win32' ? '.exe' : '';
  const find = async (tool: string, dir: string) => {
    const f = tool + ext;
    for (const p of [...roots.map((r) => join(r, dir, f)), ...paths.map((r) => join(r, f))])
      if (
        await access(p).then(
          () => true,
          () => false
        )
      )
        return p;
    throw Error(`Android SDK ${tool} is missing`);
  };
  const [adb, emulator] = await Promise.all([
    find('adb', 'platform-tools'),
    find('emulator', 'emulator'),
  ]);
  return { adb, emulator };
}
const run = async (command: string, args: string[], signal?: AbortSignal, timeout = 15000) =>
  (
    await runCommandTextLegacy(
      { command, args, check: 'exit-0', timeout, maxOutputBytes: 1024 * 1024 },
      { signal }
    )
  ).stdout;

async function pollUntil(
  signal: AbortSignal | undefined,
  ms: number,
  step: number,
  check: (d: AbortSignal) => Promise<boolean>,
  swallow = false
) {
  const dl = signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  while (!dl.aborted) {
    if (await check(dl)) return;
    if (
      !(await delay(step, undefined, { signal: dl }).then(
        () => true,
        (e) => {
          if (swallow) return false;
          throw e;
        }
      ))
    )
      return;
  }
  if (!swallow) dl.throwIfAborted();
}
export async function runningAvds(adb: string, signal?: AbortSignal) {
  const serials = (await run(adb, ['devices'], signal))
    .split(/\r?\n/)
    .flatMap((l) => /^(emulator-\d+)\s+device$/.exec(l.trim())?.[1] ?? []);
  return (
    await Promise.all(
      serials.map(async (serial) => {
        const name = (await run(adb, ['-s', serial, 'emu', 'avd', 'name'], signal))
          .split(/\r?\n/)[0]
          ?.trim();
        return name && AVD.test(name) ? [{ name, serial }] : [];
      })
    )
  ).flat();
}
export async function listAndroidDevices(signal?: AbortSignal): Promise<DeviceEntry[]> {
  const { adb, emulator } = await androidTools();
  const [rawNames, running] = await Promise.all([
    run(emulator, ['-list-avds'], signal),
    runningAvds(adb, signal),
  ]);
  return parseAvdNames(rawNames).map((name) => {
    const n = running.filter((d) => d.name === name).length;
    return {
      id: name,
      name,
      runtime: 'Android',
      deviceType: 'AVD',
      state: n ? 'Booted' : 'Shutdown',
      available: n <= 1,
      unavailableReason: n > 1 ? 'Multiple running instances' : undefined,
      occupancy: 'available',
    };
  });
}
export async function resolveAndroidSerial(name: string, signal?: AbortSignal) {
  assertAvd(name);
  const serial = matchAvdSerial(name, await runningAvds((await androidTools()).adb, signal));
  if (!serial) throw Error('Selected AVD is not running');
  return serial;
}
export async function bootAndroidDevice(name: string, signal: AbortSignal) {
  assertAvd(name);
  const { adb, emulator } = await androidTools();
  const [rawNames, running] = await Promise.all([
    run(emulator, ['-list-avds'], signal),
    runningAvds(adb, signal),
  ]);
  if (!parseAvdNames(rawNames).includes(name)) throw Error('Unknown AVD');
  if (!matchAvdSerial(name, running)) {
    signal.throwIfAborted();
    const { child } = startProcessLegacy({
      command: emulator,
      args: ['-avd', name, '-no-window', '-no-audio'],
      processGroup: false,
      options: { detached: true, stdio: 'ignore' },
    });
    await new Promise<void>((res, rej) => (child.once('spawn', res), child.once('error', rej)));
    child.unref();
  }
  await pollUntil(signal, 180000, 200, async (d) => {
    const s = matchAvdSerial(name, await runningAvds(adb, d));
    return (
      !!s && (await run(adb, ['-s', s, 'shell', 'getprop', 'sys.boot_completed'], d)).trim() === '1'
    );
  });
}
export async function shutdownAndroidDevice(name: string, signal?: AbortSignal) {
  assertAvd(name);
  const { adb } = await androidTools();
  const serial = matchAvdSerial(name, await runningAvds(adb, signal));
  if (!serial) return;
  if (!/^emulator-\d+$/.test(serial)) throw Error('Refusing to shut down non-emulator target');
  await run(adb, ['-s', serial, 'emu', 'kill'], signal, 15000);
  await pollUntil(
    signal,
    10000,
    300,
    async (d) => !matchAvdSerial(name, await runningAvds(adb, d)),
    true
  );
}

export class AndroidEmulatorService {
  private readonly core: DevicePreviewService;
  constructor(deps: Omit<DevicePreviewDependencies, 'adapter'>) {
    this.core = new DevicePreviewService({
      ...deps,
      adapter: {
        platform: 'android',
        viewerAttachTimeoutMs: ANDROID_PREVIEW_VIEWER_GRACE_MS,
        normalize: (id) => id,
        list: listAndroidDevices,
        prepare: (s) => ensureScrcpyServer(s, deps.runtimeBaseUrl),
        boot: bootAndroidDevice,
        shutdown: shutdownAndroidDevice,
        open: (rt, d, sig, q) => openAndroidConnection(rt, d.id, sig, q),
        environmentMessage:
          'Check the Android SDK, configured AVDs, and ADB access on this machine.',
      },
    });
  }
  control = async (
    req: AndroidEmulatorRequest,
    remote: boolean,
    auth?: () => Promise<unknown>,
    cur?: () => boolean
  ): Promise<AndroidEmulatorResponse> => ({
    ...(await this.core.control(req, remote, auth, cur)),
    type: 'android-emulator/control_response',
  });
  controlFromAgent = async (req: AndroidEmulatorRequest): Promise<AndroidEmulatorResponse> => ({
    ...(await this.core.controlFromAgent(req)),
    type: 'android-emulator/control_response',
  });
  closeSession = (sid: string) => this.core.closeSession(sid);
  closeAll = () => this.core.closeAll();
  enableRemote = () => this.core.enableRemote();
  revokeRemote = () => this.core.revokeRemote();
}

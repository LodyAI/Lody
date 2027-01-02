import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { Effect } from 'effect';
import {
  IOS_SIMULATOR_BEZEL_MAX_BYTES,
  IosSimulatorExteriorSchema,
  isIosSimulatorBezelPng,
  type IosSimulatorDeviceControl,
} from '@lody/shared';
import {
  runCommand,
  runCommandOk,
  startProcessLegacy,
  terminateChildTreeLegacy,
} from '@lody/shared/node/process';
import { platformLayer } from '@/platform/process-options';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const runProc = (o: Parameters<typeof runCommand>[0], signal?: AbortSignal) =>
  Effect.runPromise(Effect.provide(runCommand(o), platformLayer({})), { signal });
export const runProcOk = (o: Parameters<typeof runCommandOk>[0], signal?: AbortSignal) =>
  Effect.runPromise(Effect.provide(runCommandOk(o), platformLayer({})), { signal });

export type SimulatorHostControl =
  | Extract<IosSimulatorDeviceControl, { kind: 'text' | 'appearance' | 'open-url' | 'shake' }>
  | { kind: 'prepare-keyboard' | 'prepare-buttons' }
  | { kind: 'button'; button: 'home' | 'app-switcher' | 'lock' };

/** Run only fixed simctl/devicectl commands, inside the IPC lifecycle worker. */
export async function runSimulatorHostControl(
  udid: string,
  c: SimulatorHostControl,
  signal: AbortSignal,
  executable = '/usr/bin/xcrun'
) {
  if (c.kind === 'prepare-buttons' || c.kind === 'button')
    throw Error('Simulator buttons require the owned guest service.');
  const env = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
  const abandonPolicy = { graceMs: 1000, killWaitMs: 2000 };
  const run = async (args: string[], input = '') => {
    signal.throwIfAborted();
    const o = { command: executable, args, input, env, abandonPolicy };
    return (
      await runProc(o, signal).catch(() => {
        throw Error('Simulator control failed.');
      })
    ).code;
  };
  const sp = (...a: string[]) => run(['simctl', 'spawn', udid, ...a]);
  let code: number | null;
  if (c.kind === 'prepare-keyboard') {
    const k = 'AutomaticMinimizationEnabled';
    code =
      (await sp('defaults', 'write', 'com.apple.Preferences', k, '-bool', 'false')) === 0
        ? await sp('notifyutil', '-p', 'com.apple.keyboard.preferences.changed')
        : 1;
  } else if (c.kind === 'text')
    code =
      (await run(['devicectl', 'device', 'pasteboard', 'copy', '--device', udid], c.text)) === 0
        ? 0
        : await run(['simctl', 'pbcopy', udid], c.text);
  else if (c.kind === 'shake')
    code = await sp('notifyutil', '-p', 'com.apple.UIKit.SimulatorShake');
  else if (c.kind === 'appearance')
    code = await run(['simctl', 'ui', udid, 'appearance', c.appearance]);
  else if (c.kind === 'open-url') code = await run(['simctl', 'openurl', udid, c.url]);
  else throw Error('Simulator control failed.');
  if (code !== 0) throw Error('Simulator control failed.');
}

const CLANG =
  '--sdk iphonesimulator clang -arch arm64 -target arm64-apple-ios17.0-simulator -framework Foundation -fobjc-arc -Wl,-adhoc_codesign'.split(
    ' '
  );
const GUEST_SOURCE = String.raw`#import <Foundation/Foundation.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <signal.h>
#import <unistd.h>
@interface LodyButtonProperties : NSObject @end @implementation LodyButtonProperties - (id)propertyForKey:(NSString *)key forService:(id)s { return (@{@"PrimaryUsagePage":@11,@"PrimaryUsage":@1,@"DeviceUsagePairs":@[@{@"DeviceUsagePage":@11,@"DeviceUsage":@1}],@"Transport":@"CoreDevice",@"Product":@"Lody simulator buttons",@"Built-In":@YES,@"VendorID":@0,@"ProductID":@0,@"VersionNumber":@0,@"ReportInterval":@8000})[key]; } - (BOOL)setProperty:(id)v forKey:(NSString *)k forService:(id)s { return YES; } - (id)copyEventMatching:(id)m forService:(id)s { return nil; } - (BOOL)setOutputEvent:(id)e forService:(id)s { return YES; } - (void)notification:(uint32_t)t withProperty:(id)p forService:(id)s {} @end static volatile sig_atomic_t stopping = 0; static void stop(int sig) { stopping = 1; } int main(void) { @autoreleasepool { signal(SIGTERM, stop); signal(SIGINT, stop); dlopen("/System/Library/PrivateFrameworks/HID.framework/HID", RTLD_NOW); void *lib = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW); CFTypeRef (*event)(CFAllocatorRef,uint64_t,uint32_t,uint32_t,Boolean,uint32_t) = dlsym(lib, "IOHIDEventCreateKeyboardEvent"); id service = [[NSClassFromString(@"HIDVirtualEventService") alloc] init]; if (!event || !service) return 1; LodyButtonProperties *props = [LodyButtonProperties new]; ((void (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("setDelegate:"),props); ((void (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("setDispatchQueue:"),dispatch_queue_create("ai.lody.simulator.buttons", DISPATCH_QUEUE_SERIAL)); ((void (*)(id,SEL))objc_msgSend)(service,sel_registerName("activate")); if (!((uint64_t (*)(id,SEL))objc_msgSend)(service,sel_registerName("serviceID"))) return 1; usleep(300000); if (!stopping) { puts("ready"); fflush(stdout); } char line[64]; while (!stopping && fgets(line,sizeof(line),stdin)) { unsigned seq = 0, usage = 0, count = 1; char name[32], extra; if (sscanf(line,"%u %31s %c",&seq,name,&extra) != 2 || !seq) break; if (!strcmp(name,"home")) usage = 64; else if (!strcmp(name,"app-switcher")) { usage = 64; count = 2; } else if (!strcmp(name,"lock")) usage = 48; else break; BOOL ok = YES; for (unsigned i=0; i<count && !stopping; i++) { CFTypeRef down = event(kCFAllocatorDefault,mach_absolute_time(),12,usage,true,0); if (!down) { ok = NO; break; } BOOL sent = ((BOOL (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("dispatchEvent:"),(__bridge id)down); CFRelease(down); usleep(100000); CFTypeRef up = event(kCFAllocatorDefault,mach_absolute_time(),12,usage,false,0); BOOL rel = up && ((BOOL (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("dispatchEvent:"),(__bridge id)up); if (up) CFRelease(up); ok = ok && sent && rel; if (i+1<count) usleep(150000); } if (stopping) break; printf("%u %s\n",seq,ok ? "ok" : "error"); fflush(stdout); if (!ok) break; } ((void (*)(id,SEL))objc_msgSend)(service,sel_registerName("cancel")); return 0; } }`;

type Child = ReturnType<typeof startProcessLegacy>['child'] & { stdin: Writable; stdout: Readable };

/** One guest service per worker/device. Never replays a command after failure. */
export function createGuestButtons(signal: AbortSignal, executable = '/usr/bin/xcrun') {
  let dir: string | undefined;
  let dev: string | undefined;
  let child: Child | undefined;
  let closed: Promise<void> | undefined;
  let prep: Promise<void> | undefined;
  let stop: Promise<void> | undefined;
  let pending: [string, () => void, (e: Error) => void] | undefined;
  let seq = 0;
  let failed = false;
  const closeAbort = new AbortController();
  const err = () => Error('Simulator buttons unavailable.');
  const fail = () => ((failed = true), pending?.[2](err()), (pending = undefined));
  const close = () =>
    (stop ??= (async () => {
      (closeAbort.abort(), fail());
      const owned = child;
      child = undefined;
      if (owned) {
        owned.stdin.end();
        if (closed) {
          const w = new AbortController();
          await Promise.race([
            closed,
            delay(1000, undefined, { signal: w.signal }).catch(() => {}),
          ]);
          w.abort();
        }
        await terminateChildTreeLegacy(owned, {
          processGroup: true,
          graceMs: 1000,
          killWaitMs: 2000,
        });
        await closed;
      }
      await prep?.catch(() => {});
      if (dir) await rm(dir, { recursive: true, force: true });
      signal.removeEventListener('abort', onAbort);
    })());
  const onAbort = () => void close().catch(() => {});
  signal.addEventListener('abort', onAbort, { once: true });

  async function prepare(udid: string) {
    dir = await mkdtemp(join(tmpdir(), 'lody-simulator-buttons-'));
    signal.throwIfAborted();
    const [src, bin] = [join(dir, 'buttons.m'), join(dir, 'buttons')];
    await writeFile(src, GUEST_SOURCE, { mode: 0o600 });
    const sig = AbortSignal.any([signal, closeAbort.signal]);
    await runProcOk({ command: executable, args: [...CLANG, src, '-o', bin], timeout: 10000 }, sig);
    if ((signal.throwIfAborted(), failed)) throw err();
    const p = startProcessLegacy({
      command: executable,
      args: ['simctl', 'spawn', udid, bin],
      processGroup: true,
      options: { stdio: ['pipe', 'pipe', 'ignore'] },
    }).child as Child;
    child = p;
    closed = new Promise<void>((r) => p.once('close', r));
    p.stdin.on('error', fail);
    await new Promise<void>((res, rej) => {
      let ready = false;
      let buf = '';
      const die = () => (fail(), rej(err()));
      (p.once('error', die).once('close', die), p.stdout.setEncoding('utf8'));
      pending = ['ready', () => ((ready = true), res()), rej];
      p.stdout.on('data', (chunk: string) => {
        if ((buf += chunk).length > 1024) return void close();
        for (let at = buf.indexOf('\n'); at !== -1; at = buf.indexOf('\n')) {
          const line = buf.slice(0, at);
          buf = buf.slice(at + 1);
          const req = pending;
          if (!req || line !== req[0] || (line === 'ready' && ready)) return void close();
          ((pending = undefined), req[1]());
        }
      });
    });
  }

  return {
    close,
    prepare(udid: string) {
      return this.press(udid);
    },
    async press(udid: string, button?: 'home' | 'app-switcher' | 'lock') {
      signal.throwIfAborted();
      if (failed || pending || (dev && dev !== udid)) throw err();
      dev = udid;
      const t = setTimeout(() => void close().catch(() => {}), 10000);
      try {
        await (prep ??= prepare(udid));
        if (failed || signal.aborted || !child) throw err();
        if (!button) return;
        const id = ++seq;
        await new Promise<void>((res, rej) => {
          pending = [`${id} ok`, res, rej];
          child?.stdin.write(`${id} ${button}\n`, (e) => e && fail());
        });
      } catch {
        await close();
        throw err();
      } finally {
        clearTimeout(t);
      }
    },
  };
}

type LoopOpts = {
  signal: AbortSignal;
  active(): boolean;
  fetch?: typeof fetch;
  method?: string;
  body?: unknown;
};

async function readLoopback(url: string | URL, limit: number, o: LoopOpts): Promise<Buffer> {
  if (!o.active()) throw Error('Simulator unavailable.');
  const init: RequestInit = {
    method: o.method ?? 'GET',
    redirect: 'error',
    signal: AbortSignal.any([o.signal, AbortSignal.timeout(10000)]),
    ...(o.method === 'POST' ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  };
  const res = await (o.fetch ?? fetch)(url, init);
  if (!res.ok || !res.body) throw Error('Simulator request failed.');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if ((size += next.value.byteLength) > limit) throw Error('Simulator response too large.');
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
  }
  if (!o.active()) throw Error('Simulator unavailable.');
  return Buffer.concat(chunks);
}

const ORIENTS = ['portrait', 'landscape-left', 'portrait-upside-down', 'landscape-right'] as const;
const GUEST_BTNS = new Set(['home', 'app-switcher', 'lock']);
const EXT_BTNS = new Set(['home', 'lock', 'volume-up', 'volume-down', 'action']);

/** Fixed routes against an owned loopback process. Never proxy a caller's path or URL. */
export function createSimulatorDeviceControls(o: {
  port: number;
  softwareKeyboard?: boolean;
  udid: string;
  signal: AbortSignal;
  active(): boolean;
  hostControl(control: SimulatorHostControl): Promise<void>;
  fetch?: typeof fetch;
}) {
  let orient = 0;
  let kbPrep: Promise<void> | undefined;
  let bgPrep: Promise<void> | undefined;
  const base = `http://127.0.0.1:${o.port}/simulators/${encodeURIComponent(o.udid)}/`;
  const post = async (route: string, body?: unknown) => {
    const buf = await readLoopback(new URL(route, base), 65536, { ...o, method: 'POST', body });
    if (JSON.parse(buf.toString('utf8'))?.ok !== true) throw Error('Simulator control failed.');
  };
  const waitPrep = (p?: Promise<void>, s?: AbortSignal) =>
    !p
      ? Promise.resolve()
      : !s
        ? p
        : new Promise<void>((res, rej) => {
            if (s.aborted) return rej(Error('Simulator unavailable.'));
            const onAb = () => rej(Error('Simulator unavailable.'));
            s.addEventListener('abort', onAb, { once: true });
            void p.finally(() => (s.removeEventListener('abort', onAb), res()));
          });
  const runHost = async (c: SimulatorHostControl, sig?: AbortSignal) => {
    await waitPrep(bgPrep, sig);
    if (!o.active()) throw Error('Simulator unavailable.');
    await o.hostControl(c);
    if (!o.active()) throw Error('Simulator unavailable.');
  };
  return {
    initialize: async () => {
      await bgPrep;
      if (o.softwareKeyboard) {
        kbPrep = o.hostControl({ kind: 'prepare-keyboard' }).catch(() => {});
        bgPrep = kbPrep
          .then(() =>
            o.active() && !o.signal.aborted
              ? o.hostControl({ kind: 'prepare-buttons' }).catch(() => {})
              : undefined
          )
          .finally(() => (bgPrep = undefined));
      }
      (await post('orientation?value=portrait'), (orient = 0));
    },
    execute: async (c: IosSimulatorDeviceControl, sig?: AbortSignal) => {
      if (c.kind === 'button') {
        if (c.button === 'software-keyboard') {
          if (!o.softwareKeyboard) throw Error('Simulator keyboard unavailable.');
          await waitPrep(kbPrep, sig);
        }
        if (GUEST_BTNS.has(c.button))
          return runHost(
            { kind: 'button', button: c.button as 'home' | 'app-switcher' | 'lock' },
            sig
          );
        const duration = c.button === 'action' ? 1 : 0;
        return post('input', { type: 'button', button: c.button, duration });
      }
      if (c.kind === 'text') {
        await runHost(c, sig);
        return post('input', { type: 'key', code: 'KeyV', modifiers: ['command'], duration: 0 });
      }
      if (c.kind === 'rotate') {
        const next = (orient + (c.direction === 'left' ? 3 : 1)) % 4;
        (await post(`orientation?value=${ORIENTS[next]!}`), (orient = next));
        return;
      }
      return runHost(c, sig);
    },
    rotation: () => ([0, 90, 180, 270] as const)[orient] ?? 0,
  };
}

/** Read only the bound device's immutable DeviceKit assets. Never trust upstream URLs. */
export async function readSimulatorExterior(o: {
  port: number;
  udid: string;
  signal: AbortSignal;
  active(): boolean;
  fetch?: typeof fetch;
}) {
  const base = `http://127.0.0.1:${o.port}/simulators/${encodeURIComponent(o.udid)}/`;
  const [defBuf, png] = await Promise.all([
    readLoopback(`${base}definition.json`, 65536, o),
    readLoopback(`${base}bezel.png`, IOS_SIMULATOR_BEZEL_MAX_BYTES, o),
  ]);
  const def = JSON.parse(defBuf.toString('utf8'));
  const { viewport: vp, rect, clipRadius, buttonMargins: m } = def?.screen ?? {};
  if (!vp || !rect || !m || !Array.isArray(def.buttons) || def.buttons.length > 16)
    throw Error('Invalid device exterior.');
  if ([m.left, m.right, m.top, m.bottom, clipRadius].some((n) => typeof n !== 'number' || n < 0))
    throw Error('Invalid device exterior.');
  type RawBtn = { envelope?: { type?: string; button?: string }; box?: Record<string, number> };
  const buttons = (def.buttons as RawBtn[]).flatMap(({ envelope: e, box: b }) => {
    const button = e?.button === 'power' ? 'lock' : e?.button;
    if (e?.type !== 'button' || !button || !EXT_BTNS.has(button) || !b) return [];
    const x = (b.leftPct! * vp.width) / 100 + m.left;
    const y = (b.topPct! * vp.height) / 100 + m.top;
    const [width, height] = [(b.widthPct! * vp.width) / 100, (b.heightPct! * vp.height) / 100];
    return [{ button, x, y, width, height }];
  });
  const geometry = IosSimulatorExteriorSchema.parse({
    width: vp.width + m.left + m.right,
    height: vp.height + m.top + m.bottom,
    screen: { ...rect, x: rect.x + m.left, y: rect.y + m.top, radius: clipRadius },
    buttons,
  });
  if (!isIosSimulatorBezelPng(png, geometry)) throw Error('Invalid device exterior.');
  return { geometry, png };
}

/** Read immutable DeviceKit artwork without booting, streaming, leasing or opening a server. */
export async function readIdleSimulatorExterior(binary: string, udid: string, signal: AbortSignal) {
  if (!UUID.test(udid)) throw Error('Invalid UDID.');
  const run = (args: string[], maxOutputBytes: number) =>
    runProcOk({ command: binary, args, timeout: 10000, maxOutputBytes }, signal);
  const [{ stdout: layout }, { stdout: png }] = await Promise.all([
    run(['chrome', 'layout', '--udid', udid], 65536),
    run(['chrome', 'composite', '--udid', udid], 256 * 1024),
  ]);
  return parseIdleSimulatorExterior(layout.toString('utf8'), png);
}

export function parseIdleSimulatorExterior(layout: string, png: Buffer) {
  const p = JSON.parse(layout);
  const geometry = IosSimulatorExteriorSchema.parse({
    width: p?.composite?.width,
    height: p?.composite?.height,
    screen: { ...p?.screen, radius: p?.innerCornerRadius },
    buttons: [],
  });
  if (png.length > 256 * 1024 || !isIosSimulatorBezelPng(png, geometry))
    throw Error('Invalid device exterior.');
  return { geometry, pngBase64: png.toString('base64') };
}

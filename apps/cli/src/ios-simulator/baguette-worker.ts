import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { IosSimulatorDeviceControlSchema, IosSimulatorUdidSchema } from '@lody/shared';
import { startProcessLegacy, type ProcessHandleLegacy } from '@lody/shared/node/process';
import { createGuestButtons, runSimulatorHostControl, type SimulatorHostControl } from './controls';

const ReqSchema = z.strictObject({
  type: z.literal('control'),
  id: z.number().int().positive(),
  udid: IosSimulatorUdidSchema,
  control: z.union([
    z.strictObject({ kind: z.enum(['prepare-keyboard', 'prepare-buttons']) }),
    z.strictObject({ kind: z.literal('button'), button: z.enum(['home', 'app-switcher', 'lock']) }),
    IosSimulatorDeviceControlSchema.refine((c) => c.kind !== 'button' && c.kind !== 'rotate'),
  ]),
});

// IPC is ownership: losing the daemon always reaps the native server.
const abort = new AbortController();
const stop = () => abort.abort();
const buttons = createGuestButtons(abort.signal);
let pendingHost: Promise<void> | undefined;

const onMessage = (raw: unknown) => {
  const p = ReqSchema.safeParse(raw);
  if (!p.success || pendingHost || abort.signal.aborted) return stop();
  const { id, udid, control } = p.data;
  const sig = AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]);
  const run =
    control.kind === 'prepare-buttons'
      ? buttons.prepare(udid)
      : control.kind === 'button'
        ? buttons.press(udid, control.button)
        : runSimulatorHostControl(udid, control as SimulatorHostControl, sig);
  const reply = (ok: boolean) =>
    void (process.connected && process.send?.({ type: 'control-result', id, success: ok }));
  pendingHost = run
    .then(
      () => reply(true),
      () => reply(false)
    )
    .finally(() => (pendingHost = undefined));
};

process.on('disconnect', stop).on('message', onMessage).once('SIGTERM', stop).once('SIGINT', stop);

let owned: ProcessHandleLegacy | undefined;
let exited: Promise<void> | undefined;
try {
  const binary = process.argv[2];
  if (!process.connected || !binary) throw Error('Missing lifecycle owner');
  const port = await new Promise<number>((res, rej) => {
    const s = createServer().once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const p = a && typeof a !== 'string' ? a.port : 0;
      s.close((e) => (e || !p ? rej(e ?? Error('Port allocation failed')) : res(p)));
    });
  });
  abort.signal.throwIfAborted();
  owned = startProcessLegacy({
    command: binary,
    args: ['serve', '--host', '127.0.0.1', '--port', String(port), '--no-plugins'],
    processGroup: true,
    options: { stdio: 'ignore', env: process.env },
  });
  exited = new Promise<void>((r) => {
    const done = () => (stop(), r());
    owned?.child?.once('error', done).once('exit', done);
  });
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
  const polls = [20, 30, 50, 100];
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    const res = await fetch(`http://127.0.0.1:${port}/simulators`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    }).catch(() => null);
    await res?.body?.cancel();
    if (res?.ok) break;
    await delay(polls[Math.min(i, polls.length - 1)]!, undefined, { signal });
  }
  process.send?.({ type: 'ready', port });
  if (!abort.signal.aborted)
    await new Promise<void>((r) =>
      abort.signal.addEventListener('abort', () => r(), { once: true })
    );
} catch {
  process.exitCode = 1;
} finally {
  (stop(), await pendingHost, await buttons.close().catch(() => (process.exitCode = 1)));
  if (owned) (await owned.terminate({ graceMs: 3000, killWaitMs: 2000 }), await exited);
  process.removeListener('disconnect', stop).removeListener('message', onMessage);
  if (process.connected) process.disconnect();
}

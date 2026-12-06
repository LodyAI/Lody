import { fileURLToPath } from 'node:url';
import { startProcessLegacy } from '@lody/shared/node/process';
import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import { toShared } from '@/platform/process-options';
import { deferred } from '@/utils/managed-runtime';

export class CloudflaredError extends Error {
  constructor(
    readonly stage: 'start' | 'connection' | 'stop',
    message: string,
    cause?: unknown
  ) {
    super(message, { cause });
    this.name = 'CloudflaredError';
  }
}
export type CloudflaredProcess = {
  origin: string;
  registered: Promise<void>;
  closed: Promise<CloudflaredError | null>;
  stop(): Promise<void>;
};
const QUICK_ORIGIN = /^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/;
const ENV_KEYS =
  'PATH SystemRoot WINDIR TEMP TMP SSL_CERT_FILE SSL_CERT_DIR HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy ELECTRON_RUN_AS_NODE'.split(
    ' '
  );
const mkErr = (s: CloudflaredError['stage'], m: string, c?: unknown) =>
  new CloudflaredError(s, m, c);

/** IPC shutdown/disconnect releases ownership; never kill the owner before it reaps cloudflared. */
export async function startCloudflaredProcess(o: {
  binary: string;
  proxyOrigin: string;
  signal: AbortSignal;
  workerPath?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<CloudflaredProcess> {
  o.signal.throwIfAborted();
  const src = o.env ?? process.env;
  const env = Object.fromEntries(
    ENV_KEYS.flatMap((k) => (src[k] !== undefined ? [[k, src[k]]] : []))
  );
  const entry = o.workerPath ?? fileURLToPath(new URL('./cloudflared-worker.js', import.meta.url));
  const cmd = {
    command: getCliNodeExecutable(),
    args: [entry, o.binary, o.proxyOrigin],
    options: {
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'] as ['ignore', 'ignore', 'ignore', 'ipc'],
    },
    processGroup: false,
  };
  const worker = startProcessLegacy(cmd, toShared()).child;
  let failure: CloudflaredError | null = null;
  let stopping = false;
  const regD = deferred<void>();
  const origD = deferred<string>();
  void regD.promise.catch(() => {});
  const fail = (e: unknown) => (origD.reject(e), regD.reject(e));
  const release = () => {
    if (stopping) return;
    stopping = true;
    if (worker.connected)
      worker.send({ type: 'stop' }, (e) => e && worker.connected && worker.disconnect());
  };
  const abort = () => (fail(o.signal.reason), release());
  const closed = new Promise<CloudflaredError | null>((resolve) => {
    worker.once('error', (c) => {
      fail((failure = mkErr('start', 'Unable to start cloudflared lifecycle worker', c)));
      if (worker.pid === undefined)
        (o.signal.removeEventListener('abort', abort), resolve(failure));
    });
    worker.once('exit', (code, sig) => {
      o.signal.removeEventListener('abort', abort);
      const msg = `cloudflared lifecycle worker exited (${sig ?? code ?? 'unknown'})`;
      if (!failure && (!stopping || code !== 0))
        failure = mkErr(stopping ? 'stop' : 'connection', msg);
      fail(failure ?? mkErr('start', 'cloudflared stopped before creating a tunnel'));
      resolve(failure);
    });
  });
  worker.on('message', (raw: unknown) => {
    const m = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (m?.type === 'origin' && typeof m.origin === 'string' && QUICK_ORIGIN.test(m.origin))
      origD.resolve(m.origin);
    else if (m?.type === 'registered') regD.resolve();
    else if (
      m?.type === 'error' &&
      /^(start|connection|stop)$/.test(String(m.stage)) &&
      typeof m.message === 'string'
    )
      fail((failure = mkErr(m.stage as CloudflaredError['stage'], m.message)));
    else
      (fail((failure = mkErr('connection', 'Invalid cloudflared lifecycle message'))), release());
  });
  const stop = async () => {
    release();
    const err = await closed;
    if (err?.stage === 'stop') throw err;
  };
  o.signal.addEventListener('abort', abort, { once: true });
  try {
    if (o.signal.aborted) abort();
    const origin = await origD.promise;
    o.signal.throwIfAborted();
    if (failure) throw failure;
    return { origin, registered: regD.promise, closed, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  startProcessLegacy,
  type NodeProcessApi,
  type ProcessHandleLegacy,
} from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';

type Stage = 'start' | 'connection' | 'stop';
type WorkerError = Error & { stage: Stage };
export type CloudflaredProcess = {
  origin: string;
  registered: Promise<void>;
  closed: Promise<WorkerError | null>;
  stop(): Promise<void>;
};
const QUICK_ORIGIN = /^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/;
const ENV_KEYS =
  'PATH SystemRoot WINDIR TEMP TMP SSL_CERT_FILE SSL_CERT_DIR HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy'.split(
    ' '
  );
const FLAGS = '--no-autoupdate --output json --metrics 127.0.0.1:0 --protocol http2 --url'.split(
  ' '
);
const STOP_POLICY = { graceMs: 3_000, killWaitMs: 5_000 };
const mkErr = (stage: Stage, m: string, cause?: unknown): WorkerError =>
  Object.assign(new Error(m, { cause }), { name: 'CloudflaredError', stage });
const sanitizeDiag = (text: string) =>
  text
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
const formatExitDetail = (detail: string) => {
  if (!detail) return '';
  if (/\bstatus 429\b|\b429\b.*rate|too many requests/i.test(detail))
    return `: ${detail} (Cloudflare Quick Tunnel rate-limited; switch exit IP or retry later)`;
  return `: ${detail}`;
};

/** Thin process boundary. One owner calls stop and waits for confirmed process exit. */
export async function startCloudflaredNative(o: {
  binary: string;
  proxyOrigin: string;
  signal: AbortSignal;
  nodeProcess?: NodeProcessApi;
  env?: NodeJS.ProcessEnv;
}): Promise<CloudflaredProcess> {
  o.signal.throwIfAborted();
  const p = new URL(o.proxyOrigin);
  if (p.protocol !== 'http:' || p.hostname !== '127.0.0.1' || !p.port || p.href !== `${p.origin}/`)
    throw mkErr('start', 'cloudflared requires an owned loopback proxy origin');
  const dir = await mkdtemp(join(tmpdir(), 'lody-cloudflared-'));
  const cfg = join(dir, 'config.yaml');
  let native: ProcessHandleLegacy;
  try {
    await writeFile(cfg, '{}\n', { mode: 0o600 });
    o.signal.throwIfAborted();
    const src = o.env ?? process.env;
    const env = Object.fromEntries(
      ENV_KEYS.flatMap((k) => (src[k] !== undefined ? [[k, src[k]]] : []))
    );
    const spec = {
      command: o.binary,
      args: ['tunnel', '--config', cfg, ...FLAGS, p.origin],
      options: { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] },
      processGroup: false,
    };
    native = startProcessLegacy(spec, toShared({ nodeProcess: o.nodeProcess }));
  } catch (err) {
    await rm(dir, { recursive: true });
    throw mkErr('start', 'Unable to start cloudflared', err);
  }
  const { child } = native;
  let term: Promise<void> | undefined;
  let stopP: Promise<void> | undefined;
  let stopping = false;
  let exited = false;
  let exitErr: WorkerError | null = null;
  let lastErr = '';
  let lastPlainErr = '';
  const flushers: Array<() => void> = [];
  const terminate = () => (term ??= native.terminate(STOP_POLICY));
  const defer = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e?: unknown) => void;
    return {
      promise: new Promise<T>((res, rej) => ((resolve = res), (reject = rej))),
      resolve,
      reject,
    };
  };
  const closedD = defer<WorkerError | null>();
  const regD = defer<void>();
  const origD = defer<string>();
  void regD.promise.catch(() => {});
  const fail = (e: unknown) => (origD.reject(e), regD.reject(e));
  const killFail = (e: WorkerError) => (fail((exitErr ??= e)), void terminate().catch(() => {}));
  const stop = () =>
    (stopP ??= (async () => {
      stopping = true;
      let err: unknown;
      if (!exited)
        await terminate()
          .then(() => closedD.promise)
          .catch((e) => (err = e));
      await rm(dir, { recursive: true });
      if (err) throw mkErr('stop', 'cloudflared did not exit', err);
    })());
  const abort = () => (fail(o.signal.reason), !exited && void terminate().catch(() => {}));
  o.signal.addEventListener('abort', abort, { once: true });
  child.once('error', (e) =>
    fail((exitErr = mkErr('start', 'cloudflared could not be started', e)))
  );
  child.once('close', (code, sig) => {
    exited = true;
    o.signal.removeEventListener('abort', abort);
    for (const flush of flushers) flush();
    const tail = formatExitDetail(lastErr || lastPlainErr);
    if (!stopping && !exitErr)
      exitErr = mkErr('connection', `cloudflared exited (${sig ?? code ?? 'unknown'})${tail}`);
    fail(exitErr ?? mkErr('start', 'cloudflared stopped before creating a tunnel'));
    closedD.resolve(exitErr);
  });
  const handleLine = (line: string, isStderr: boolean) => {
    if (!line.trim()) return;
    try {
      const raw: unknown = JSON.parse(line);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Bad JSON');
      const r = raw as Record<string, unknown>;
      const str = (v: unknown) => v === undefined || typeof v === 'string';
      if (!str(r.message) || !str(r.level) || !str(r.error)) throw new Error('Bad field');
      lastPlainErr = '';
      const message = typeof r.message === 'string' ? r.message : '';
      const row = message ? /^\|\s+(https:\/\/\S+)\s+\|$/.exec(message.trim()) : null;
      if (row) {
        if (!row[1] || !QUICK_ORIGIN.test(row[1]))
          throw mkErr('start', 'Invalid Quick Tunnel origin');
        origD.resolve(row[1]);
      }
      if (message === 'Registered tunnel connection') regD.resolve();
      if (r.level === 'error' || r.level === 'fatal') {
        const msg = [message, r.error].filter(Boolean).join(': ');
        if (msg) lastErr = sanitizeDiag(msg);
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        if (isStderr) lastPlainErr = sanitizeDiag(line);
      } else {
        killFail(mkErr('start', 'Invalid cloudflared JSON output', err));
      }
    }
  };
  for (const [stream, isStderr] of [
    [child.stdout, false],
    [child.stderr, true],
  ] as const) {
    if (!stream) continue;
    let buf = '';
    const flush = () => {
      if (!buf.trim()) return;
      const tail = buf;
      buf = '';
      handleLine(tail, isStderr);
    };
    flushers.push(flush);
    stream
      .setEncoding('utf8')
      .on('data', (chunk: string) => {
        buf += chunk;
        if (Buffer.byteLength(buf) > 64 * 1024)
          return (
            (buf = ''), killFail(mkErr('start', 'cloudflared log line exceeded its size limit'))
          );
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) handleLine(line, isStderr);
      })
      .once('end', flush);
  }
  const tMsg =
    'Timed out creating a Quick Tunnel; check connectivity to Cloudflare and outbound port 7844';
  const timer = setTimeout(() => fail(mkErr('start', tMsg)), 30_000).unref();
  try {
    if (o.signal.aborted) abort();
    const origin = await origD.promise;
    o.signal.throwIfAborted();
    if (exited) throw exitErr ?? mkErr('start', 'cloudflared already exited');
    return { origin, registered: regD.promise, closed: closedD.promise, stop };
  } catch (err) {
    await stop();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function runCloudflaredWorker() {
  const ac = new AbortController();
  const stop = () => ac.abort(new Error('cloudflared owner disconnected'));
  const send = (msg: object) =>
    !process.connected || !process.send
      ? Promise.resolve()
      : new Promise<void>((r, j) =>
          process.send?.(msg, (e) => (e && !ac.signal.aborted ? j(e) : r()))
        );
  const onMsg = (m: unknown) => {
    const rec = m && typeof m === 'object' ? (m as Record<string, unknown>) : null;
    if (!rec || rec.type !== 'stop' || Object.keys(rec).length !== 1) {
      process.exitCode = 1;
      void send({
        type: 'error',
        stage: 'stop',
        message: 'Invalid cloudflared lifecycle request',
      }).catch(stop);
    }
    stop();
  };
  const sigs = ['disconnect', 'SIGTERM', 'SIGINT'] as const;
  sigs.forEach((s) => process.once(s, stop));
  process.on('message', onMsg);
  try {
    if (!process.connected) throw new Error('cloudflared worker requires a live IPC owner');
    const [binary, proxyOrigin, ...extra] = process.argv.slice(2);
    if (!binary || !proxyOrigin || extra.length)
      throw new Error('Invalid cloudflared worker arguments');
    new URL(proxyOrigin);
    const child = await startCloudflaredNative({ binary, proxyOrigin, signal: ac.signal });
    try {
      ac.signal.throwIfAborted();
      await send({ type: 'origin', origin: child.origin });
      void child.registered.then(
        () => send({ type: 'registered' }).catch(stop),
        () => {}
      );
      const ab = new Promise<null>((r) =>
        ac.signal.aborted
          ? r(null)
          : ac.signal.addEventListener('abort', () => r(null), { once: true })
      );
      const err = await Promise.race([child.closed, ab]);
      if (err) throw err;
    } finally {
      await child.stop();
    }
  } catch (err) {
    if (err !== ac.signal.reason) {
      process.exitCode = 1;
      const stage = err instanceof Error && 'stage' in err ? String(err.stage) : 'stop';
      const message = err instanceof Error ? err.message : 'cloudflared worker failed';
      await send({ type: 'error', stage, message });
    }
  } finally {
    sigs.forEach((s) => process.removeListener(s, stop));
    process.removeListener('message', onMsg);
    if (process.connected) process.disconnect();
  }
}
try {
  const e = process.argv[1];
  if (e && realpathSync(e) === realpathSync(fileURLToPath(import.meta.url)))
    void runCloudflaredWorker();
} catch {}

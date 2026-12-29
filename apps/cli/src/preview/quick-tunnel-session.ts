import * as S from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { deferred } from '@/utils/managed-runtime';
import { getCliHttpFetch } from '@/utils/http-transport';
import { ensureCloudflaredBinary } from './cloudflared-binary';
import { startCloudflaredProcess, type CloudflaredProcess } from './cloudflared-process';
import { LocalPreviewProxyManager, type AcquireOpts } from './local-preview-proxy';
import { verifyPreviewTunnelRoundTrip } from './preview-tunnel-readiness';

export type { PreviewCloseReason } from '@lody/shared';
export type QuickTunnelClosed = {
  reason?: S.PreviewCloseReason;
  error?: Error;
  cleanupFailed?: true;
};
type Options = Pick<
  AcquireOpts,
  'endpointId' | 'sessionId' | 'target' | 'connectionAddress' | 'requireToken' | 'visualAnnotation'
> & {
  runtimeBaseUrl: string;
  logger: Logger;
  now: () => number;
  renewOnTraffic?: boolean;
  download?: typeof ensureCloudflaredBinary;
  start?: typeof startCloudflaredProcess;
  verify?: typeof verifyPreviewTunnelRoundTrip;
};
const stopErr = (r: S.PreviewCloseReason) =>
  Object.assign(new Error(`Preview closed: ${r}`), { previewReason: r });
const isStop = (e: unknown): e is Error & { previewReason: S.PreviewCloseReason } =>
  e instanceof Error && 'previewReason' in e && typeof e.previewReason === 'string';

/** One remote endpoint's resource owner. No state is recovered from persisted URLs. */
export class QuickTunnelSession {
  readonly ready: Promise<S.SessionPreviewEndpoint>;
  readonly closed: Promise<QuickTunnelClosed>;
  expiresAt?: number;
  private readonly readyD = deferred<S.SessionPreviewEndpoint>();
  private readonly ac = new AbortController();
  private readonly proxy: LocalPreviewProxyManager;
  private timer?: ReturnType<typeof setTimeout>;
  private endpoint?: S.SessionPreviewEndpoint;
  constructor(private readonly opts: Options) {
    this.proxy = new LocalPreviewProxyManager({ logger: opts.logger, now: opts.now });
    this.ready = this.readyD.promise;
    this.closed = this.run();
  }
  get active() {
    return this.endpoint !== undefined && this.activity(false);
  }
  activity(renew: boolean): boolean {
    if (this.ac.signal.aborted) return false;
    if (this.expiresAt === undefined) return true;
    if (this.opts.now() >= this.expiresAt) return (this.ac.abort(stopErr('idle_timeout')), false);
    if (renew) this.armIdle();
    return true;
  }
  async close(reason: S.PreviewCloseReason) {
    this.cancel(reason);
    const res = await this.closed;
    if (res.error) throw res.error;
  }
  cancel(reason: S.PreviewCloseReason) {
    this.ac.abort(stopErr(reason));
  }
  private armIdle() {
    clearTimeout(this.timer);
    const ttl = S.DEFAULT_PREVIEW_IDLE_TIMEOUT_MS;
    this.expiresAt = this.opts.now() + ttl;
    this.timer = setTimeout(() => this.activity(false), ttl);
    this.timer.unref?.();
  }
  private async run(): Promise<QuickTunnelClosed> {
    let child: CloudflaredProcess | undefined;
    let out: QuickTunnelClosed = {};
    const { signal } = this.ac;
    const o = this.opts;
    try {
      const binary = await (o.download ?? ensureCloudflaredBinary)({
        runtimeBaseUrl: o.runtimeBaseUrl,
        signal,
      });
      signal.throwIfAborted();
      const local = await this.proxy.acquire({
        ...o,
        remote: true,
        onActivity: (r) => this.activity(o.renewOnTraffic === false ? false : r),
        getExpiresAt: () => this.expiresAt,
      });
      signal.throwIfAborted();
      child = await (o.start ?? startCloudflaredProcess)({
        binary,
        proxyOrigin: new URL(local.viewerUrl).origin,
        signal,
      });
      void child.closed.then(
        (e) => !signal.aborted && this.ac.abort(e ?? new Error('cloudflared exited unexpectedly'))
      );
      signal.throwIfAborted();
      const ep = this.proxy.bindViewerOrigin(o.sessionId, child.origin);
      await (o.verify ?? verifyPreviewTunnelRoundTrip)({
        publicUrl: ep.viewerUrl,
        registered: child.registered,
        signal,
        fetch: getCliHttpFetch({ logger: o.logger }),
      });
      signal.throwIfAborted();
      this.endpoint = ep;
      this.armIdle();
      this.readyD.resolve(ep);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      signal.throwIfAborted();
    } catch (e) {
      out = isStop(e)
        ? { reason: e.previewReason }
        : { error: e instanceof Error ? e : new Error('Quick Tunnel failed', { cause: e }) };
    } finally {
      this.endpoint = undefined;
      clearTimeout(this.timer);
      const end = out.error ?? stopErr(out.reason ?? 'session_ended');
      this.ac.abort(end);
      const rs = await Promise.allSettled([this.proxy.closeAll('Closed'), child?.stop()]);
      const errs = rs.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
      if (errs.length) {
        const all = out.error ? [out.error, ...errs] : errs;
        const error = new AggregateError(all, 'Quick Tunnel cleanup failed', { cause: out.error });
        out = { cleanupFailed: true, error };
      }
      this.readyD.reject(out.error ?? end);
    }
    return out;
  }
}

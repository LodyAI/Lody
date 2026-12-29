import * as S from '@lody/shared';

type Res =
  | { kind: 'ok'; connection: S.PreviewConnection | undefined; expiresAt?: number }
  | { kind: 'skipped' }
  | { kind: 'error'; error: unknown };

export async function verifyRemotePreviewStatus(o: {
  directCandidate?: S.PreviewConnection & { status: 'active'; publicUrl: string };
  renewDirect?: boolean;
  signal?: AbortSignal;
  machineOffline?: boolean;
  stopOnDirectFailure?: boolean;
  requestStatus: () => Promise<S.SessionPreviewStatusResponse | null | undefined>;
  timeoutMessage?: string;
}): Promise<Res> {
  const { directCandidate: dc, signal, machineOffline: off } = o;
  let fb: S.PreviewConnection | undefined;
  const canProbe =
    dc && S.isQuickTunnelViewerUrl(dc.publicUrl) && typeof fetch === 'function' && !signal?.aborted;
  if (canProbe) {
    const ac = new AbortController();
    const abort = () => ac.abort();
    const t = setTimeout(abort, 4_000);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const p = new URL(dc.publicUrl);
      const u = new URL(S.PREVIEW_HEALTH_PATH, p.origin);
      const tok = p.searchParams.get('__lody_preview_token');
      if (tok) u.searchParams.set('__lody_preview_token', tok);
      if (o.renewDirect) u.searchParams.set('renew', '1');
      const r = await fetch(u.toString(), {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        signal: ac.signal,
      });
      const b = r.headers.get('content-type')?.toLowerCase().includes('application/json')
        ? ((await r.json().catch(() => null)) as Record<string, unknown> | null)
        : null;
      const okEp = typeof b?.endpointId !== 'string' || b.endpointId === dc.endpointId;
      if (r.status === 200 && b?.ok === true && okEp)
        return {
          kind: 'ok',
          connection: dc,
          expiresAt:
            typeof b.expiresAt === 'number' && Number.isFinite(b.expiresAt)
              ? b.expiresAt
              : undefined,
        };
      const closed = r.status === 410;
      if (closed || r.status === 530 || r.status === 502 || r.status === 503) {
        if (o.stopOnDirectFailure) return { kind: 'skipped' };
        const c: S.PreviewConnection = {
          ...dc,
          status: 'closed',
          closedReason: closed && b?.reason === 'expired' ? 'idle_timeout' : 'revoked',
          publicUrl: undefined,
        };
        if (off) return { kind: 'ok', connection: c };
        if (closed) fb = c;
      }
    } catch {
      /* fallback */
    } finally {
      (clearTimeout(t), signal?.removeEventListener('abort', abort));
    }
  }
  if (off || signal?.aborted) return { kind: 'skipped' };
  try {
    const r = await o.requestStatus();
    if (!r?.success)
      throw new Error(r?.message ?? o.timeoutMessage ?? 'Remote preview request timed out.');
    return { kind: 'ok', connection: r.connection, expiresAt: r.expiresAt };
  } catch (error) {
    return fb ? { kind: 'ok', connection: fb } : { kind: 'error', error };
  }
}

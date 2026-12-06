import { PREVIEW_HEALTH_PATH, isQuickTunnelViewerUrl } from '@lody/shared';

export type DirectPreviewHealthResult =
  | { kind: 'alive'; endpointId?: string; expiresAt?: number }
  | { kind: 'closed'; reason?: 'closed' | 'expired' }
  | { kind: 'tunnel-unavailable'; status: number }
  | { kind: 'fallback' };

const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 4_000;

export async function probePreviewHealthDirect(
  publicUrl: string,
  options?: {
    renew?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
    fetcher?: typeof fetch;
  }
): Promise<DirectPreviewHealthResult> {
  if (!isQuickTunnelViewerUrl(publicUrl)) {
    return { kind: 'fallback' };
  }
  const fetcher = options?.fetcher ?? globalThis.fetch;
  if (typeof fetcher !== 'function') {
    return { kind: 'fallback' };
  }
  let healthUrl: URL;
  try {
    const parsed = new URL(publicUrl);
    healthUrl = new URL(PREVIEW_HEALTH_PATH, parsed.origin);
    const token = parsed.searchParams.get('__lody_preview_token');
    if (token) {
      healthUrl.searchParams.set('__lody_preview_token', token);
    }
    if (options?.renew) {
      healthUrl.searchParams.set('renew', '1');
    }
  } catch {
    return { kind: 'fallback' };
  }

  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  if (options?.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return { kind: 'fallback' };
    }
    options.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const response = await fetcher(healthUrl.toString(), {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (response.status === 200) {
      if (!contentType.includes('application/json')) {
        return { kind: 'fallback' };
      }
      try {
        const body = (await response.json()) as {
          ok?: unknown;
          endpointId?: unknown;
          expiresAt?: unknown;
        };
        if (body?.ok === true) {
          return {
            kind: 'alive',
            endpointId: typeof body.endpointId === 'string' ? body.endpointId : undefined,
            expiresAt:
              typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
                ? body.expiresAt
                : undefined,
          };
        }
      } catch {
        return { kind: 'fallback' };
      }
      return { kind: 'fallback' };
    }
    if (response.status === 410) {
      let reason: 'closed' | 'expired' | undefined;
      if (contentType.includes('application/json')) {
        try {
          const body = (await response.json()) as { reason?: unknown };
          if (body?.reason === 'closed' || body?.reason === 'expired') {
            reason = body.reason;
          }
        } catch {
          reason = undefined;
        }
      }
      return { kind: 'closed', reason };
    }
    if (response.status === 530 || response.status === 502 || response.status === 503) {
      return { kind: 'tunnel-unavailable', status: response.status };
    }
    return { kind: 'fallback' };
  } catch {
    return { kind: 'fallback' };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onParentAbort);
  }
}

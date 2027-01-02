import type { MachineId, SessionId, WorkspaceId } from './index';

export type PreviewProtocol = 'http' | 'https';
export type PreviewTarget = {
  protocol: PreviewProtocol;
  host: string;
  port: number;
  path?: string;
};

const PREVIEW_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export const isLoopbackPreviewHost = (host: string): boolean => {
  const s = host.trim().toLowerCase();
  return PREVIEW_LOOPBACK_HOSTS.has(s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s);
};

export type PreviewCandidateStatus = 'none' | 'reported' | 'validating' | 'available' | 'invalid';
export type PreviewConnectionStatus = 'creating' | 'active' | 'closed' | 'failed';
export type PreviewCloseReason =
  | 'idle_timeout'
  | 'revoked'
  | 'session_ended'
  | 'replaced'
  | 'runtime_lost';
export type PreviewValidationStage = 'report' | 'create' | 'connect' | 'revoke';
export type PreviewErrorCode =
  | 'host_not_loopback'
  | 'host_prohibited'
  | 'target_changed'
  | 'user_confirmation_required'
  | 'invalid_port'
  | 'invalid_protocol'
  | 'session_mismatch'
  | 'session_not_found'
  | 'session_archived'
  | 'port_not_listening'
  | 'local_server_unreachable'
  | 'preview_already_active'
  | 'resource_limit_exceeded'
  | 'grant_denied'
  | 'tunnel_not_configured'
  | 'tunnel_creation_failed'
  | 'internal_error';

export type PreviewValidationResult = {
  lastCheckedAt: number;
  stage: PreviewValidationStage;
  ok: boolean;
  errorCode?: PreviewErrorCode;
  message?: string;
};

export type PreviewCandidateSource = {
  toolName?: string;
  devServerType?: string;
  command?: string;
  cwd?: string;
  pid?: number;
};

export type PreviewCandidate = {
  status: PreviewCandidateStatus;
  candidateId?: string;
  target?: PreviewTarget;
  source?: PreviewCandidateSource;
  reportedAt?: number;
  updatedAt?: number;
  validation?: PreviewValidationResult;
};

export type PreviewConnectionError = {
  stage: PreviewValidationStage;
  errorCode: PreviewErrorCode;
  message: string;
  retryable: boolean;
};

export type PreviewResourceLimits = {
  maxRequestBodyBytes: number;
  maxResponseBodyBytes: number;
  maxRequestDurationMs: number;
};

export type PreviewConnection = {
  status: PreviewConnectionStatus;
  endpointId?: string;
  publicUrl?: string;
  target?: PreviewTarget;
  approvedByUserId?: string;
  createdAt?: number;
  updatedAt?: number;
  idleTimeoutMs?: number;
  closedReason?: PreviewCloseReason;
  error?: PreviewConnectionError;
};

export const hasReportedPreviewTarget = (preview: {
  candidateStatus?: PreviewCandidateStatus;
  connectionStatus?: PreviewConnectionStatus;
}): boolean =>
  preview.candidateStatus === 'reported' ||
  preview.candidateStatus === 'validating' ||
  preview.candidateStatus === 'available' ||
  preview.connectionStatus === 'creating' ||
  preview.connectionStatus === 'active';

export type PreviewEndpointKind = 'local-proxy' | 'quick-tunnel';
export type PreviewEndpointCapabilities = { visualAnnotation: boolean; shareable: boolean };
export type SessionPreviewEndpoint = {
  endpointId: string;
  kind: PreviewEndpointKind;
  viewerUrl: string;
  shareUrl?: string;
  target: PreviewTarget;
  capabilities: PreviewEndpointCapabilities;
  createdAt: number;
  expiresAt?: number;
};

type PreviewResponseBase<T extends string> = {
  type: T;
  sessionId: SessionId;
  success: boolean;
  error?: PreviewErrorCode;
  message?: string;
};
type PreviewRequestScope = {
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
};

export type SessionPreviewEndpointAcquireResponse =
  PreviewResponseBase<'session/preview-endpoint-acquire_response'> & {
    endpoint?: SessionPreviewEndpoint;
  };
export type SessionPreviewEndpointReleaseResponse =
  PreviewResponseBase<'session/preview-endpoint-release_response'> & { endpointId?: string };

export type PreviewCandidateReportRequest = PreviewRequestScope & {
  type: 'session/preview-candidate-report';
  target: PreviewTarget;
  source?: PreviewCandidateSource;
};
export type PreviewCandidateReportResponse =
  PreviewResponseBase<'session/preview-candidate-report_response'> & {
    candidate?: PreviewCandidate;
  };

export type PreviewTargetApproval = {
  source: 'browser_address' | 'share_action';
  targetClass: 'loopback';
  target: PreviewTarget;
  confirmedByUserId: string;
  confirmedAt: number;
};

export type SessionPreviewCreateRequest = PreviewRequestScope & {
  type: 'session/preview-create';
  requestedByUserId: string;
  target: PreviewTarget;
  approval: PreviewTargetApproval;
  restart?: boolean;
};
export type SessionPreviewCreateResponse =
  PreviewResponseBase<'session/preview-create_response'> & { connection?: PreviewConnection };

export type SessionPreviewRevokeRequest = PreviewRequestScope & {
  type: 'session/preview-revoke';
  requestedByUserId: string;
  reason?: string;
  stopProcess?: boolean;
};
export type SessionPreviewRevokeResponse =
  PreviewResponseBase<'session/preview-revoke_response'> & { connection?: PreviewConnection };

export type SessionPreviewStatusRequest = PreviewRequestScope & {
  type: 'session/preview-status';
  requestedByUserId: string;
  renewEndpointId?: string;
};
export type SessionPreviewStatusResponse =
  PreviewResponseBase<'session/preview-status_response'> & {
    connection?: PreviewConnection;
    expiresAt?: number;
  };

export const DEFAULT_PREVIEW_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_PREVIEW_MAX_ACTIVE_TUNNELS_PER_MACHINE = 8;
export const PREVIEW_CREATE_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const PREVIEW_CREATE_RATE_LIMIT_MAX = 15;
export const DEFAULT_PREVIEW_RESOURCE_LIMITS: PreviewResourceLimits = {
  maxRequestBodyBytes: 10 * 1024 * 1024,
  maxResponseBodyBytes: 100 * 1024 * 1024,
  maxRequestDurationMs: 5 * 60 * 1000,
};
export const PREVIEW_ACCESS_TOKEN_QUERY_PARAM = '__lody_preview_token';
export const PREVIEW_ACCESS_TOKEN_COOKIE = 'lody_preview';
export const PREVIEW_HEALTH_PATH = '/__lody_preview_health';
export const DEFAULT_PREVIEW_CREATE_TIMEOUT_MS = 8 * 60_000;

export const isQuickTunnelViewerUrl = (value: string | undefined): value is string => {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/.test(url.hostname) &&
      (!url.searchParams.has(PREVIEW_ACCESS_TOKEN_QUERY_PARAM) ||
        Boolean(url.searchParams.get(PREVIEW_ACCESS_TOKEN_QUERY_PARAM)))
    );
  } catch {
    return false;
  }
};

const rawQueryParamName = (part: string): string => {
  const eq = part.indexOf('=');
  const raw = eq === -1 ? part : part.slice(0, eq);
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
};

export const removePreviewQueryParamFromSearch = (
  search: string,
  parameterName: string
): string => {
  const query = search.startsWith('?') ? search.slice(1) : search;
  if (!query) return '';
  const kept = query.split('&').filter((part) => rawQueryParamName(part) !== parameterName);
  return kept.length > 0 ? `?${kept.join('&')}` : '';
};

export const setPreviewQueryParamInUrl = (
  source: URL,
  parameterName: string,
  value: string
): URL => {
  const url = new URL(source.href);
  const pair = `${encodeURIComponent(parameterName)}=${encodeURIComponent(value)}`;
  const cleaned = removePreviewQueryParamFromSearch(url.search, parameterName);
  url.search = cleaned ? `${cleaned}&${pair}` : `?${pair}`;
  return url;
};

export const buildManagedPreviewViewerUrl = (
  publicUrl: string | URL,
  target: PreviewTarget
): URL => {
  const gateway = typeof publicUrl === 'string' ? new URL(publicUrl) : publicUrl;
  let viewer = new URL(`${gateway.origin}${target.path ?? '/'}`);
  gateway.searchParams.forEach((value, name) => {
    viewer = setPreviewQueryParamInUrl(viewer, name, value);
  });
  return viewer;
};

export type HeaderEntry = [name: string, value: string];

export const sanitizePreviewProxyResponseHeaders = (headers: HeaderEntry[]): HeaderEntry[] => {
  const out: HeaderEntry[] = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower === 'x-frame-options') continue;
    if (lower === 'content-security-policy') {
      const kept = value
        .split(';')
        .map((d) => d.trim())
        .filter((d) => d.length > 0 && d.split(/\s/, 1)[0]?.toLowerCase() !== 'frame-ancestors');
      if (kept.length > 0) out.push([name, kept.join('; ')]);
      continue;
    }
    out.push([name, value]);
  }
  return out;
};

export const PREVIEW_EMBEDDER_POLICY = 'credentialless';
export const PREVIEW_RESOURCE_POLICY = 'cross-origin';

export const applyPreviewEmbeddingHeaders = (headers: Headers): Headers => {
  headers.set('Cross-Origin-Embedder-Policy', PREVIEW_EMBEDDER_POLICY);
  headers.set('Cross-Origin-Resource-Policy', PREVIEW_RESOURCE_POLICY);
  return headers;
};

import {
  buildManagedPreviewViewerUrl,
  isQuickTunnelViewerUrl,
  removePreviewQueryParamFromSearch,
  setPreviewQueryParamInUrl,
  type PreviewConnection,
  type PreviewTarget,
} from '@lody/shared';

const isManagedCapabilityParam = (name: string): boolean =>
  name.startsWith('__lody_preview_') || name.startsWith('__lody_local_preview_');

const removeManagedCapabilityParams = (url: URL): void => {
  for (const name of [...url.searchParams.keys()]) {
    if (isManagedCapabilityParam(name)) {
      url.search = removePreviewQueryParamFromSearch(url.search, name);
    }
  }
};

export const hasUsableManagedPreviewUrl = (
  connection: PreviewConnection | null | undefined
): connection is PreviewConnection & { status: 'active'; publicUrl: string } =>
  connection?.status === 'active' &&
  Boolean(connection.endpointId && connection.target) &&
  isQuickTunnelViewerUrl(connection.publicUrl);

export const samePreviewTargetOrigin = (
  left: PreviewTarget | undefined,
  right: PreviewTarget
): boolean =>
  !!left &&
  left.protocol === right.protocol &&
  left.host.toLowerCase() === right.host.toLowerCase() &&
  left.port === right.port;

export const sameManagedCapabilityEndpoint = (leftUrl: string, rightUrl: string): boolean => {
  try {
    const left = new URL(leftUrl);
    const right = new URL(rightUrl);
    return (
      left.origin === right.origin &&
      left.searchParams.get('__lody_preview_token') ===
        right.searchParams.get('__lody_preview_token') &&
      left.searchParams.get('__lody_local_preview_token') ===
        right.searchParams.get('__lody_local_preview_token')
    );
  } catch {
    return false;
  }
};

export const buildManagedViewerUrl = (publicUrl: string, target: PreviewTarget): string =>
  buildManagedPreviewViewerUrl(publicUrl, target).toString();

export const buildManagedViewerUrlForLogicalUrl = (
  viewerUrl: string,
  logicalUrl: string
): string => {
  const viewer = new URL(viewerUrl);
  const logical = new URL(logicalUrl);
  let next = new URL(`${viewer.origin}${logical.pathname}${logical.search}${logical.hash}`);
  for (const [name, value] of viewer.searchParams) {
    if (isManagedCapabilityParam(name)) next = setPreviewQueryParamInUrl(next, name, value);
  }
  return next.toString();
};

export const toManagedLogicalUrl = (viewerLocation: string, logicalUrl: string): string => {
  const logical = new URL(logicalUrl);
  const viewer = new URL(viewerLocation, logical);
  logical.pathname = viewer.pathname;
  logical.search = viewer.search;
  logical.hash = viewer.hash;
  removeManagedCapabilityParams(logical);
  return logical.toString();
};

export const getManagedPageKey = (urlOrPath: string, logicalBaseUrl: string): string => {
  const url = new URL(urlOrPath, logicalBaseUrl);
  removeManagedCapabilityParams(url);
  return `${url.pathname}${url.search}${url.hash}`;
};

import { createContext, useContext } from 'react';
import * as shared from '@lody/shared';
import { LRUCache } from '@/lib/lru-cache';
import {
  moveNodePreservingState,
  supportsStatePreservingMove,
} from '@/lib/state-preserving-iframe-host';

export const DevicePreviewPlatformContext = createContext<'ios' | 'android'>('ios');
export const useDevicePreviewPlatform = () => useContext(DevicePreviewPlatformContext);
export type DevicePreviewExterior = { geometry: shared.IosSimulatorExterior; imageUrl: string };
export type DevicePreviewFrameEntry = {
  iframe: HTMLIFrameElement;
  viewerUrl: string;
  viewerOrigin: string;
  operationId: string;
  loaded: boolean;
  parentPort: MessagePort | null;
  sentVisible: boolean | null;
  screenAspect: number | null;
  exterior?: DevicePreviewExterior;
};

const canMove = supportsStatePreservingMove;

export function parseExteriorObjectUrl(geom: unknown, png: unknown): DevicePreviewExterior | null {
  const p = shared.IosSimulatorExteriorSchema.safeParse(geom);
  const b =
    png instanceof Uint8Array ? png : png instanceof ArrayBuffer ? new Uint8Array(png) : null;
  if (
    !p.success ||
    !b ||
    b.byteLength < 8 ||
    b.byteLength > shared.IOS_SIMULATOR_BEZEL_MAX_BYTES ||
    !shared.isIosSimulatorBezelPng(b, p.data)
  )
    return null;
  return {
    geometry: p.data,
    imageUrl: URL.createObjectURL(new Blob([b as Uint8Array<ArrayBuffer>], { type: 'image/png' })),
  };
}

export type DevicePreviewCacheScope = {
  readonly platform: 'ios' | 'android';
  readonly userId: string;
  readonly workspaceId: shared.WorkspaceId | null;
  readonly sessionId: shared.SessionId;
  readonly instanceId?: string;
  readonly machineId: shared.MachineId;
};

type ScopedEntry<T> = {
  readonly scope: DevicePreviewCacheScope | null;
  readonly value: T;
};

export function buildDevicePreviewCacheKey(scope: DevicePreviewCacheScope): string {
  const scopedSessionId = scope.instanceId
    ? `${scope.sessionId}:${scope.instanceId}`
    : scope.sessionId;
  return `${scope.platform}:${scope.userId}:${scope.workspaceId ?? ''}:${scopedSessionId}:${scope.machineId}`;
}

const destroy = (e: DevicePreviewFrameEntry) => {
  e.parentPort?.close();
  if (e.exterior) URL.revokeObjectURL(e.exterior.imageUrl);
  Object.assign(e, { parentPort: null, exterior: undefined });
  e.iframe.remove();
};

const snapshots = new LRUCache<string, ScopedEntry<unknown>>(20);
const frames = new LRUCache<string, ScopedEntry<DevicePreviewFrameEntry>>(4, {
  onEvict: (_k, entry) => destroy(entry.value),
});
let parking: HTMLDivElement | null = null;

const moveFrame = (parent: HTMLElement, e: DevicePreviewFrameEntry) => {
  if (moveNodePreservingState(parent, e.iframe)) return true;
  e.parentPort?.close();
  Object.assign(e, { loaded: false, parentPort: null });
  return false;
};

export const readDevicePreviewSnapshot = <T>(k: string) =>
  (snapshots.get(k)?.value as T | undefined) ?? null;
export const rememberDevicePreviewSnapshot = (
  k: string,
  s: unknown,
  scope?: DevicePreviewCacheScope
) => void snapshots.set(k, { scope: scope ?? snapshots.get(k)?.scope ?? null, value: s });
export const clearDevicePreviewFrame = (k: string) => {
  const e = frames.get(k);
  if (!e) return;
  frames.delete(k);
  destroy(e.value);
};

const matchesDevicePreviewScope = (
  entryScope: DevicePreviewCacheScope | null,
  filter: {
    readonly platform?: 'ios' | 'android';
    readonly workspaceId: shared.WorkspaceId;
    readonly sessionId?: shared.SessionId;
    readonly instanceId?: string;
  }
): boolean => {
  if (!entryScope) return false;
  if (filter.platform && entryScope.platform !== filter.platform) return false;
  if (entryScope.workspaceId !== filter.workspaceId) return false;
  if (filter.sessionId && entryScope.sessionId !== filter.sessionId) return false;
  if (filter.instanceId !== undefined && entryScope.instanceId !== filter.instanceId) return false;
  return true;
};

export const clearDevicePreviewForScope = (scope: {
  readonly platform?: 'ios' | 'android';
  readonly workspaceId: shared.WorkspaceId;
  readonly sessionId?: shared.SessionId;
  readonly instanceId?: string;
}) => {
  for (const key of [...frames.keys()]) {
    const entry = frames.get(key);
    if (entry && matchesDevicePreviewScope(entry.scope, scope)) clearDevicePreviewFrame(key);
  }
  for (const key of [...snapshots.keys()]) {
    const entry = snapshots.get(key);
    if (entry && matchesDevicePreviewScope(entry.scope, scope)) snapshots.delete(key);
  }
};
export const clearDevicePreviewOutsideWorkspace = (workspaceId: shared.WorkspaceId | null) => {
  const keep = (entryScope: DevicePreviewCacheScope | null): boolean =>
    workspaceId !== null && entryScope !== null && entryScope.workspaceId === workspaceId;
  for (const key of [...frames.keys()]) {
    const entry = frames.get(key);
    if (!keep(entry?.scope ?? null)) clearDevicePreviewFrame(key);
  }
  for (const key of [...snapshots.keys()]) {
    const entry = snapshots.get(key);
    if (!keep(entry?.scope ?? null)) snapshots.delete(key);
  }
};
export const clearAllDevicePreviewCaches = () => {
  for (const e of frames.values()) destroy(e.value);
  frames.clear();
  snapshots.clear();
};

export function acquireDevicePreviewFrame(o: {
  key?: string;
  scope?: DevicePreviewCacheScope;
  host: HTMLElement;
  viewerUrl: string;
  viewerOrigin: string;
  operationId: string;
  title: string;
  cls?: string;
}) {
  const ownerDocument = o.host.ownerDocument ?? document;
  const isForeignDocument = ownerDocument !== document;
  if (isForeignDocument) {
    if (o.key) clearDevicePreviewFrame(o.key);
    const iframe = ownerDocument.createElement('iframe');
    if (o.cls) iframe.className = o.cls;
    Object.assign(iframe, {
      title: o.title,
      draggable: false,
      referrerPolicy: 'no-referrer',
      src: o.viewerUrl,
    });
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    const entry: DevicePreviewFrameEntry = {
      iframe,
      viewerUrl: o.viewerUrl,
      viewerOrigin: o.viewerOrigin,
      operationId: o.operationId,
      loaded: false,
      parentPort: null,
      sentVisible: null,
      screenAspect: null,
    };
    o.host.appendChild(iframe);
    return { entry, reused: false };
  }
  const useCache = Boolean(o.key) && canMove();
  const prevScoped = useCache ? frames.get(o.key!) : undefined;
  const prev = prevScoped?.value;
  if (
    prev &&
    prev.viewerUrl === o.viewerUrl &&
    prev.viewerOrigin === o.viewerOrigin &&
    prev.operationId === o.operationId
  ) {
    prev.iframe.title = o.title;
    if (o.cls) prev.iframe.className = o.cls;
    frames.set(o.key!, {
      scope: o.scope ?? prevScoped?.scope ?? snapshots.get(o.key!)?.scope ?? null,
      value: prev,
    });
    return { entry: prev, reused: moveFrame(o.host, prev) && prev.loaded };
  }
  if (prev && o.key) clearDevicePreviewFrame(o.key);
  const iframe = document.createElement('iframe');
  if (o.cls) iframe.className = o.cls;
  Object.assign(iframe, {
    title: o.title,
    draggable: false,
    referrerPolicy: 'no-referrer',
    src: o.viewerUrl,
  });
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  const entry: DevicePreviewFrameEntry = {
    iframe,
    viewerUrl: o.viewerUrl,
    viewerOrigin: o.viewerOrigin,
    operationId: o.operationId,
    loaded: false,
    parentPort: null,
    sentVisible: null,
    screenAspect: null,
  };
  if (useCache) {
    frames.set(o.key!, { scope: o.scope ?? snapshots.get(o.key!)?.scope ?? null, value: entry });
  }
  o.host.appendChild(iframe);
  return { entry, reused: false };
}

export function releaseDevicePreviewFrame(key: string | undefined, entry: DevicePreviewFrameEntry) {
  if (!key || !canMove() || frames.get(key)?.value !== entry) return (destroy(entry), false);
  if (entry.parentPort) entry.parentPort.onmessage = null;
  if (!parking?.isConnected) {
    parking = Object.assign(document.createElement('div'), { inert: true });
    parking.style.cssText =
      'position:fixed;left:-10000px;top:0;width:390px;height:844px;visibility:hidden;pointer-events:none';
    parking.setAttribute('aria-hidden', 'true');
    document.body.appendChild(parking);
  }
  return moveFrame(parking, entry) ? true : (clearDevicePreviewFrame(key), false);
}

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
  const b = png instanceof Uint8Array ? png : png instanceof ArrayBuffer ? new Uint8Array(png) : null;
  if (!p.success || !b || b.byteLength < 8 || b.byteLength > shared.IOS_SIMULATOR_BEZEL_MAX_BYTES || !shared.isIosSimulatorBezelPng(b, p.data))
    return null;
  return { geometry: p.data, imageUrl: URL.createObjectURL(new Blob([b as Uint8Array<ArrayBuffer>], { type: 'image/png' })) };
}

const destroy = (e: DevicePreviewFrameEntry) => {
  e.parentPort?.close();
  if (e.exterior) URL.revokeObjectURL(e.exterior.imageUrl);
  Object.assign(e, { parentPort: null, exterior: undefined });
  e.iframe.remove();
};

const snapshots = new LRUCache<string, unknown>(20);
const frames = new LRUCache<string, DevicePreviewFrameEntry>(4, { onEvict: (_k, e) => destroy(e) });
let parking: HTMLDivElement | null = null;

const moveFrame = (parent: HTMLElement, e: DevicePreviewFrameEntry) => {
  if (moveNodePreservingState(parent, e.iframe)) return true;
  e.parentPort?.close();
  Object.assign(e, { loaded: false, parentPort: null });
  return false;
};

export const readDevicePreviewSnapshot = <T>(k: string) => (snapshots.get(k) as T | undefined) ?? null;
export const rememberDevicePreviewSnapshot = (k: string, s: unknown) => void snapshots.set(k, s);
export const clearDevicePreviewFrame = (k: string) => {
  const e = frames.get(k);
  if (!e) return;
  frames.delete(k);
  destroy(e);
};
export const clearAllDevicePreviewCaches = () => {
  for (const e of frames.values()) destroy(e);
  frames.clear();
  snapshots.clear();
};

export function acquireDevicePreviewFrame(
  o: { key?: string; host: HTMLElement; viewerUrl: string; viewerOrigin: string; operationId: string; title: string; cls?: string }
) {
  const ownerDocument = o.host.ownerDocument ?? document;
  const isForeignDocument = ownerDocument !== document;
  if (isForeignDocument) {
    if (o.key) clearDevicePreviewFrame(o.key);
    const iframe = ownerDocument.createElement('iframe');
    if (o.cls) iframe.className = o.cls;
    Object.assign(iframe, { title: o.title, draggable: false, referrerPolicy: 'no-referrer', src: o.viewerUrl });
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    const entry: DevicePreviewFrameEntry = { iframe, viewerUrl: o.viewerUrl, viewerOrigin: o.viewerOrigin, operationId: o.operationId, loaded: false, parentPort: null, sentVisible: null, screenAspect: null };
    o.host.appendChild(iframe);
    return { entry, reused: false };
  }
  const useCache = Boolean(o.key) && canMove();
  const prev = useCache ? frames.get(o.key!) : undefined;
  if (prev && prev.viewerUrl === o.viewerUrl && prev.viewerOrigin === o.viewerOrigin && prev.operationId === o.operationId) {
    prev.iframe.title = o.title;
    if (o.cls) prev.iframe.className = o.cls;
    frames.set(o.key!, prev);
    return { entry: prev, reused: moveFrame(o.host, prev) && prev.loaded };
  }
  if (prev && o.key) clearDevicePreviewFrame(o.key);
  const iframe = document.createElement('iframe');
  if (o.cls) iframe.className = o.cls;
  Object.assign(iframe, { title: o.title, draggable: false, referrerPolicy: 'no-referrer', src: o.viewerUrl });
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  const entry: DevicePreviewFrameEntry = { iframe, viewerUrl: o.viewerUrl, viewerOrigin: o.viewerOrigin, operationId: o.operationId, loaded: false, parentPort: null, sentVisible: null, screenAspect: null };
  if (useCache) frames.set(o.key!, entry);
  o.host.appendChild(iframe);
  return { entry, reused: false };
}

export function releaseDevicePreviewFrame(key: string | undefined, entry: DevicePreviewFrameEntry) {
  if (!key || !canMove() || frames.get(key) !== entry) return destroy(entry), false;
  if (entry.parentPort) entry.parentPort.onmessage = null;
  if (!parking?.isConnected) {
    parking = Object.assign(document.createElement('div'), { inert: true });
    parking.style.cssText = 'position:fixed;left:-10000px;top:0;width:390px;height:844px;visibility:hidden;pointer-events:none';
    parking.setAttribute('aria-hidden', 'true');
    document.body.appendChild(parking);
  }
  return moveFrame(parking, entry) ? true : (clearDevicePreviewFrame(key), false);
}

import { z } from 'zod';
import {
  ElectronLoginStateSchema,
  type ElectronPublicBrowserBounds,
  type ElectronPublicBrowserExternalSourceKind,
  type ElectronPublicBrowserState,
  type ElectronPublicBrowserInteraction,
  type ElectronPublicBrowserFocusEvent,
  type IpcPushMap,
  type IpcSendMap,
  type SendLocalSessionControlResult,
} from '@lody/shared/electron-ipc';
import { decodeExternalObject, formatBoundaryDecodeDiagnostic } from '@lody/shared/boundary-decode';
import type { LocalSessionControlRequest, LocalSessionControlResponse } from '@lody/shared';
import { LocalSessionControlResponseSchema } from '@lody/shared/message-schemas';
import { recordClientLog } from './client-log';
// This deliberately crosses from the shared renderer package into the Electron app at
// type level only. The import is erased from every browser bundle; see both packages'
// AGENTS.md files before changing it into a runtime dependency or duplicating the API.
import type { ElectronIpcServices } from '../../../../apps/electron/src/main/ipc/register-services';

export type IpcServices = ElectronIpcServices;

export type LodyIpcInvokeBridge = {
  privateSessions?: boolean;
  readonly ownerRemovalRotatesKey?: boolean;
  nativeWorkspaceMeta?: boolean;
  appServerStreams?: boolean;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  on?: (channel: string, listener: (payload: unknown) => void) => () => void;
  send?: (channel: string, payload?: unknown) => void;
};

let ipcBridgeOverride: LodyIpcInvokeBridge | null = null;

/**
 * Installs (or clears) a renderer IPC router override (e.g., `app-server-bridge`
 * session router) so product providers transparently route enabled channels over
 * the direct `MessagePort` without touching `window.ipc` on Stable.
 */
export function setElectronIpcBridgeOverride(bridge: LodyIpcInvokeBridge | null): void {
  ipcBridgeOverride = bridge;
}

export function getElectronIpcBridgeOverride(): LodyIpcInvokeBridge | null {
  return ipcBridgeOverride;
}

export function createLodyIpcProxy<T extends Record<string, object> = IpcServices>(
  ipc: LodyIpcInvokeBridge | null | undefined
): T | null {
  if (!ipc) return null;
  const cache = new Map<string, object>();
  return new Proxy({} as T, {
    get(_target, groupName: string) {
      let group = cache.get(groupName);
      if (!group) {
        group = new Proxy(
          {},
          {
            get(_g, methodName: string) {
              return (...args: unknown[]) => ipc.invoke(`${groupName}.${methodName}`, ...args);
            },
          }
        );
        cache.set(groupName, group);
      }
      return group;
    },
  });
}

function readIpcBridge(): LodyIpcInvokeBridge | null {
  if (ipcBridgeOverride) return ipcBridgeOverride;
  if (typeof window === 'undefined') return null;
  return window.ipc ?? null;
}

export function hasNativeWorkspaceMetaBridge(): boolean {
  if (ipcBridgeOverride) {
    return Boolean(
      ipcBridgeOverride.nativeWorkspaceMeta ||
      (typeof window !== 'undefined' && window.ipc?.nativeWorkspaceMeta)
    );
  }
  return typeof window !== 'undefined' && Boolean(window.ipc?.nativeWorkspaceMeta);
}

export function getIpcServices(): IpcServices | null {
  return createLodyIpcProxy<IpcServices>(readIpcBridge());
}

const ElectronWindowTargetSchema = z
  .object({
    workspace: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  })
  .passthrough();

const PreparedWindowTargetSchema = ElectronWindowTargetSchema.extend({
  preparationId: z.string().min(1),
});

let ipcPushSchemas: Partial<{ [K in keyof IpcPushMap]: z.ZodType<IpcPushMap[K]> }> | undefined;
const getIpcPushSchemas = (): Partial<{ [K in keyof IpcPushMap]: z.ZodType<IpcPushMap[K]> }> => {
  ipcPushSchemas ??= {
    'auth.loginState': ElectronLoginStateSchema,
    'app.deepLink': z.string(),
    'app.menuAction': z.string(),
    'app.previewFocusExit': z.null(),
    'app.fullscreen': z.boolean(),
    'publicBrowser.focus': z
      .object({ browserId: z.string().min(1), focused: z.boolean() })
      .strict(),
    'app.companionFullscreen': z
      .object({ name: z.string().min(1), fullscreen: z.boolean() })
      .strict(),
    'loro.status': z.boolean(),
    'app.nativeTheme': z.enum(['light', 'dark']),
    'app.windowTarget': ElectronWindowTargetSchema,
    'app.prepareWindowTarget': PreparedWindowTargetSchema,
    'app.activatePreparedWindow': PreparedWindowTargetSchema,
    'e2ee.accessLost': z
      .object({ workspaceId: z.string().min(1), reason: z.literal('reader-dropped').optional() })
      .passthrough(),
    'e2ee.sealingHeld': z
      .object({ workspaceId: z.string().min(1), held: z.boolean() })
      .passthrough(),
  };
  return ipcPushSchemas;
};

function decodeIpcPushPayload<K extends keyof IpcPushMap>(
  channel: K,
  payload: unknown
): { ok: true; data: IpcPushMap[K] } | { ok: false } {
  const schema = getIpcPushSchemas()[channel] as z.ZodType<IpcPushMap[K]> | undefined;
  if (!schema) {
    return { ok: true, data: payload as IpcPushMap[K] };
  }
  const decoded = decodeExternalObject(`electron.ipc.push.${channel}`, schema, payload, {
    onDiagnostic: (diagnostic) => {
      const summary = formatBoundaryDecodeDiagnostic(diagnostic);
      console.warn(`[IPC] ${summary}`);
      recordClientLog('warn', 'boundary.decode', summary, {
        boundary: diagnostic.boundary,
        kind: diagnostic.kind,
        issueCount: diagnostic.issueCount,
      });
    },
  });
  return decoded.ok ? { ok: true, data: decoded.data } : { ok: false };
}

export function onIpcEvent<K extends keyof IpcPushMap>(
  channel: K,
  handler: (payload: IpcPushMap[K]) => void
): () => void {
  const bridge = readIpcBridge();
  const subscribe = bridge?.on ?? (typeof window !== 'undefined' ? window.ipc?.on : undefined);
  if (!subscribe) return () => {};
  return subscribe(channel, (payload) => {
    const decoded = decodeIpcPushPayload(channel, payload);
    if (decoded.ok) {
      handler(decoded.data);
    }
  });
}

export function sendIpc<K extends keyof IpcSendMap>(channel: K, payload: IpcSendMap[K]): void {
  const bridge = readIpcBridge();
  const send = bridge?.send ?? (typeof window !== 'undefined' ? window.ipc?.send : undefined);
  send?.(channel, payload);
}

export async function sendLocalSessionControl(
  message: LocalSessionControlRequest,
  onResponse?: (response: LocalSessionControlResponse) => void
): Promise<SendLocalSessionControlResult> {
  const services = getIpcServices();
  if (!services) return { ok: false, error: 'ipc_unavailable' };
  const requestId = crypto.randomUUID();
  const stop = onIpcEvent('sessionControl.response', (event) => {
    if (event.requestId !== requestId) return;
    const parsed = LocalSessionControlResponseSchema.safeParse(event.response, { jitless: true });
    if (parsed.success) onResponse?.(parsed.data as LocalSessionControlResponse);
  });
  try {
    return await services.sessionControl.send({ requestId, message });
  } finally {
    stop();
  }
}

export function getPublicBrowserBridge() {
  const services = getIpcServices();
  if (!services) return null;
  const pub = services.publicBrowser;
  return {
    capability: 'web-contents-view-v1' as const,
    create: (browserId: string, bounds: ElectronPublicBrowserBounds, targetWindowName?: string) =>
      pub.create({ browserId, bounds, ...(targetWindowName ? { targetWindowName } : {}) }),
    navigate: (browserId: string, url: string) => pub.navigate({ browserId, url }),
    back: (browserId: string) => pub.back({ browserId }),
    forward: (browserId: string) => pub.forward({ browserId }),
    reload: (browserId: string) => pub.reload({ browserId }),
    stop: (browserId: string) => pub.stop({ browserId }),
    setBounds: (
      browserId: string,
      bounds: ElectronPublicBrowserBounds,
      targetWindowName?: string
    ) => pub.setBounds({ browserId, bounds, ...(targetWindowName ? { targetWindowName } : {}) }),
    setVisible: (browserId: string, visible: boolean, trackInteraction?: boolean) =>
      pub.setVisible({
        browserId,
        visible,
        ...(trackInteraction === undefined ? {} : { trackInteraction }),
      }),
    captureSnapshot: (browserId: string) => pub.captureSnapshot({ browserId }),
    destroy: (browserId: string) => pub.destroy({ browserId }),
    clearSiteData: (browserId: string, url: string) => pub.clearSiteData({ browserId, url }),
    listExternalProfiles: () => pub.listExternalProfiles(),
    importCookies: (
      browserId: string,
      source: ElectronPublicBrowserExternalSourceKind,
      profileId: string,
      url: string
    ) => pub.importCookies({ browserId, source, profileId, url }),
    onState: (handler: (state: ElectronPublicBrowserState) => void) =>
      onIpcEvent('publicBrowser.state', handler),
    onInteraction: (handler: (event: ElectronPublicBrowserInteraction) => void) =>
      onIpcEvent('publicBrowser.interaction', handler),
    onFocus: (handler: (event: ElectronPublicBrowserFocusEvent) => void) =>
      onIpcEvent('publicBrowser.focus', handler),
  };
}

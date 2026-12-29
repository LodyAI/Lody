import type { LodyIpcInvokeBridge } from '@lody/components/lib/electron-ipc-client';
import { openLocalDirectoryPicker } from './directory-picker';
import { decodeBrowserWireValue, encodeBrowserWireValue } from './wire-codec';

type PlatformInfo = {
  os: string;
  osVersion: string;
  architecture: string;
  electronVersion: string;
  chromiumVersion: string;
  homeDir: string;
  machineName: string;
  preferredSystemLanguages: string[];
};

type PlatformResponse = {
  ok: true;
  platform: PlatformInfo;
  machineId: string | null;
};

type ServerFrame =
  | { type: 'hello'; platform: PlatformInfo }
  | { type: 'invoke-result'; id: string; ok: true; result: unknown }
  | { type: 'invoke-result'; id: string; ok: false; error: string }
  | { type: 'push'; channel: string; payload: unknown };

type PendingInvoke = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: number;
};

const INVOKE_TIMEOUT_MS = 60_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5_000;

function resolveWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/ipc`;
}

/**
 * Installs a browser WebSocket transport implementing the `window.ipc` contract
 * expected by `@lody/components` local composition, plus `window.__LODY_PLATFORM__`
 * and `window.__LODY_ELECTRON__`.
 */
export async function installWebIpcBridge(): Promise<{
  platform: PlatformInfo;
  dispose: () => void;
}> {
  let platformInfo: PlatformInfo = {
    os: 'linux',
    osVersion: 'unknown',
    architecture: 'unknown',
    electronVersion: 'local-web',
    chromiumVersion: 'browser',
    homeDir: '',
    machineName: 'localhost',
    preferredSystemLanguages: [...(navigator.languages ?? [])],
  };

  try {
    const res = await fetch('/api/platform', { credentials: 'same-origin' });
    if (res.ok) {
      const data = (await res.json()) as PlatformResponse;
      if (data.ok && data.platform) {
        platformInfo = {
          ...data.platform,
          preferredSystemLanguages: [...(navigator.languages ?? [])],
        };
      }
    }
  } catch {
    // WebSocket hello will still update platform info once connected.
  }

  let ws: WebSocket | null = null;
  let disposed = false;
  let reconnectAttempt = 0;
  let reconnectTimer: number | null = null;
  let requestCounter = 0;
  const pendingInvokes = new Map<string, PendingInvoke>();
  const outboundQueue: string[] = [];
  const pushListeners = new Map<string, Set<(payload: unknown) => void>>();
  let subscribedLoro = false;
  let subscribedCli = false;

  const emitPush = (channel: string, payload: unknown) => {
    const listeners = pushListeners.get(channel);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch (error) {
        console.error(`[local-web/ipc] push listener failed for ${channel}`, error);
      }
    }
  };

  const sendRaw = (frame: unknown) => {
    const encoded = JSON.stringify(encodeBrowserWireValue(frame));
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(encoded);
      return;
    }
    outboundQueue.push(encoded);
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(reconnectAttempt, 6));
    reconnectAttempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (disposed) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const socket = new WebSocket(resolveWsUrl());
    ws = socket;

    socket.addEventListener('open', () => {
      reconnectAttempt = 0;
      while (outboundQueue.length > 0 && socket.readyState === WebSocket.OPEN) {
        const next = outboundQueue.shift();
        if (next) socket.send(next);
      }
      if (subscribedLoro) {
        socket.send(JSON.stringify({ type: 'send', channel: 'loro.subscribe', payload: null }));
      }
      if (subscribedCli) {
        socket.send(JSON.stringify({ type: 'send', channel: 'cli.subscribe', payload: null }));
      }
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let frame: ServerFrame;
      try {
        frame = JSON.parse(event.data) as ServerFrame;
      } catch {
        return;
      }
      if (frame.type === 'hello') {
        platformInfo = {
          ...frame.platform,
          preferredSystemLanguages: [...(navigator.languages ?? [])],
        };
        window.__LODY_PLATFORM__ = platformInfo;
        return;
      }
      if (frame.type === 'push') {
        emitPush(frame.channel, decodeBrowserWireValue(frame.payload));
        return;
      }
      if (frame.type === 'invoke-result') {
        const pending = pendingInvokes.get(frame.id);
        if (!pending) return;
        pendingInvokes.delete(frame.id);
        window.clearTimeout(pending.timeout);
        if (frame.ok) {
          pending.resolve(decodeBrowserWireValue(frame.result));
        } else {
          pending.reject(new Error(frame.error));
        }
      }
    });

    socket.addEventListener('close', () => {
      if (ws === socket) {
        ws = null;
      }
      emitPush('loro.status', false);
      for (const [id, pending] of pendingInvokes) {
        pendingInvokes.delete(id);
        window.clearTimeout(pending.timeout);
        pending.reject(new Error('local_web_ipc_disconnected'));
      }
      scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // close event handles reconnect
    });
  };

  const invokeOverWs = (channel: string, args: unknown[]): Promise<unknown> => {
    connect();
    const id = `web-${++requestCounter}`;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        pendingInvokes.delete(id);
        reject(new Error(`IPC invoke timeout: ${channel}`));
      }, INVOKE_TIMEOUT_MS);
      pendingInvokes.set(id, { resolve, reject, timeout });
      sendRaw({ type: 'invoke', id, channel, args });
    });
  };

  const bridge: LodyIpcInvokeBridge = {
    nativeWorkspaceMeta: false,
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === 'app.openExternalUrl') {
        const url = typeof args[0] === 'string' ? args[0] : '';
        if (url && /^https?:\/\//i.test(url)) {
          window.open(url, '_blank', 'noopener,noreferrer');
          return { opened: true, url };
        }
        return { opened: false, error: 'invalid_url' };
      }
      if (channel === 'terminal.readClipboardText') {
        try {
          return await navigator.clipboard.readText();
        } catch {
          return '';
        }
      }
      if (channel === 'terminal.writeClipboardText') {
        const text = typeof args[0] === 'string' ? args[0] : '';
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          // clipboard permission denied
        }
        return undefined;
      }
      if (channel === 'localProjects.selectDirectory') {
        const selectedPath = await openLocalDirectoryPicker(platformInfo.homeDir || undefined);
        if (!selectedPath) return null;
        const state = (await invokeOverWs('cli.getState', [])) as {
          runtime?: { machineId?: string };
        };
        const machineId = state?.runtime?.machineId;
        if (!machineId) {
          return {
            errorCode: 'daemon_unavailable',
            message: 'Local Lody daemon is not running yet.',
            rootPath: selectedPath,
          };
        }
        return { rootPath: selectedPath, machineId };
      }
      return await invokeOverWs(channel, args);
    },
    on: (channel: string, listener: (payload: unknown) => void) => {
      let set = pushListeners.get(channel);
      if (!set) {
        set = new Set();
        pushListeners.set(channel, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) {
          pushListeners.delete(channel);
        }
      };
    },
    send: (channel: string, payload?: unknown) => {
      if (channel === 'loro.subscribe') subscribedLoro = true;
      if (channel === 'cli.subscribe') subscribedCli = true;
      connect();
      sendRaw({ type: 'send', channel, payload });
    },
  };

  window.__LODY_ELECTRON__ = true;
  window.__LODY_PLATFORM__ = platformInfo;
  window.ipc = bridge as typeof window.ipc;

  connect();

  return {
    platform: platformInfo,
    dispose: () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      ws?.close();
      ws = null;
    },
  };
}

import WebSocket from 'ws';
import type { BotConnectionRuntimeStatus, BotConnectionState } from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import { resolveProxyAgentCore } from '@/utils/proxy-core';
import { resolveFeishuApiBaseUrl, type FeishuDomain } from './feishu-format';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  FeishuFragmentCache,
  Pbbp2FrameType,
  Pbbp2HeaderKey,
  Pbbp2MessageType,
  type Pbbp2Frame,
} from './feishu-proto';

const DEFAULT_PING_INTERVAL_MS = 120_000;
const DEFAULT_RECONNECT_INTERVAL_MS = 15_000;
const DEFAULT_RECONNECT_NONCE_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_PING_TIMEOUT_MS = 30_000;
const WS_RETRYABLE_ERROR_CODES = new Set([1, 1000040343]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

interface FeishuWsClientConfig {
  readonly PingInterval?: number;
  readonly ReconnectCount?: number;
  readonly ReconnectInterval?: number;
  readonly ReconnectNonce?: number;
}

export interface FeishuWsSocketLike {
  readonly readyState: number;
  send(data: Uint8Array, cb?: (err?: Error) => void): void;
  close(): void;
  terminate(): void;
  on(event: 'open', listener: () => void): this;
  on(
    event: 'message',
    listener: (data: Buffer | ArrayBuffer | Buffer[] | Uint8Array) => void
  ): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  removeAllListeners(): this;
}

export type FeishuWsFactory = (url: string, options: WebSocket.ClientOptions) => FeishuWsSocketLike;

export interface FeishuWsClientOptions {
  readonly connectionId: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly domain?: FeishuDomain;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: FeishuWsFactory;
  readonly now?: () => number;
  readonly handshakeTimeoutMs?: number;
  readonly pingTimeoutMs?: number;
  readonly onEvent: (
    event: Record<string, unknown>
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  readonly onStatusChange?: (status: BotConnectionRuntimeStatus) => void;
}

function toUint8Array(raw: Buffer | ArrayBuffer | Buffer[] | Uint8Array): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return new Uint8Array(raw);
}

/**
 * Persistent Feishu / Lark WebSocket long-connection client speaking `pbbp2` binary frames.
 *
 * Negotiates the dynamic gateway URL via `POST /callback/ws/endpoint`, maintains ping/pong
 * keepalive & liveness watchdog, reassembles chunked event frames, ACKs events immediately
 * (<3s Feishu deadline), and cleans up sockets/timers deterministically on `close()`.
 */
export class FeishuWsClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly createWebSocket: FeishuWsFactory;
  private readonly now: () => number;
  private readonly handshakeTimeoutMs: number;
  private readonly pingTimeoutMs: number;
  private readonly fragments: FeishuFragmentCache;

  private socket: FeishuWsSocketLike | null = null;
  private pendingSocket: FeishuWsSocketLike | null = null;
  private connectAbortController: AbortController | null = null;
  private pendingConnectCancel: (() => void) | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private pingIntervalMs = DEFAULT_PING_INTERVAL_MS;
  private reconnectCount = -1;
  private reconnectIntervalMs = DEFAULT_RECONNECT_INTERVAL_MS;
  private reconnectNonceMs = DEFAULT_RECONNECT_NONCE_MS;
  private serviceId = 0;

  private closed = false;
  private hasEverConnected = false;
  private reconnectGeneration = 0;
  private reconnectAttempts = 0;
  private state: BotConnectionState = 'disconnected';
  private lastConnectedAt: number | undefined;
  private lastError: string | undefined;

  constructor(private readonly options: FeishuWsClientOptions) {
    this.baseUrl = resolveFeishuApiBaseUrl(options.domain ?? 'feishu');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.createWebSocket =
      options.createWebSocket ?? ((url, opts) => new WebSocket(url, opts) as FeishuWsSocketLike);
    this.now = options.now ?? Date.now;
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs !== undefined &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? options.handshakeTimeoutMs
        : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.fragments = new FeishuFragmentCache({ now: this.now });
  }

  getRuntimeStatus(): BotConnectionRuntimeStatus {
    return {
      connectionId: this.options.connectionId,
      state: this.state,
      ...(this.lastConnectedAt !== undefined ? { lastConnectedAt: this.lastConnectedAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.reconnectAttempts > 0 ? { reconnectAttempts: this.reconnectAttempts } : {}),
    };
  }

  private applyClientConfig(cfg: FeishuWsClientConfig | undefined): void {
    if (!cfg) return;
    if (typeof cfg.PingInterval === 'number' && cfg.PingInterval > 0) {
      this.pingIntervalMs = cfg.PingInterval * 1000;
    }
    if (typeof cfg.ReconnectCount === 'number') {
      this.reconnectCount = cfg.ReconnectCount;
    }
    if (typeof cfg.ReconnectInterval === 'number' && cfg.ReconnectInterval > 0) {
      this.reconnectIntervalMs = cfg.ReconnectInterval * 1000;
    }
    if (typeof cfg.ReconnectNonce === 'number' && cfg.ReconnectNonce >= 0) {
      this.reconnectNonceMs = cfg.ReconnectNonce * 1000;
    }
  }

  private setState(next: BotConnectionState, error?: string): void {
    const changed = this.state !== next || this.lastError !== error;
    this.state = next;
    this.lastError = error;
    if (next === 'connected') {
      this.lastConnectedAt = this.now();
      this.reconnectAttempts = 0;
      this.hasEverConnected = true;
    }
    if (changed) {
      try {
        this.options.onStatusChange?.(this.getRuntimeStatus());
      } catch {
        // Ignore observer callback failures.
      }
    }
  }

  private async attemptConnect(generation: number): Promise<void> {
    if (this.closed || generation !== this.reconnectGeneration) return;
    const result = await this.connectOnce(generation);
    if (this.closed || generation !== this.reconnectGeneration) {
      this.discardSocket();
      return;
    }
    if (result.ok) {
      this.setState('connected');
      return;
    }
    if (!result.retryable) {
      this.setState('error', result.error);
      return;
    }
    this.scheduleReconnect(generation, result.error);
  }

  async start(): Promise<void> {
    this.closed = false;
    this.reconnectAttempts = 0;
    const generation = ++this.reconnectGeneration;
    this.clearTimers();
    this.abortPendingConnect();
    this.fragments.start();
    this.setState('connecting');
    await this.attemptConnect(generation);
  }

  close(): void {
    this.closed = true;
    this.reconnectGeneration += 1;
    this.clearTimers();
    this.abortPendingConnect();
    this.fragments.destroy();
    this.discardSocket();
    this.setState('disconnected');
  }

  private clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
    if (timer) clearTimeout(timer);
    return null;
  }

  private clearTimers(): void {
    this.handshakeTimer = this.clearTimer(this.handshakeTimer);
    this.pingTimer = this.clearTimer(this.pingTimer);
    this.livenessTimer = this.clearTimer(this.livenessTimer);
    this.reconnectTimer = this.clearTimer(this.reconnectTimer);
  }

  private abortPendingConnect(): void {
    const controller = this.connectAbortController;
    this.connectAbortController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    const pending = this.pendingSocket;
    this.pendingSocket = null;
    if (pending) {
      this.terminateSocket(pending);
    }
    const cancel = this.pendingConnectCancel;
    this.pendingConnectCancel = null;
    cancel?.();
  }

  private armLiveness(): void {
    this.livenessTimer = this.clearTimer(this.livenessTimer);
    if (this.pingTimeoutMs <= 0) return;
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = null;
      if (this.closed) return;
      try {
        this.socket?.terminate();
      } catch {
        // Best-effort socket teardown to trigger reconnect.
      }
    }, this.pingTimeoutMs);
    this.livenessTimer.unref?.();
  }

  private detachSocket(socket: FeishuWsSocketLike): void {
    socket.removeAllListeners();
    // Retain a permanent error sink so delayed ws abort errors cannot crash the daemon.
    socket.on('error', () => {});
  }

  private terminateSocket(socket: FeishuWsSocketLike): void {
    this.detachSocket(socket);
    try {
      socket.terminate();
    } catch {
      // Best-effort abort.
    }
  }

  private discardSocket(): void {
    const existing = this.socket;
    this.socket = null;
    if (existing) this.terminateSocket(existing);
  }

  private async pullEndpoint(): Promise<
    { ok: true; url: string } | { ok: false; retryable: boolean; error: string }
  > {
    const controller = new AbortController();
    this.connectAbortController = controller;
    const timeout = setTimeout(() => controller.abort(), DEFAULT_HANDSHAKE_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/callback/ws/endpoint`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          locale: 'zh',
        },
        body: JSON.stringify({
          AppID: this.options.appId,
          AppSecret: this.options.appSecret,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          retryable: response.status >= 500 || response.status === 429,
          error: `Feishu WS endpoint HTTP ${response.status}`,
        };
      }
      const payload = (await response.json()) as {
        code?: number;
        msg?: string;
        data?: { URL?: string; ClientConfig?: FeishuWsClientConfig };
      };
      if (payload.code !== 0 || !payload.data?.URL) {
        const code = payload.code ?? -1;
        return {
          ok: false,
          retryable: WS_RETRYABLE_ERROR_CODES.has(code),
          error: `Feishu WS endpoint failed (code=${code}): ${payload.msg ?? 'unable to negotiate long-connection'}`,
        };
      }

      const wsUrl = payload.data.URL;
      this.applyClientConfig(payload.data.ClientConfig);
      try {
        const rawServiceId = new URL(wsUrl).searchParams.get('service_id');
        this.serviceId = rawServiceId ? Number(rawServiceId) || 0 : 0;
      } catch {
        this.serviceId = 0;
      }
      return { ok: true, url: wsUrl };
    } catch (error) {
      return {
        ok: false,
        retryable: !this.closed,
        error: formatErrorMessage(error),
      };
    } finally {
      clearTimeout(timeout);
      if (this.connectAbortController === controller) {
        this.connectAbortController = null;
      }
    }
  }

  private async connectOnce(
    generation: number
  ): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }> {
    const endpoint = await this.pullEndpoint();
    if (!endpoint.ok) return endpoint;
    if (this.closed || generation !== this.reconnectGeneration) {
      return { ok: false, retryable: false, error: 'Connection closed' };
    }

    const proxy = resolveProxyAgentCore(endpoint.url);
    const wsOptions: WebSocket.ClientOptions = proxy.agent ? { agent: proxy.agent } : {};
    let socket: FeishuWsSocketLike;
    try {
      socket = this.createWebSocket(endpoint.url, wsOptions);
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        error: formatErrorMessage(error),
      };
    }

    this.pendingSocket = socket;
    return await new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cancel = () => {
        finish({ ok: false, retryable: false, error: 'Connection closed' });
      };
      const finish = (result: { ok: true } | { ok: false; retryable: boolean; error: string }) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          if (this.handshakeTimer === timer) this.handshakeTimer = null;
          timer = null;
        }
        if (this.pendingSocket === socket) this.pendingSocket = null;
        if (this.pendingConnectCancel === cancel) this.pendingConnectCancel = null;
        resolve(result);
      };
      this.pendingConnectCancel = cancel;

      this.handshakeTimer = this.clearTimer(this.handshakeTimer);
      timer = setTimeout(() => {
        this.terminateSocket(socket);
        finish({ ok: false, retryable: true, error: 'Feishu WS handshake timed out' });
      }, this.handshakeTimeoutMs);
      timer.unref?.();
      this.handshakeTimer = timer;

      socket.on('close', (code) => {
        if (!settled) {
          this.detachSocket(socket);
          finish({
            ok: false,
            retryable: !this.closed,
            error: `Feishu WebSocket closed before open (code=${code})`,
          });
        }
      });

      socket.on('open', () => {
        if (this.closed || generation !== this.reconnectGeneration) {
          this.terminateSocket(socket);
          finish({ ok: false, retryable: false, error: 'Connection closed' });
          return;
        }
        if (this.pendingSocket === socket) this.pendingSocket = null;
        this.discardSocket();
        this.socket = socket;
        this.attachRuntimeListeners(socket, generation);
        this.schedulePing(generation);
        finish({ ok: true });
      });

      socket.on('error', (err) => {
        if (!settled) {
          this.detachSocket(socket);
          finish({
            ok: false,
            retryable: true,
            error: err?.message || 'Feishu WebSocket connection failed',
          });
        }
      });
    });
  }

  private attachRuntimeListeners(socket: FeishuWsSocketLike, generation: number): void {
    socket.on('message', (raw) => {
      if (this.closed || generation !== this.reconnectGeneration) return;
      this.livenessTimer = this.clearTimer(this.livenessTimer);
      void this.handleBinaryFrame(toUint8Array(raw)).catch(() => {});
    });

    socket.on('error', (err) => {
      if (this.closed || generation !== this.reconnectGeneration) return;
      this.lastError = err?.message || 'Feishu WebSocket error';
    });

    socket.on('close', () => {
      if (this.closed || generation !== this.reconnectGeneration) return;
      this.clearTimers();
      this.socket = null;
      this.scheduleReconnect(generation, this.lastError ?? 'Connection closed by server');
    });
  }

  private schedulePing(generation: number): void {
    this.pingTimer = this.clearTimer(this.pingTimer);
    if (this.closed || generation !== this.reconnectGeneration) return;

    this.pingTimer = setTimeout(
      () => {
        if (this.closed || generation !== this.reconnectGeneration) return;
        if (this.socket?.readyState === WebSocket.OPEN) {
          this.sendFrame({
            seqId: 0n,
            logId: 0n,
            service: this.serviceId,
            method: Pbbp2FrameType.control,
            headers: [{ key: Pbbp2HeaderKey.type, value: Pbbp2MessageType.ping }],
          });
          this.armLiveness();
        }
        this.schedulePing(generation);
      },
      Math.max(5_000, this.pingIntervalMs)
    );
    this.pingTimer.unref?.();
  }

  private scheduleReconnect(generation: number, error?: string): void {
    if (this.closed || generation !== this.reconnectGeneration) return;
    this.reconnectTimer = this.clearTimer(this.reconnectTimer);

    this.reconnectAttempts += 1;
    if (this.reconnectCount >= 0 && this.reconnectAttempts > this.reconnectCount) {
      this.setState(
        'error',
        error || `Feishu WebSocket reconnect exhausted after ${this.reconnectAttempts - 1} attempts`
      );
      return;
    }

    this.setState(this.hasEverConnected ? 'reconnecting' : 'connecting', error);
    const delayMs =
      this.reconnectAttempts === 1
        ? Math.min(5_000, Math.round(Math.random() * this.reconnectNonceMs) + 1_000)
        : Math.max(2_000, this.reconnectIntervalMs);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptConnect(generation).catch((err) => {
        if (this.closed || generation !== this.reconnectGeneration) return;
        this.scheduleReconnect(generation, formatErrorMessage(err));
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private sendFrame(frame: Pbbp2Frame): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(encodePbbp2Frame(frame), () => {});
  }

  private async handleBinaryFrame(bytes: Uint8Array): Promise<void> {
    let frame: Pbbp2Frame;
    try {
      frame = decodePbbp2Frame(bytes);
    } catch {
      return;
    }

    const headerMap = new Map<string, string>();
    for (const h of frame.headers) {
      headerMap.set(h.key, h.value);
    }
    const type = headerMap.get(Pbbp2HeaderKey.type);

    if (frame.method === Pbbp2FrameType.control) {
      if (type === Pbbp2MessageType.pong && frame.payload && frame.payload.byteLength > 0) {
        try {
          this.applyClientConfig(
            JSON.parse(textDecoder.decode(frame.payload)) as FeishuWsClientConfig
          );
        } catch {
          // Ignore malformed pong config payload.
        }
      }
      return;
    }

    if (
      frame.method !== Pbbp2FrameType.data ||
      (type !== Pbbp2MessageType.event && type !== Pbbp2MessageType.card)
    ) {
      return;
    }

    let merged: Uint8Array | null;
    try {
      merged = this.fragments.merge({
        messageId: headerMap.get(Pbbp2HeaderKey.message_id) ?? '',
        sum: Number(headerMap.get(Pbbp2HeaderKey.sum) ?? '1'),
        seq: Number(headerMap.get(Pbbp2HeaderKey.seq) ?? '0'),
        data: frame.payload ?? new Uint8Array(0),
      });
    } catch {
      return;
    }
    if (!merged) return;

    let parsedEvent: Record<string, unknown>;
    try {
      parsedEvent = JSON.parse(textDecoder.decode(merged)) as Record<string, unknown>;
    } catch {
      return;
    }

    const gen = this.reconnectGeneration;
    const startMs = this.now();
    let statusCode = 200;
    let callbackResponse: Record<string, unknown> | undefined;
    try {
      const result = await this.options.onEvent(parsedEvent);
      if (result && typeof result === 'object' && Object.keys(result).length > 0) {
        callbackResponse = result;
      }
    } catch {
      statusCode = 500;
    }
    if (this.closed || gen !== this.reconnectGeneration) return;
    const elapsedMs = Math.max(0, this.now() - startMs);

    const ackBody: Record<string, unknown> = { code: statusCode };
    if (callbackResponse) {
      ackBody.data = Buffer.from(JSON.stringify(callbackResponse), 'utf8').toString('base64');
    }

    this.sendFrame({
      ...frame,
      headers: [...frame.headers, { key: Pbbp2HeaderKey.biz_rt, value: String(elapsedMs) }],
      payload: textEncoder.encode(JSON.stringify(ackBody)),
    });
  }
}

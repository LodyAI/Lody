import net from 'node:net';
import {
  TerminalClientMessageSchema,
  TerminalServerEventSchema,
  type TerminalClientMessage,
  type TerminalOpenResult,
  type TerminalServerEvent,
  type TerminalSnapshot,
} from '@lody/shared/terminal-protocol';
import { IPC_PUSH_CHANNELS } from '@lody/shared/electron-ipc';
import type { WebRelayClient } from './ipc-wire';

const REQUEST_TIMEOUT_MS = 10_000;

type PendingRequest = {
  resolve: (event: TerminalServerEvent) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
};

function isResponseEvent(event: TerminalServerEvent): boolean {
  return event.type === 'terminals' || event.type === 'opened' || event.type === 'error';
}

function getEventTerminalId(event: TerminalServerEvent): string | null {
  return 'terminalId' in event && typeof event.terminalId === 'string' ? event.terminalId : null;
}

function toDaemonUnavailableError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    message.startsWith('daemon_unavailable:') ? message : `daemon_unavailable:${message}`
  );
}

/**
 * Electron-free terminal relay forwarding PTY frames between browser WebSocket
 * clients and the local daemon's terminal socket.
 */
export class WebTerminalRelay {
  private readonly resolveSocketPath: () => string;
  private readonly createSocket: (socketPath: string) => net.Socket;
  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private buffer = '';
  private requestSeq = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly clients = new Set<WebRelayClient>();
  private readonly clientTerminalIds = new Map<WebRelayClient, Set<string>>();

  constructor(
    socketPath: string | (() => string),
    createSocket: (socketPath: string) => net.Socket = (path) => net.createConnection(path)
  ) {
    this.resolveSocketPath = typeof socketPath === 'function' ? socketPath : () => socketPath;
    this.createSocket = createSocket;
  }

  attachClient(client: WebRelayClient): void {
    this.clients.add(client);
  }

  detachClient(client: WebRelayClient): void {
    this.clients.delete(client);
    this.clientTerminalIds.delete(client);
  }

  async list(sessionId: string, client: WebRelayClient): Promise<TerminalSnapshot[]> {
    this.attachClient(client);
    const event = await this.request({ type: 'list', sessionId });
    if (event.type !== 'terminals') {
      throw new Error(`unexpected_terminal_response:${event.type}`);
    }
    return event.terminals;
  }

  async open(
    params: { sessionId: string; cols: number; rows: number },
    client: WebRelayClient
  ): Promise<TerminalOpenResult> {
    this.attachClient(client);
    const event = await this.request({
      type: 'open',
      sessionId: params.sessionId,
      cols: params.cols,
      rows: params.rows,
    });
    if (event.type !== 'opened') {
      throw new Error(`unexpected_terminal_response:${event.type}`);
    }
    this.trackClientTerminal(client, event.terminalId);
    return {
      terminalId: event.terminalId,
      ...(event.cwd ? { cwd: event.cwd } : {}),
    };
  }

  send(message: TerminalClientMessage, client: WebRelayClient): void {
    this.attachClient(client);
    void this.ensureConnected()
      .then(() => {
        this.write(message);
        if ('terminalId' in message && typeof message.terminalId === 'string') {
          if (message.type === 'close') {
            this.clientTerminalIds.get(client)?.delete(message.terminalId);
          } else {
            this.trackClientTerminal(client, message.terminalId);
          }
        }
      })
      .catch((error: unknown) => {
        client.push(IPC_PUSH_CHANNELS.terminalEvent, {
          type: 'error',
          ...('terminalId' in message ? { terminalId: message.terminalId } : {}),
          code: 'daemon_unavailable',
          message: error instanceof Error ? error.message : String(error),
        });
      });
  }

  destroy(): void {
    this.socket?.destroy();
    this.socket = null;
    this.connecting = null;
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(`terminal_relay_destroyed:${requestId}`));
    }
    this.pending.clear();
    this.clients.clear();
    this.clientTerminalIds.clear();
  }

  private trackClientTerminal(client: WebRelayClient, terminalId: string): void {
    let set = this.clientTerminalIds.get(client);
    if (!set) {
      set = new Set();
      this.clientTerminalIds.set(client, set);
    }
    set.add(terminalId);
  }

  private async request(message: TerminalClientMessage): Promise<TerminalServerEvent> {
    const requestId = String(++this.requestSeq);
    try {
      await this.ensureConnected();
    } catch (error) {
      throw toDaemonUnavailableError(error);
    }

    const requestMessage = TerminalClientMessageSchema.parse({
      ...message,
      requestId,
    });

    const response = new Promise<TerminalServerEvent>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('terminal_request_timeout'));
      }, REQUEST_TIMEOUT_MS);
      timeout.unref?.();
      this.pending.set(requestId, { resolve, reject, timeout });
    });

    try {
      this.write(requestMessage);
    } catch (error) {
      const pending = this.pending.get(requestId);
      if (pending) {
        this.pending.delete(requestId);
        clearTimeout(pending.timeout);
      }
      throw toDaemonUnavailableError(error);
    }

    return await response;
  }

  private async ensureConnected(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return await this.connecting;

    const socketPath = this.resolveSocketPath();
    this.connecting = new Promise<void>((resolve, reject) => {
      const socket = this.createSocket(socketPath);
      this.socket = socket;
      this.buffer = '';
      const current = (): boolean => this.socket === socket;

      socket.once('connect', () => {
        if (current()) this.connecting = null;
        resolve();
      });
      socket.once('error', (error) => {
        if (current()) {
          this.connecting = null;
          this.rejectAllPending(error);
        }
        reject(error);
      });
      socket.on('close', () => {
        if (!current()) return;
        this.socket = null;
        this.connecting = null;
        this.rejectAllPending(new Error('terminal_socket_closed'));
      });
      socket.on('data', (chunk) => {
        if (current() && !socket.destroyed) {
          this.handleData(chunk.toString('utf8'));
        }
      });
    });

    return await this.connecting;
  }

  private write(message: TerminalClientMessage): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      throw new Error('terminal_socket_unavailable');
    }
    socket.write(`${JSON.stringify(message)}\n`);
  }

  private handleData(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) {
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          this.socket?.destroy();
          return;
        }
        const parsed = TerminalServerEventSchema.safeParse(raw);
        if (!parsed.success) {
          this.socket?.destroy();
          return;
        }
        this.handleEvent(parsed.data);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  private handleEvent(event: TerminalServerEvent): void {
    if ('requestId' in event && typeof event.requestId === 'string' && isResponseEvent(event)) {
      const pending = this.pending.get(event.requestId);
      if (pending) {
        this.pending.delete(event.requestId);
        clearTimeout(pending.timeout);
        if (event.type === 'error') {
          pending.reject(new Error(`${event.code}:${event.message}`));
        } else {
          pending.resolve(event);
        }
        return;
      }
    }

    const terminalId = getEventTerminalId(event);
    if (terminalId) {
      let delivered = false;
      for (const [client, terminals] of this.clientTerminalIds) {
        if (this.clients.has(client) && terminals.has(terminalId)) {
          client.push(IPC_PUSH_CHANNELS.terminalEvent, event);
          delivered = true;
        }
      }
      if (event.type === 'exit') {
        for (const terminals of this.clientTerminalIds.values()) {
          terminals.delete(terminalId);
        }
      }
      if (delivered) return;
    }

    for (const client of this.clients) {
      client.push(IPC_PUSH_CHANNELS.terminalEvent, event);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

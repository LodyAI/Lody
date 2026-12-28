import net from 'node:net'
import type { WebContents } from 'electron'
import {
  TerminalClientMessageSchema,
  type TerminalClientMessage,
  type TerminalOpenResult,
  type TerminalServerEvent,
  type TerminalSnapshot
} from '@lody/shared/terminal-protocol'
import { isWebContentsUnavailable, removeWebContentsListener, sendToWebContents } from '../utils'
import {
  formatTerminalErrorMessage,
  getTerminalEventId,
  isTerminalResponseEvent,
  LOCAL_TERMINAL_REQUEST_TIMEOUT_MS,
  LocalTerminalChannel
} from './local-socket-channels'

type PendingRequest = {
  resolve: (event: TerminalServerEvent) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
}

function toDaemonUnavailableError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(
    message.startsWith('daemon_unavailable:') ? message : `daemon_unavailable:${message}`
  )
}

export class TerminalRelay {
  private readonly channel: LocalTerminalChannel
  private requestSeq = 0
  private readonly pending = new Map<string, PendingRequest>()
  private readonly senders = new Set<WebContents>()
  private readonly senderCleanups = new Map<WebContents, () => void>()
  private readonly senderTerminalIds = new Map<WebContents, Set<string>>()

  constructor(
    socketPath: string | (() => string),
    createSocket: (socketPath: string) => net.Socket = (path) => net.createConnection(path)
  ) {
    const resolveSocketPath = typeof socketPath === 'function' ? socketPath : () => socketPath
    this.channel = new LocalTerminalChannel({
      resolveSocketPath,
      createSocket,
      onEvent: (event) => this.handleEvent(event),
      onProtocolError: (relayError, rawError) => {
        const message = rawError instanceof Error ? rawError.message : String(rawError)
        this.rejectAllPending(relayError)
        this.publish({
          type: 'error',
          code: 'invalid_server_event',
          message
        })
      },
      onSocketError: (error) => {
        this.rejectAllPending(error)
      },
      onSocketClose: () => {
        this.rejectAllPending(new Error('terminal_socket_closed'))
      }
    })
  }

  attachSender(sender: WebContents | undefined): void {
    if (!sender) return
    if (isWebContentsUnavailable(sender)) {
      this.detachSender(sender)
      return
    }
    if (!this.senders.has(sender)) {
      this.senders.add(sender)
      const onDestroyed = (): void => this.detachSender(sender)
      this.senderCleanups.set(sender, () => {
        removeWebContentsListener(sender, 'destroyed', onDestroyed)
      })
      try {
        sender.once('destroyed', onDestroyed)
      } catch {
        this.detachSender(sender)
      }
    }
  }

  async list(sessionId: string, sender?: WebContents): Promise<TerminalSnapshot[]> {
    this.attachSender(sender)
    const event = await this.request({
      type: 'list',
      sessionId
    })
    if (event.type !== 'terminals') {
      throw new Error(`unexpected_terminal_response:${event.type}`)
    }
    return event.terminals
  }

  async open(
    params: { sessionId: string; cols: number; rows: number },
    sender?: WebContents
  ): Promise<TerminalOpenResult> {
    this.attachSender(sender)
    const event = await this.request({
      type: 'open',
      sessionId: params.sessionId,
      cols: params.cols,
      rows: params.rows
    })
    if (event.type !== 'opened') {
      throw new Error(`unexpected_terminal_response:${event.type}`)
    }
    return {
      terminalId: event.terminalId,
      ...(event.cwd ? { cwd: event.cwd } : {})
    }
  }

  send(message: TerminalClientMessage, sender?: WebContents): void {
    this.attachSender(sender)
    void this.channel
      .ensureConnected()
      .then(() => {
        this.write(message)
        this.trackSenderTerminalMessage(message, sender)
      })
      .catch((error: unknown) => {
        this.publish({
          type: 'error',
          ...('terminalId' in message ? { terminalId: message.terminalId } : {}),
          code: 'daemon_unavailable',
          message: error instanceof Error ? error.message : String(error)
        })
      })
  }

  destroy(): void {
    this.channel.teardown('terminal_relay_destroyed')
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timeout)
      pending.reject(new Error(`terminal_relay_destroyed:${requestId}`))
    }
    this.pending.clear()
    for (const cleanup of this.senderCleanups.values()) {
      cleanup()
    }
    this.senderCleanups.clear()
    this.senders.clear()
    this.senderTerminalIds.clear()
  }

  private detachSender(sender: WebContents): void {
    this.senders.delete(sender)
    this.senderTerminalIds.delete(sender)
    const cleanup = this.senderCleanups.get(sender)
    if (cleanup) {
      this.senderCleanups.delete(sender)
      cleanup()
    }
  }

  private async request(message: TerminalClientMessage): Promise<TerminalServerEvent> {
    const requestId = String(++this.requestSeq)
    try {
      await this.channel.ensureConnected()
    } catch (error) {
      throw toDaemonUnavailableError(error)
    }

    const requestMessage = TerminalClientMessageSchema.parse({
      ...message,
      requestId
    })

    const response = new Promise<TerminalServerEvent>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('terminal_request_timeout'))
      }, LOCAL_TERMINAL_REQUEST_TIMEOUT_MS)
      this.pending.set(requestId, { resolve, reject, timeout })
    })

    try {
      this.write(requestMessage)
    } catch (error) {
      const pending = this.pending.get(requestId)
      if (pending) {
        this.pending.delete(requestId)
        clearTimeout(pending.timeout)
      }
      throw toDaemonUnavailableError(error)
    }
    return await response
  }

  // `message` is already validated by every caller (request() parses it, send()
  // receives the safeParse'd data from the IPC boundary), so we serialize directly
  // instead of re-parsing on every keystroke/input chunk. The daemon validates again
  // on receipt at the trust boundary.
  private write(message: TerminalClientMessage): void {
    const result = this.channel.writeRaw(message)
    if (result !== 'ok') {
      throw new Error('terminal_socket_invalid_payload')
    }
  }

  private handleEvent(event: TerminalServerEvent): void {
    if (event.requestId && isTerminalResponseEvent(event)) {
      const pending = this.pending.get(event.requestId)
      if (pending) {
        this.pending.delete(event.requestId)
        clearTimeout(pending.timeout)
        if (event.type === 'error') {
          pending.reject(new Error(formatTerminalErrorMessage(event.code, event.message)))
        } else {
          pending.resolve(event)
        }
        return
      }
    }

    this.publish(event)
  }

  private publish(event: TerminalServerEvent): void {
    const terminalId = getTerminalEventId(event)
    for (const sender of [...this.senders]) {
      if (isWebContentsUnavailable(sender)) {
        this.detachSender(sender)
        continue
      }
      const canReceiveTerminalEvent =
        !terminalId || this.senderTerminalIds.get(sender)?.has(terminalId) === true
      if (!canReceiveTerminalEvent) continue
      const result = sendToWebContents(sender, 'terminal.event', event)
      if (result.status === 'disposed') {
        this.detachSender(sender)
      } else if (result.status === 'failed') {
        console.error('[terminal-relay] failed to send terminal.event to renderer', result.error)
      }
    }
    if (event.type === 'exit') {
      for (const terminalIds of this.senderTerminalIds.values()) {
        terminalIds.delete(event.terminalId)
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private trackSenderTerminalMessage(
    message: TerminalClientMessage,
    sender: WebContents | undefined
  ): void {
    if (!sender || !this.senders.has(sender) || isWebContentsUnavailable(sender)) return
    if (message.type !== 'attach') return
    const terminalIds = this.senderTerminalIds.get(sender) ?? new Set<string>()
    terminalIds.add(message.terminalId)
    this.senderTerminalIds.set(sender, terminalIds)
  }
}

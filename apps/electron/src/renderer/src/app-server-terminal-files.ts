import type { AppServerBridgeClient } from './app-server-bridge-client'

const METHOD_TERMINAL_LIST = 'terminal/list'
const METHOD_TERMINAL_OPEN = 'terminal/open'
const METHOD_TERMINAL_ATTACH = 'terminal/attach'
const METHOD_TERMINAL_INPUT = 'terminal/input'
const METHOD_TERMINAL_RESIZE = 'terminal/resize'
const METHOD_TERMINAL_CLOSE = 'terminal/close'
const METHOD_TERMINAL_CLOSE_SESSION = 'terminal/close-session'
const METHOD_TERMINAL_EVENT = 'terminal/event'
const METHOD_LOCAL_PROJECT_READ = 'local-project/read'
const METHOD_LORO_IS_CONNECTED = 'loro/is-connected'
const METHOD_LORO_SUBSCRIBE = 'loro/subscribe'
const METHOD_LORO_SEND = 'loro/send'
const METHOD_LORO_EVENT = 'loro/event'
const METHOD_LORO_STATUS = 'loro/status'

const READ_ONLY_PROJECT_CONTROL_TYPES = new Set<string>([
  'local-project/git-state',
  'local-project/list-branches',
  'local-project/list-files',
  'local-project/list-dir',
  'local-project/read-file',
  'local-project/search-files',
  'worktree/list-files',
  'worktree/read-file'
])

const TERMINAL_SEND_TO_METHOD: Readonly<Record<string, string>> = {
  'terminal.attach': METHOD_TERMINAL_ATTACH,
  'terminal.input': METHOD_TERMINAL_INPUT,
  'terminal.resize': METHOD_TERMINAL_RESIZE,
  'terminal.close': METHOD_TERMINAL_CLOSE,
  'terminal.closeSession': METHOD_TERMINAL_CLOSE_SESSION
}

type LocalProjectControlReply =
  | { readonly ok: true; readonly type: string; readonly result: unknown }
  | {
      readonly ok: false
      readonly type?: string
      readonly error?: string
      readonly message?: string
    }

function isReadOnlyControlRequest(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).type === 'string' &&
    READ_ONLY_PROJECT_CONTROL_TYPES.has((value as Record<string, unknown>).type as string)
  )
}

function throwForListError(response: LocalProjectControlReply, fallbackMessage: string): never {
  if (!response.ok) {
    if (response.error === 'daemon_unavailable' || response.error === 'local_agent_disabled') {
      throw new Error('cli_not_running')
    }
    throw new Error(response.message ?? fallbackMessage)
  }
  throw new Error(`Unexpected response type: ${response.type}`)
}

/** Listing or searching a large project takes longer than an ordinary request. */
const PROJECT_READ_TIMEOUT_MS = 65_000

export interface AppServerTerminalAndFilesBridge {
  handleInvoke(channel: string, args: readonly unknown[]): Promise<unknown> | undefined
  handleOn(channel: string, listener: (payload: unknown) => void): (() => void) | undefined
  handleSend(channel: string, payload: unknown): boolean
}

export function createAppServerTerminalAndFilesBridge(options: {
  readonly client: AppServerBridgeClient
  readonly isActive: () => boolean
}): AppServerTerminalAndFilesBridge {
  const sendProjectRead = (request: Record<string, unknown>): Promise<LocalProjectControlReply> =>
    options.client.request<LocalProjectControlReply>(METHOD_LOCAL_PROJECT_READ, { request })

  return {
    handleInvoke(channel: string, args: readonly unknown[]): Promise<unknown> | undefined {
      if (!options.isActive()) return undefined

      if (channel === 'terminal.list') {
        const sessionId = args[0]
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          return Promise.reject(new Error('invalid_session_id'))
        }
        return options.client.request(METHOD_TERMINAL_LIST, { sessionId })
      }

      if (channel === 'terminal.open') {
        const payload = args[0]
        return options.client.request(METHOD_TERMINAL_OPEN, payload)
      }

      if (channel === 'loro.isConnected') {
        return options.client.request(METHOD_LORO_IS_CONNECTED, {})
      }

      if (channel === 'localProjects.control') {
        const request = args[0]
        if (!isReadOnlyControlRequest(request)) return undefined
        return sendProjectRead(request)
      }

      if (channel === 'localProjects.getGitState') {
        const [workspaceId, localProjectId] = args as [string, string]
        return sendProjectRead({
          type: 'local-project/git-state',
          workspaceId,
          localProjectId
        }).then((response) => {
          if (!response.ok) return { error: response.message }
          if (response.type !== 'local-project/git-state') {
            return { error: `Unexpected response type: ${response.type}` }
          }
          return response.result
        })
      }

      if (channel === 'localProjects.listBranches') {
        const [workspaceId, localProjectId, opts] = args as [
          string,
          string,
          { query?: string; limit?: number; cursor?: string } | undefined
        ]
        return sendProjectRead({
          type: 'local-project/list-branches',
          workspaceId,
          localProjectId,
          ...(opts?.query ? { query: opts.query } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts?.cursor ? { cursor: opts.cursor } : {})
        }).then((response) => {
          if (!response.ok) return { error: response.message }
          if (response.type !== 'local-project/list-branches') {
            return { error: `Unexpected response type: ${response.type}` }
          }
          return response.result
        })
      }

      if (channel === 'localProjects.listFiles') {
        const [workspaceId, localProjectId, opts] = args as [
          string,
          string,
          { maxFiles?: number } | undefined
        ]
        return sendProjectRead({
          type: 'local-project/list-files',
          workspaceId,
          localProjectId,
          ...(opts?.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {})
        }).then((response) => {
          if (!response.ok || response.type !== 'local-project/list-files') {
            throwForListError(response, 'Failed to list project files')
          }
          return response.result
        })
      }

      if (channel === 'localProjects.listDir') {
        const [workspaceId, localProjectId, relativePath, opts] = args as [
          string,
          string,
          string,
          { limit?: number } | undefined
        ]
        return sendProjectRead({
          type: 'local-project/list-dir',
          workspaceId,
          localProjectId,
          relativePath,
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {})
        }).then((response) => {
          if (!response.ok || response.type !== 'local-project/list-dir') {
            throwForListError(response, 'Failed to list project directory')
          }
          return response.result
        })
      }

      if (channel === 'localProjects.readFile') {
        const [workspaceId, localProjectId, relativePath, opts] = args as [
          string,
          string,
          string,
          { maxBytes?: number } | undefined
        ]
        return sendProjectRead({
          type: 'local-project/read-file',
          workspaceId,
          localProjectId,
          relativePath,
          ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {})
        }).then((response) => {
          if (!response.ok || response.type !== 'local-project/read-file') return null
          return response.result
        })
      }

      if (channel === 'localProjects.listSessionWorktreeFiles') {
        const [repoFullName, sessionId, opts] = args as [
          string,
          string,
          { maxFiles?: number } | undefined
        ]
        return sendProjectRead({
          type: 'worktree/list-files',
          repoFullName,
          sessionId,
          ...(opts?.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {})
        }).then((response) => {
          if (!response.ok || response.type !== 'worktree/list-files') {
            throwForListError(response, 'Failed to list worktree files')
          }
          return response.result
        })
      }

      if (channel === 'localProjects.readSessionWorktreeFile') {
        const [repoFullName, sessionId, relativePath, opts] = args as [
          string,
          string,
          string,
          { maxBytes?: number } | undefined
        ]
        return sendProjectRead({
          type: 'worktree/read-file',
          repoFullName,
          sessionId,
          relativePath,
          ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {})
        }).then((response) => {
          if (!response.ok || response.type !== 'worktree/read-file') return null
          return response.result
        })
      }

      return undefined
    },

    handleOn(channel: string, listener: (payload: unknown) => void): (() => void) | undefined {
      if (!options.isActive()) return undefined
      if (channel === 'terminal.event') {
        return options.client.onNotification((event) => {
          if (event.method === METHOD_TERMINAL_EVENT) {
            listener(event.params)
          }
        })
      }
      if (channel === 'loro.event') {
        return options.client.onNotification((event) => {
          if (event.method === METHOD_LORO_EVENT) {
            listener(event.params)
          }
        })
      }
      if (channel === 'loro.status') {
        return options.client.onNotification((event) => {
          if (event.method === METHOD_LORO_STATUS) {
            listener(event.params)
          }
        })
      }
      return undefined
    },

    handleSend(channel: string, payload: unknown): boolean {
      if (!options.isActive()) return false
      if (channel === 'loro.subscribe') {
        options.client.notify(METHOD_LORO_SUBSCRIBE, {})
        return true
      }
      if (channel === 'loro.send') {
        options.client.notify(METHOD_LORO_SEND, payload)
        return true
      }
      const method = TERMINAL_SEND_TO_METHOD[channel]
      if (!method) return false
      options.client.notify(method, payload)
      return true
    }
  }
}

import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { createConnection, type Socket } from 'node:net'
import { sanitizeRequestPath } from './redact.mts'

export type FaultAction = 'drop_socket' | 'http_503' | 'http_500' | 'close_ws'

export interface FaultRuleMatch {
  method?: string
  pathPrefix?: string
  queryContains?: string
  kind?: 'http' | 'ws'
}

export interface FaultRuleSpec {
  id: string
  match: FaultRuleMatch
  /** 1-based match index at which the fault starts firing (default: 1). */
  afterCount?: number
  /** Maximum number of times this rule fires (default: 1). */
  count?: number
  action: FaultAction
}

export interface FaultEventRecord {
  seq: number
  tsMs: number
  tsIso: string
  kind:
    | 'rule_trigger'
    | 'offline_toggle'
    | 'visibility_block_toggle'
    | 'visibility_block_hit'
    | 'streams_read_only_toggle'
    | 'streams_read_only_hit'
  ruleId: string
  action: string
  method?: string
  path?: string
  matchCount?: number
  droppedSockets?: number
  reason?: string
}

export interface ProxyRequestRecord {
  seq: number
  tsMs: number
  tsIso: string
  method: string
  path: string
  status: number | null
  durationMs: number
  kind: 'http' | 'ws'
  faultAction?: string
}

export interface FaultReplayFile {
  schemaVersion: 1
  recordedAt: string
  seed?: string
  caseName?: string
  events: FaultEventRecord[]
}

export interface FaultProxy {
  readonly port: number
  readonly url: string
  setOffline(offline: boolean, reason?: string): void
  isOffline(): boolean
  setBlockVisibility(block: boolean): void
  getBlockedVisibilityHits(): number
  getDroppedOrRejected(): number
  armRule(rule: FaultRuleSpec): void
  clearRules(): void
  loadReplay(events: readonly FaultEventRecord[]): void
  getFaultLog(): FaultEventRecord[]
  getRequestLog(): ProxyRequestRecord[]
  getStateSummary(): Record<string, unknown>
  close(): Promise<void>
}

interface InternalRule extends FaultRuleSpec {
  afterCount: number
  count: number
  matched: number
  fired: number
}

function nowFields() {
  const tsMs = Date.now()
  return { tsMs, tsIso: new Date(tsMs).toISOString() }
}

function ruleMatches(
  rule: FaultRuleMatch,
  info: { method: string; path: string; kind: 'http' | 'ws'; bodyText: string }
): boolean {
  if (rule.kind && rule.kind !== info.kind) return false
  if (rule.method && rule.method.toUpperCase() !== info.method.toUpperCase()) return false
  if (rule.pathPrefix && !info.path.startsWith(rule.pathPrefix)) return false
  if (rule.queryContains && !info.bodyText.includes(rule.queryContains)) return false
  return true
}

export function isVisibilityQuery(path: string, bodyText: string): boolean {
  if (!path.startsWith('/api/query')) return false
  return (
    bodyText.includes('machines:listVisibleMachines') ||
    bodyText.includes('localProjects:listVisibleLocalProjects') ||
    bodyText.includes('machines:listSessionAccess')
  )
}

/**
 * Loopback HTTP/WS proxy with kernel-assigned port (`listen(0)`),
 * secret-free request timeline logging, event-driven fault injection,
 * and fault-sequence recording/replay.
 */
export async function createFaultProxy(
  targetPort: () => number,
  options?: { initialRules?: FaultRuleSpec[] }
): Promise<FaultProxy> {
  let offline = false
  let blockVisibility = false
  let blockedVisibilityHits = 0
  let droppedOrRejected = 0
  let reqSeq = 0
  let faultSeq = 0
  const sockets = new Set<Socket>()
  const rules: InternalRule[] = []
  const faultLog: FaultEventRecord[] = []
  const requestLog: ProxyRequestRecord[] = []

  const recordFault = (entry: Omit<FaultEventRecord, 'seq' | 'tsMs' | 'tsIso'>) => {
    const { tsMs, tsIso } = nowFields()
    faultSeq += 1
    faultLog.push({ seq: faultSeq, tsMs, tsIso, ...entry })
  }

  const recordRequest = (
    entry: Omit<ProxyRequestRecord, 'seq' | 'tsMs' | 'tsIso'>,
    startedMs: number
  ) => {
    reqSeq += 1
    requestLog.push({
      seq: reqSeq,
      tsMs: startedMs,
      tsIso: new Date(startedMs).toISOString(),
      ...entry
    })
  }

  const armRule = (rule: FaultRuleSpec) => {
    rules.push({
      ...rule,
      afterCount: rule.afterCount ?? 1,
      count: rule.count ?? 1,
      matched: 0,
      fired: 0
    })
  }

  for (const r of options?.initialRules ?? []) armRule(r)

  const matchArmedRule = (info: {
    method: string
    path: string
    kind: 'http' | 'ws'
    bodyText: string
  }): InternalRule | undefined => {
    for (const rule of rules) {
      if (rule.fired >= rule.count) continue
      if (!ruleMatches(rule.match, info)) continue
      rule.matched += 1
      if (rule.matched < rule.afterCount) continue
      rule.fired += 1
      recordFault({
        kind: 'rule_trigger',
        ruleId: rule.id,
        action: rule.action,
        method: info.method,
        path: sanitizeRequestPath(info.path),
        matchCount: rule.matched
      })
      return rule
    }
    return undefined
  }

  const hasHttpRules = () =>
    rules.some((r) => r.fired < r.count && (!r.match.kind || r.match.kind === 'http'))

  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const startedMs = Date.now()
    const method = req.method ?? 'GET'
    const safePath = sanitizeRequestPath(req.url)

    if (offline) {
      droppedOrRejected += 1
      recordRequest(
        {
          method,
          path: safePath,
          status: null,
          durationMs: Date.now() - startedMs,
          kind: 'http',
          faultAction: 'offline_drop'
        },
        startedMs
      )
      req.socket.destroy()
      return
    }

    const forward = (body?: Buffer) => {
      const upstream = httpRequest(
        {
          host: '127.0.0.1',
          port: targetPort(),
          method,
          path: req.url,
          headers: req.headers
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502
          res.writeHead(status, upstreamRes.headers)
          upstreamRes.pipe(res)
          upstreamRes.once('end', () => {
            recordRequest(
              {
                method,
                path: safePath,
                status,
                durationMs: Date.now() - startedMs,
                kind: 'http'
              },
              startedMs
            )
          })
        }
      )
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502).end()
        else res.destroy()
        recordRequest(
          {
            method,
            path: safePath,
            status: 502,
            durationMs: Date.now() - startedMs,
            kind: 'http',
            faultAction: 'upstream_error'
          },
          startedMs
        )
      })
      if (body && body.length > 0) upstream.end(body)
      else req.pipe(upstream)
    }

    const needsBody =
      (blockVisibility && method === 'POST' && safePath.startsWith('/api/query')) ||
      rules.some(
        (r) =>
          r.fired < r.count &&
          (!r.match.kind || r.match.kind === 'http') &&
          typeof r.match.queryContains === 'string'
      )

    const applyRulesAndForward = (body?: Buffer) => {
      const bodyText = body ? body.toString('utf8') : ''
      if (blockVisibility && method === 'POST' && isVisibilityQuery(safePath, bodyText)) {
        blockedVisibilityHits += 1
        recordFault({
          kind: 'visibility_block_hit',
          ruleId: 'visibility-block',
          action: 'http_503',
          method,
          path: safePath,
          matchCount: blockedVisibilityHits
        })
        recordRequest(
          {
            method,
            path: safePath,
            status: 503,
            durationMs: Date.now() - startedMs,
            kind: 'http',
            faultAction: 'visibility_block_503'
          },
          startedMs
        )
        res
          .writeHead(503, { 'content-type': 'application/json' })
          .end(JSON.stringify({ status: 'error', errorMessage: 'Service Unavailable' }))
        return
      }

      if (hasHttpRules()) {
        const triggered = matchArmedRule({ method, path: safePath, kind: 'http', bodyText })
        if (triggered) {
          if (triggered.action === 'drop_socket') {
            droppedOrRejected += 1
            recordRequest(
              {
                method,
                path: safePath,
                status: null,
                durationMs: Date.now() - startedMs,
                kind: 'http',
                faultAction: `rule:${triggered.id}:drop_socket`
              },
              startedMs
            )
            req.socket.destroy()
            return
          }
          const code = triggered.action === 'http_500' ? 500 : 503
          recordRequest(
            {
              method,
              path: safePath,
              status: code,
              durationMs: Date.now() - startedMs,
              kind: 'http',
              faultAction: `rule:${triggered.id}:${triggered.action}`
            },
            startedMs
          )
          res
            .writeHead(code, { 'content-type': 'application/json' })
            .end(JSON.stringify({ status: 'error', errorMessage: 'Injected fault' }))
          return
        }
      }

      forward(body)
    }

    if (needsBody) {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => applyRulesAndForward(Buffer.concat(chunks)))
      return
    }
    applyRulesAndForward()
  })

  server.on('upgrade', (req, clientSocket, head) => {
    const startedMs = Date.now()
    const method = req.method ?? 'GET'
    const safePath = sanitizeRequestPath(req.url)

    if (offline) {
      droppedOrRejected += 1
      recordRequest(
        {
          method,
          path: safePath,
          status: null,
          durationMs: Date.now() - startedMs,
          kind: 'ws',
          faultAction: 'offline_drop'
        },
        startedMs
      )
      clientSocket.destroy()
      return
    }

    const triggered = matchArmedRule({ method, path: safePath, kind: 'ws', bodyText: '' })
    if (triggered && (triggered.action === 'drop_socket' || triggered.action === 'close_ws')) {
      droppedOrRejected += 1
      recordRequest(
        {
          method,
          path: safePath,
          status: null,
          durationMs: Date.now() - startedMs,
          kind: 'ws',
          faultAction: `rule:${triggered.id}:${triggered.action}`
        },
        startedMs
      )
      clientSocket.destroy()
      return
    }

    const upstream = createConnection({ host: '127.0.0.1', port: targetPort() }, () => {
      const headers = [`${method} ${req.url} HTTP/${req.httpVersion}`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
      }
      upstream.write(`${headers.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
      recordRequest(
        {
          method,
          path: safePath,
          status: 101,
          durationMs: Date.now() - startedMs,
          kind: 'ws'
        },
        startedMs
      )
    })
    sockets.add(clientSocket as Socket)
    sockets.add(upstream)
    const dropBoth = () => {
      sockets.delete(clientSocket as Socket)
      sockets.delete(upstream)
      clientSocket.destroy()
      upstream.destroy()
    }
    clientSocket.on('error', dropBoth)
    upstream.on('error', dropBoth)
    clientSocket.on('close', () => {
      sockets.delete(clientSocket as Socket)
      upstream.destroy()
    })
    upstream.on('close', () => {
      sockets.delete(upstream)
      clientSocket.destroy()
    })
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  // Kernel-assigned ephemeral port: bind port 0 directly, never probe then rebind.
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    throw new Error('Failed to obtain kernel-assigned port for FaultProxy')
  }
  const listenPort = addr.port

  return {
    port: listenPort,
    url: `http://127.0.0.1:${listenPort}`,
    setOffline(next: boolean, reason?: string) {
      offline = next
      let droppedSockets = 0
      if (next) {
        for (const sock of Array.from(sockets)) {
          droppedOrRejected += 1
          droppedSockets += 1
          sock.destroy()
        }
        sockets.clear()
      }
      recordFault({
        kind: 'offline_toggle',
        ruleId: 'manual',
        action: next ? 'offline_on' : 'offline_off',
        droppedSockets,
        reason
      })
    },
    isOffline() {
      return offline
    },
    setBlockVisibility(next: boolean) {
      blockVisibility = next
      recordFault({
        kind: 'visibility_block_toggle',
        ruleId: 'visibility-block',
        action: next ? 'block_on' : 'block_off'
      })
    },
    getBlockedVisibilityHits() {
      return blockedVisibilityHits
    },
    getDroppedOrRejected() {
      return droppedOrRejected
    },
    armRule,
    clearRules() {
      rules.length = 0
    },
    loadReplay(events: readonly FaultEventRecord[]) {
      rules.length = 0
      for (const ev of events) {
        if (ev.kind !== 'rule_trigger' && ev.kind !== 'visibility_block_hit') continue
        const action: FaultAction =
          ev.action === 'drop_socket' ||
          ev.action === 'http_503' ||
          ev.action === 'http_500' ||
          ev.action === 'close_ws'
            ? ev.action
            : 'http_503'
        armRule({
          id: `replay-${ev.seq}-${ev.ruleId}`,
          match: {
            method: ev.method,
            pathPrefix: ev.path ? ev.path.split('?')[0] : undefined
          },
          afterCount: ev.matchCount ?? 1,
          count: 1,
          action
        })
      }
    },
    getFaultLog() {
      return [...faultLog]
    },
    getRequestLog() {
      return [...requestLog]
    },
    getStateSummary() {
      return {
        port: listenPort,
        offline,
        blockVisibility,
        blockedVisibilityHits,
        droppedOrRejected,
        openSockets: sockets.size,
        requestsRecorded: requestLog.length,
        faultsRecorded: faultLog.length,
        recentRequests: requestLog.slice(-10)
      }
    },
    close() {
      for (const sock of Array.from(sockets)) sock.destroy()
      sockets.clear()
      return new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
}

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer
} from 'node:https'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  isVisibilityQuery,
  type FaultEventRecord,
  type ProxyRequestRecord
} from './fault-proxy.mts'
import { sanitizeRequestPath } from './redact.mts'

const execFileAsync = promisify(execFile)

export type ExternalEndpointKey = 'convex' | 'auth' | 'streams' | 'worker'

export type ExternalControlCommandName =
  | 'setMemberRole'
  | 'setBillingEntitlement'
  | 'tombstoneSessionInMeta'
  | 'inspectRiverrunState'
  | 'readSessionDocJson'

export interface StreamsReadOnlyRejection {
  method: string
  url: string
  workspaceId: string
  userId: string
  role: string
}

export type ExternalControlCommands = Partial<Record<ExternalControlCommandName, string[]>>

export interface ExternalBackendConfig {
  web: string
  convex: string
  auth: string
  streams: string
  worker: string
  caFile: string
  accountCommand?: string[]
  /** Optional fallback account when accountCommand is omitted. */
  email?: string
  password?: string
  /** Optional self-signed TLS cert/key for the opt-in TLS-terminating convex fault proxy. */
  tlsProxyCertFile?: string
  tlsProxyKeyFile?: string
  /** Optional CA file trusted by Electron when connecting to the TLS-terminating proxy. */
  tlsProxyCaFile?: string
  /** Optional external control commands (each receives JSON payload on stdin). */
  controlCommands?: ExternalControlCommands
}

export interface TcpTunnelConnectionRecord {
  seq: number
  tsMs: number
  tsIso: string
  endpoint: ExternalEndpointKey
  kind: 'tcp'
  phase: 'open' | 'close'
  durationMs: number
  bytesClientToUpstream: number
  bytesUpstreamToClient: number
  faultAction?: string
}

export interface TcpTunnelRule {
  id: string
  endpoint?: ExternalEndpointKey
  afterCount?: number
  count?: number
  action: 'drop_socket'
}

export interface ExternalTunnelProxyOptions {
  /** Opt-in: terminate TLS on the local convex endpoint so /api/query 503 faults can be injected. */
  terminateTlsConvex?: boolean
  /** Opt-in: terminate TLS on the local streams gateway so 403 space_read_only faults can be injected and gatewayBaseUrl rewritten. */
  terminateTlsStreams?: boolean
  tlsProxyCertFile?: string
  tlsProxyKeyFile?: string
  upstreamCaFile?: string
}

export interface ExternalTunnelProxyGroup {
  readonly urls: Record<ExternalEndpointKey, string>
  readonly ports: Record<ExternalEndpointKey, number>
  readonly terminatesTlsConvex: boolean
  readonly terminatesTlsStreams: boolean
  setOffline(offline: boolean, reason?: string): void
  isOffline(): boolean
  setBlockVisibility(block: boolean): void
  getBlockedVisibilityHits(): number
  setStreamsReadOnly(readOnly: boolean): void
  getStreamsReadOnlyRejections(): StreamsReadOnlyRejection[]
  clearStreamsReadOnlyRejections(): void
  getDroppedOrRejected(): number
  getTrafficBytes(): number
  getOpenCount(): number
  armRule(rule: TcpTunnelRule): void
  loadReplay(events: readonly FaultEventRecord[]): void
  getFaultLog(): FaultEventRecord[]
  getConnectionLog(): TcpTunnelConnectionRecord[]
  getHttpRequestLog(): ProxyRequestRecord[]
  getStateSummary(): Record<string, unknown>
  close(): Promise<void>
}

function assertHttpsLoopbackUrl(name: string, raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`external config field "${name}" must be a non-empty URL string`)
  }
  const parsed = new URL(raw)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`external config "${name}" must be http/https, got ${parsed.protocol}`)
  }
  return raw.replace(/\/+$/, '')
}

export function resolveExternalBackendConfigPath(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const raw =
    explicitPath?.trim() ||
    env.LODY_ACCEPTANCE_EXTERNAL_CONFIG?.trim() ||
    env.LODY_E2E_CLOUD_BACKEND_FILE?.trim()
  return raw ? resolve(raw) : undefined
}

export function loadExternalBackendConfig(configPath: string): ExternalBackendConfig {
  const abs = resolve(configPath)
  const raw = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>
  const web = assertHttpsLoopbackUrl('web', raw.web)
  const convex = assertHttpsLoopbackUrl('convex', raw.convex)
  const auth = assertHttpsLoopbackUrl('auth', raw.auth)
  const streams = assertHttpsLoopbackUrl('streams', raw.streams)
  const worker = assertHttpsLoopbackUrl('worker', raw.worker)
  if (typeof raw.caFile !== 'string' || !raw.caFile.trim()) {
    throw new Error('external config field "caFile" must be a non-empty path')
  }
  const caFile = isAbsolute(raw.caFile) ? raw.caFile : resolve(abs, '..', raw.caFile)
  let accountCommand: string[] | undefined
  if (raw.accountCommand !== undefined) {
    if (
      !Array.isArray(raw.accountCommand) ||
      raw.accountCommand.length === 0 ||
      raw.accountCommand.some((item) => typeof item !== 'string' || item.length === 0)
    ) {
      throw new Error('external config field "accountCommand" must be a non-empty string array')
    }
    accountCommand = [...(raw.accountCommand as string[])]
  }
  const email = typeof raw.email === 'string' && raw.email.trim() ? raw.email.trim() : undefined
  const password = typeof raw.password === 'string' && raw.password ? raw.password : undefined
  const resolveOptPath = (field: string): string | undefined => {
    const val = raw[field]
    if (val === undefined) return undefined
    if (typeof val !== 'string' || !val.trim()) {
      throw new Error(`external config field "${field}" must be a non-empty path`)
    }
    return isAbsolute(val) ? val : resolve(abs, '..', val)
  }
  const tlsProxyCertFile = resolveOptPath('tlsProxyCertFile')
  const tlsProxyKeyFile = resolveOptPath('tlsProxyKeyFile')
  const tlsProxyCaFile = resolveOptPath('tlsProxyCaFile')
  let controlCommands: ExternalControlCommands | undefined
  if (raw.controlCommands !== undefined) {
    if (!raw.controlCommands || typeof raw.controlCommands !== 'object') {
      throw new Error('external config field "controlCommands" must be an object')
    }
    const obj = raw.controlCommands as Record<string, unknown>
    const parsedControls: ExternalControlCommands = {}
    const allowed: ExternalControlCommandName[] = [
      'setMemberRole',
      'setBillingEntitlement',
      'tombstoneSessionInMeta',
      'inspectRiverrunState',
      'readSessionDocJson'
    ]
    for (const key of allowed) {
      if (obj[key] === undefined) continue
      const cmd = obj[key]
      if (
        !Array.isArray(cmd) ||
        cmd.length === 0 ||
        cmd.some((item) => typeof item !== 'string' || item.length === 0)
      ) {
        throw new Error(`external config controlCommands.${key} must be a non-empty string array`)
      }
      parsedControls[key] = [...(cmd as string[])]
    }
    controlCommands = parsedControls
  }
  return {
    web,
    convex,
    auth,
    streams,
    worker,
    caFile,
    accountCommand,
    email,
    password,
    tlsProxyCertFile,
    tlsProxyKeyFile,
    tlsProxyCaFile,
    controlCommands
  }
}

/**
 * Pure TCP passthrough proxy group (TLS untouched) for the 4 external backend endpoints,
 * with optional opt-in TLS termination on the convex endpoint only for /api/query 503 injection.
 * Connection open and close events are recorded separately so long-lived reconnects are visible immediately.
 */
export async function createExternalTunnelProxyGroup(
  config: Pick<ExternalBackendConfig, ExternalEndpointKey> &
    Partial<
      Pick<
        ExternalBackendConfig,
        'caFile' | 'tlsProxyCertFile' | 'tlsProxyKeyFile' | 'tlsProxyCaFile'
      >
    >,
  options: ExternalTunnelProxyOptions = {}
): Promise<ExternalTunnelProxyGroup> {
  const keys: ExternalEndpointKey[] = ['convex', 'auth', 'streams', 'worker']
  let offline = false
  let blockVisibility = false
  let blockedVisibilityHits = 0
  let streamsReadOnly = false
  const streamsReadOnlyRejections: StreamsReadOnlyRejection[] = []
  let droppedOrRejected = 0
  let connSeq = 0
  let httpSeq = 0
  let faultSeq = 0
  let openCount = 0
  let trafficBytes = 0

  const tlsCertFile = options.tlsProxyCertFile ?? config.tlsProxyCertFile
  const tlsKeyFile = options.tlsProxyKeyFile ?? config.tlsProxyKeyFile
  const upstreamCaFile = options.upstreamCaFile ?? config.tlsProxyCaFile ?? config.caFile
  const terminatesTlsConvex = Boolean(
    options.terminateTlsConvex && tlsCertFile && tlsKeyFile && config.convex.startsWith('https://')
  )
  const terminatesTlsStreams = Boolean(
    options.terminateTlsStreams &&
    tlsCertFile &&
    tlsKeyFile &&
    config.streams.startsWith('https://')
  )
  const upstreamStreamsOrigin = config.streams.replace(/\/+$/, '')

  const rewriteGatewayBaseUrlJson = (bodyText: string, localStreamsUrl: string): string => {
    if (!localStreamsUrl || !bodyText.includes('gatewayBaseUrl')) return bodyText
    try {
      const parsed = JSON.parse(bodyText) as unknown
      let changed = false
      const walk = (node: unknown) => {
        if (!node || typeof node !== 'object') return
        if (Array.isArray(node)) {
          for (const item of node) walk(item)
          return
        }
        const rec = node as Record<string, unknown>
        for (const [k, v] of Object.entries(rec)) {
          if (k === 'gatewayBaseUrl' && typeof v === 'string') {
            const normalized = v.replace(/\/+$/, '')
            if (normalized === upstreamStreamsOrigin) {
              rec[k] = localStreamsUrl
              changed = true
            }
          } else {
            walk(v)
          }
        }
      }
      walk(parsed)
      return changed ? JSON.stringify(parsed) : bodyText
    } catch {
      return bodyText
    }
  }

  const activeSockets = new Set<Socket>()
  const servers: Array<Server | HttpsServer> = []
  const urls = {} as Record<ExternalEndpointKey, string>
  const ports = {} as Record<ExternalEndpointKey, number>
  const faultLog: FaultEventRecord[] = []
  const connectionLog: TcpTunnelConnectionRecord[] = []
  const httpRequestLog: ProxyRequestRecord[] = []
  const rules: Array<
    TcpTunnelRule & { afterCount: number; count: number; matched: number; fired: number }
  > = []

  const recordFault = (entry: Omit<FaultEventRecord, 'seq' | 'tsMs' | 'tsIso'>) => {
    const tsMs = Date.now()
    faultSeq += 1
    faultLog.push({ seq: faultSeq, tsMs, tsIso: new Date(tsMs).toISOString(), ...entry })
  }

  const recordHttp = (
    entry: Omit<ProxyRequestRecord, 'seq' | 'tsMs' | 'tsIso'>,
    tsMs = Date.now()
  ) => {
    httpSeq += 1
    httpRequestLog.push({ seq: httpSeq, tsMs, tsIso: new Date(tsMs).toISOString(), ...entry })
  }

  const armRule = (rule: TcpTunnelRule) => {
    rules.push({
      ...rule,
      afterCount: rule.afterCount ?? 1,
      count: rule.count ?? 1,
      matched: 0,
      fired: 0
    })
  }

  const matchRule = (endpoint: ExternalEndpointKey) => {
    for (const rule of rules) {
      if (rule.fired >= rule.count) continue
      if (rule.endpoint && rule.endpoint !== endpoint) continue
      rule.matched += 1
      if (rule.matched < rule.afterCount) continue
      rule.fired += 1
      recordFault({
        kind: 'rule_trigger',
        ruleId: rule.id,
        action: rule.action,
        method: 'TCP',
        path: endpoint,
        matchCount: rule.matched
      })
      return rule
    }
    return undefined
  }

  // Order streams before convex so urls.streams is known before convex starts rewriting gatewayBaseUrl.
  const orderedKeys: ExternalEndpointKey[] = ['streams', 'convex', 'auth', 'worker']
  for (const key of orderedKeys) {
    const targetUrl = new URL(config[key])
    const targetHost = targetUrl.hostname
    const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80))

    const useTlsTermination =
      (key === 'convex' && terminatesTlsConvex) || (key === 'streams' && terminatesTlsStreams)

    if (useTlsTermination) {
      const upstreamCa = upstreamCaFile ? readFileSync(upstreamCaFile) : undefined
      const httpsServer = createHttpsServer(
        {
          cert: readFileSync(tlsCertFile!),
          key: readFileSync(tlsKeyFile!)
        },
        (req: IncomingMessage, res: ServerResponse) => {
          const startedMs = Date.now()
          const method = req.method ?? 'GET'
          const safePath = sanitizeRequestPath(req.url ?? '/')

          if (offline) {
            droppedOrRejected += 1
            recordHttp(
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

          const triggered = matchRule(key)
          if (triggered) {
            droppedOrRejected += 1
            recordHttp(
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

          // Inject HTTP 403 space_read_only on mutating /ds/lody/ streams requests when armed.
          if (
            key === 'streams' &&
            streamsReadOnly &&
            ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())
          ) {
            const pathname = (req.url ?? '/').split('?')[0] ?? ''
            if (pathname.startsWith('/ds/lody/')) {
              const rawStreamId = pathname.slice('/ds/lody/'.length)
              let decodedStreamId = rawStreamId
              try {
                decodedStreamId = decodeURIComponent(rawStreamId)
              } catch {
                // Keep raw stream id if malformed percent encoding.
              }
              const colonIdx = decodedStreamId.indexOf(':')
              const wsId = colonIdx > 0 ? decodedStreamId.slice(0, colonIdx) : ''
              streamsReadOnlyRejections.push({
                method: method.toUpperCase(),
                url: safePath,
                workspaceId: wsId,
                userId: 'external',
                role: 'guest'
              })
              recordFault({
                kind: 'streams_read_only_hit',
                ruleId: 'streams-read-only',
                action: 'http_403',
                method,
                path: safePath,
                matchCount: streamsReadOnlyRejections.length
              })
              recordHttp(
                {
                  method,
                  path: safePath,
                  status: 403,
                  durationMs: Date.now() - startedMs,
                  kind: 'http',
                  faultAction: 'streams_read_only_403'
                },
                startedMs
              )
              res
                .writeHead(403, {
                  'content-type': 'application/json',
                  'stream-error-code': 'space_read_only'
                })
                .end(
                  JSON.stringify({
                    error: 'space_read_only',
                    message: 'Workspace is read-only'
                  })
                )
              return
            }
          }

          const shouldRewriteGateway =
            key === 'convex' && terminatesTlsStreams && Boolean(urls.streams)
          const forward = (body?: Buffer) => {
            const reqHeaders: Record<string, string | string[] | undefined> = {
              ...req.headers,
              host: `${targetHost}:${targetPort}`
            }
            if (shouldRewriteGateway) {
              reqHeaders['accept-encoding'] = 'identity'
            }
            const upstreamReq = httpsRequest(
              {
                hostname: targetHost,
                port: targetPort,
                path: req.url ?? '/',
                method,
                headers: reqHeaders,
                ...(upstreamCa ? { ca: upstreamCa } : {})
              },
              (upstreamRes) => {
                const contentType = String(upstreamRes.headers['content-type'] ?? '')
                const contentEncoding = String(upstreamRes.headers['content-encoding'] ?? '')
                const bufferForRewrite =
                  shouldRewriteGateway &&
                  contentType.includes('json') &&
                  (!contentEncoding || contentEncoding === 'identity')
                if (bufferForRewrite) {
                  const resChunks: Buffer[] = []
                  upstreamRes.on('data', (chunk: Buffer) => {
                    trafficBytes += chunk.length
                    resChunks.push(chunk)
                  })
                  upstreamRes.once('end', () => {
                    const original = Buffer.concat(resChunks).toString('utf8')
                    const rewritten = rewriteGatewayBaseUrlJson(original, urls.streams)
                    const outBuf = Buffer.from(rewritten, 'utf8')
                    const outHeaders = { ...upstreamRes.headers }
                    delete outHeaders['transfer-encoding']
                    outHeaders['content-length'] = String(outBuf.length)
                    res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
                    res.end(outBuf)
                    recordHttp(
                      {
                        method,
                        path: safePath,
                        status: upstreamRes.statusCode ?? null,
                        durationMs: Date.now() - startedMs,
                        kind: 'http',
                        ...(rewritten !== original
                          ? { faultAction: 'rewrite_gateway_base_url' }
                          : {})
                      },
                      startedMs
                    )
                  })
                  return
                }
                res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
                upstreamRes.on('data', (chunk: Buffer) => {
                  trafficBytes += chunk.length
                })
                upstreamRes.pipe(res)
                upstreamRes.once('end', () => {
                  recordHttp(
                    {
                      method,
                      path: safePath,
                      status: upstreamRes.statusCode ?? null,
                      durationMs: Date.now() - startedMs,
                      kind: 'http'
                    },
                    startedMs
                  )
                })
              }
            )
            upstreamReq.on('error', () => {
              if (!res.headersSent) {
                res.writeHead(502, { 'content-type': 'text/plain' }).end('Bad Gateway')
              } else {
                res.destroy()
              }
              recordHttp(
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
            if (body && body.length > 0) {
              trafficBytes += body.length
              upstreamReq.end(body)
            } else {
              req.on('data', (chunk: Buffer) => {
                trafficBytes += chunk.length
              })
              req.pipe(upstreamReq)
            }
          }

          if (
            key === 'convex' &&
            blockVisibility &&
            method === 'POST' &&
            safePath.startsWith('/api/query')
          ) {
            const chunks: Buffer[] = []
            req.on('data', (chunk: Buffer) => chunks.push(chunk))
            req.on('end', () => {
              const body = Buffer.concat(chunks)
              const bodyText = body.toString('utf8')
              if (isVisibilityQuery(safePath, bodyText)) {
                blockedVisibilityHits += 1
                recordFault({
                  kind: 'visibility_block_hit',
                  ruleId: 'visibility-block',
                  action: 'http_503',
                  method,
                  path: safePath,
                  matchCount: blockedVisibilityHits
                })
                recordHttp(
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
              forward(body)
            })
            return
          }

          forward()
        }
      )

      httpsServer.on('connection', (socket) => {
        openCount += 1
        const startedMs = Date.now()
        connSeq += 1
        const mySeq = connSeq
        connectionLog.push({
          seq: mySeq,
          tsMs: startedMs,
          tsIso: new Date(startedMs).toISOString(),
          endpoint: key,
          kind: 'tcp',
          phase: 'open',
          durationMs: 0,
          bytesClientToUpstream: 0,
          bytesUpstreamToClient: 0
        })
        activeSockets.add(socket)
        socket.once('close', () => {
          activeSockets.delete(socket)
          connectionLog.push({
            seq: mySeq,
            tsMs: Date.now(),
            tsIso: new Date().toISOString(),
            endpoint: key,
            kind: 'tcp',
            phase: 'close',
            durationMs: Date.now() - startedMs,
            bytesClientToUpstream: 0,
            bytesUpstreamToClient: 0
          })
        })
      })

      httpsServer.on('upgrade', (req, clientSocket, head) => {
        const startedMs = Date.now()
        const safePath = sanitizeRequestPath(req.url ?? '/')
        if (offline) {
          droppedOrRejected += 1
          clientSocket.destroy()
          return
        }
        const upstreamSocket = tlsConnect({
          host: targetHost,
          port: targetPort,
          servername: targetHost,
          ...(upstreamCa ? { ca: upstreamCa } : {})
        })
        activeSockets.add(clientSocket as Socket)
        activeSockets.add(upstreamSocket)
        const teardown = () => {
          activeSockets.delete(clientSocket as Socket)
          activeSockets.delete(upstreamSocket)
          clientSocket.destroy()
          upstreamSocket.destroy()
        }
        upstreamSocket.once('secureConnect', () => {
          const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`]
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const name = req.rawHeaders[i]!
            const val = req.rawHeaders[i + 1] ?? ''
            if (name.toLowerCase() === 'host') {
              lines.push(`Host: ${targetHost}:${targetPort}`)
            } else {
              lines.push(`${name}: ${val}`)
            }
          }
          upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`)
          if (head && head.length > 0) upstreamSocket.write(head)
          recordHttp(
            {
              method: 'WS',
              path: safePath,
              status: 101,
              durationMs: Date.now() - startedMs,
              kind: 'ws'
            },
            startedMs
          )
        })
        clientSocket.on('data', (chunk: Buffer) => {
          trafficBytes += chunk.length
        })
        upstreamSocket.on('data', (chunk: Buffer) => {
          trafficBytes += chunk.length
        })
        clientSocket.on('error', teardown)
        upstreamSocket.on('error', teardown)
        clientSocket.on('close', teardown)
        upstreamSocket.on('close', teardown)
        clientSocket.pipe(upstreamSocket)
        upstreamSocket.pipe(clientSocket)
      })

      await new Promise<void>((resolveListen, reject) => {
        httpsServer.once('error', reject)
        httpsServer.listen(0, '127.0.0.1', () => resolveListen())
      })
      const addr = httpsServer.address()
      if (!addr || typeof addr === 'string') {
        await new Promise<void>((resolveClose) => httpsServer.close(() => resolveClose()))
        throw new Error(`Failed to allocate kernel port for external TLS proxy "${key}"`)
      }
      servers.push(httpsServer)
      ports[key] = addr.port
      urls[key] = `https://127.0.0.1:${addr.port}`
      continue
    }

    const server = createServer((clientSocket) => {
      const startedMs = Date.now()
      connSeq += 1
      openCount += 1
      const mySeq = connSeq
      let bytesC2U = 0
      let bytesU2C = 0
      let faultAction: string | undefined
      let closedRecorded = false
      const recordClose = () => {
        if (closedRecorded) return
        closedRecorded = true
        connectionLog.push({
          seq: mySeq,
          tsMs: Date.now(),
          tsIso: new Date().toISOString(),
          endpoint: key,
          kind: 'tcp',
          phase: 'close',
          durationMs: Date.now() - startedMs,
          bytesClientToUpstream: bytesC2U,
          bytesUpstreamToClient: bytesU2C,
          faultAction
        })
      }

      if (offline) {
        droppedOrRejected += 1
        faultAction = 'offline_drop'
        connectionLog.push({
          seq: mySeq,
          tsMs: startedMs,
          tsIso: new Date(startedMs).toISOString(),
          endpoint: key,
          kind: 'tcp',
          phase: 'open',
          durationMs: 0,
          bytesClientToUpstream: 0,
          bytesUpstreamToClient: 0,
          faultAction
        })
        clientSocket.destroy()
        recordClose()
        return
      }

      const triggered = matchRule(key)
      if (triggered) {
        droppedOrRejected += 1
        faultAction = `rule:${triggered.id}:drop_socket`
        connectionLog.push({
          seq: mySeq,
          tsMs: startedMs,
          tsIso: new Date(startedMs).toISOString(),
          endpoint: key,
          kind: 'tcp',
          phase: 'open',
          durationMs: 0,
          bytesClientToUpstream: 0,
          bytesUpstreamToClient: 0,
          faultAction
        })
        clientSocket.destroy()
        recordClose()
        return
      }

      // Record open immediately so reconnect detection does not wait for long-lived sockets to close.
      connectionLog.push({
        seq: mySeq,
        tsMs: startedMs,
        tsIso: new Date(startedMs).toISOString(),
        endpoint: key,
        kind: 'tcp',
        phase: 'open',
        durationMs: 0,
        bytesClientToUpstream: 0,
        bytesUpstreamToClient: 0
      })

      const upstream = createConnection({ host: targetHost, port: targetPort })
      activeSockets.add(clientSocket)
      activeSockets.add(upstream)

      const teardown = () => {
        activeSockets.delete(clientSocket)
        activeSockets.delete(upstream)
        clientSocket.destroy()
        upstream.destroy()
        recordClose()
      }

      clientSocket.on('data', (chunk) => {
        bytesC2U += chunk.length
        trafficBytes += chunk.length
      })
      upstream.on('data', (chunk) => {
        bytesU2C += chunk.length
        trafficBytes += chunk.length
      })
      clientSocket.on('error', teardown)
      upstream.on('error', teardown)
      clientSocket.on('close', teardown)
      upstream.on('close', teardown)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })

    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolveListen())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      throw new Error(`Failed to allocate kernel port for external tunnel "${key}"`)
    }
    servers.push(server)
    ports[key] = addr.port
    urls[key] = `${targetUrl.protocol}//127.0.0.1:${addr.port}`
  }

  return {
    urls,
    ports,
    terminatesTlsConvex,
    terminatesTlsStreams,
    setOffline(next: boolean, reason?: string) {
      offline = next
      let droppedSockets = 0
      if (next) {
        for (const sock of Array.from(activeSockets)) {
          droppedOrRejected += 1
          droppedSockets += 1
          sock.destroy()
        }
        activeSockets.clear()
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
      if (next && !terminatesTlsConvex) {
        throw new Error(
          'visibility 503 injection requires tlsProxyCertFile/tlsProxyKeyFile and terminateTlsConvex=true on external backend'
        )
      }
      blockVisibility = next
      recordFault({
        kind: 'visibility_block_toggle',
        ruleId: 'visibility-block',
        action: next ? 'visibility_block_on' : 'visibility_block_off'
      })
    },
    getBlockedVisibilityHits() {
      return blockedVisibilityHits
    },
    setStreamsReadOnly(next: boolean) {
      if (next && !terminatesTlsStreams) {
        throw new Error(
          'streams space_read_only injection requires tlsProxyCertFile/tlsProxyKeyFile and terminateTlsStreams=true on external backend'
        )
      }
      streamsReadOnly = next
      recordFault({
        kind: 'streams_read_only_toggle',
        ruleId: 'streams-read-only',
        action: next ? 'streams_read_only_on' : 'streams_read_only_off'
      })
    },
    getStreamsReadOnlyRejections() {
      return [...streamsReadOnlyRejections]
    },
    clearStreamsReadOnlyRejections() {
      streamsReadOnlyRejections.length = 0
    },
    getDroppedOrRejected() {
      return droppedOrRejected
    },
    getTrafficBytes() {
      return trafficBytes
    },
    getOpenCount() {
      return openCount
    },
    armRule,
    loadReplay(events: readonly FaultEventRecord[]) {
      rules.length = 0
      for (const ev of events) {
        if (ev.kind !== 'rule_trigger') continue
        const endpoint =
          ev.path && (keys as string[]).includes(ev.path)
            ? (ev.path as ExternalEndpointKey)
            : undefined
        armRule({
          id: `replay-${ev.seq}-${ev.ruleId}`,
          endpoint,
          afterCount: ev.matchCount ?? 1,
          count: 1,
          action: 'drop_socket'
        })
      }
    },
    getFaultLog() {
      return [...faultLog]
    },
    getConnectionLog() {
      return [...connectionLog]
    },
    getHttpRequestLog() {
      return [...httpRequestLog]
    },
    getStateSummary() {
      return {
        mode:
          terminatesTlsConvex && terminatesTlsStreams
            ? 'external-convex-and-streams-tls-terminating-plus-tcp'
            : terminatesTlsConvex
              ? 'external-convex-tls-terminating-plus-tcp'
              : terminatesTlsStreams
                ? 'external-streams-tls-terminating-plus-tcp'
                : 'external-tcp-passthrough',
        terminatesTlsConvex,
        terminatesTlsStreams,
        offline,
        blockVisibility,
        blockedVisibilityHits,
        streamsReadOnly,
        streamsReadOnlyRejections: streamsReadOnlyRejections.length,
        ports,
        droppedOrRejected,
        openCount,
        trafficBytes,
        openSockets: activeSockets.size,
        connectionsRecorded: connectionLog.length,
        httpRequestsRecorded: httpRequestLog.length,
        faultsRecorded: faultLog.length
      }
    },
    async close() {
      for (const sock of Array.from(activeSockets)) sock.destroy()
      activeSockets.clear()
      await Promise.all(
        servers.map((s) => new Promise<void>((resolveClose) => s.close(() => resolveClose())))
      )
    }
  }
}

export async function invokeExternalControlCommand(
  config: ExternalBackendConfig,
  commandName: ExternalControlCommandName,
  payload: Record<string, unknown>
): Promise<unknown> {
  const command = config.controlCommands?.[commandName]
  if (!command || command.length === 0) {
    throw new Error(`external backend does not configure controlCommands.${commandName}`)
  }
  const [cmd, ...args] = command
  const stdout = await new Promise<string>((resolveOut, reject) => {
    const child = execFile(
      cmd!,
      args,
      {
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: config.caFile,
          SSL_CERT_FILE: config.caFile
        },
        timeout: 30_000,
        maxBuffer: 1024 * 1024
      },
      (err, out, errText) => {
        if (err) {
          reject(
            new Error(
              `controlCommands.${commandName} failed: ${err.message}${errText ? ` (${errText.trim().slice(0, 200)})` : ''}`
            )
          )
          return
        }
        resolveOut(out)
      }
    )
    child.stdin?.end(`${JSON.stringify(payload)}\n`)
  })
  const trimmed = stdout.trim()
  if (!trimmed) return { ok: true }
  const lastLine = trimmed.split('\n').at(-1)!.trim()
  try {
    return JSON.parse(lastLine)
  } catch {
    return { ok: true, output: lastLine }
  }
}

export async function provisionExternalAccount(
  config: ExternalBackendConfig
): Promise<{ email: string; password: string; source: 'command' | 'fallback' }> {
  if (config.accountCommand && config.accountCommand.length > 0) {
    const [cmd, ...args] = config.accountCommand
    const { stdout } = await execFileAsync(cmd!, args, {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: config.caFile,
        SSL_CERT_FILE: config.caFile
      },
      timeout: 60_000,
      maxBuffer: 1024 * 1024
    })
    const lastLine = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1)
    if (!lastLine) {
      throw new Error('accountCommand produced no JSON output on stdout')
    }
    const parsed = JSON.parse(lastLine) as { email?: unknown; password?: unknown }
    if (
      typeof parsed.email !== 'string' ||
      !parsed.email.trim() ||
      typeof parsed.password !== 'string' ||
      !parsed.password
    ) {
      throw new Error(
        'accountCommand output must be a JSON object with non-empty "email" and "password"'
      )
    }
    return { email: parsed.email.trim(), password: parsed.password, source: 'command' }
  }
  const email = config.email || process.env.LODY_ACCEPTANCE_EMAIL?.trim()
  const password = config.password || process.env.LODY_ACCEPTANCE_PASSWORD
  if (!email || !password) {
    throw new Error(
      'external backend requires "accountCommand" in config (or fallback email/password)'
    )
  }
  return { email, password, source: 'fallback' }
}

function httpJsonRequest(options: {
  url: string
  method: 'GET' | 'POST'
  ca?: Buffer
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  const parsed = new URL(options.url)
  const isHttps = parsed.protocol === 'https:'
  const reqFn = isHttps ? httpsRequest : httpRequest
  return new Promise((resolveReq, reject) => {
    const req = reqFn(
      {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method,
        headers: options.headers,
        timeout: options.timeoutMs ?? 15_000,
        ...(isHttps && options.ca ? { ca: options.ca } : {})
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out: ${options.method} ${parsed.pathname}`))
    })
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

export async function signInAndResolvePlaintextWorkspace(params: {
  authUrl: string
  webOrigin: string
  caFile: string
  email: string
  password: string
}): Promise<{ workspaceId: string; workspaceSlug: string; contentMode: string; userId: string }> {
  const ca = await readFile(params.caFile)
  const signInRes = await httpJsonRequest({
    url: `${params.authUrl.replace(/\/+$/, '')}/api/auth/sign-in/email`,
    method: 'POST',
    ca,
    headers: {
      Origin: params.webOrigin,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email: params.email, password: params.password })
  })
  if (signInRes.status < 200 || signInRes.status >= 300) {
    throw new Error(`external sign-in failed with HTTP ${signInRes.status}`)
  }
  const userId = (JSON.parse(signInRes.body) as { user?: { id?: unknown } }).user?.id
  if (typeof userId !== 'string' || !userId) {
    throw new Error('external sign-in response missing user id')
  }
  const setCookies = signInRes.headers['set-cookie']
  const cookieList = Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : []
  const cookieHeader = cookieList
    .map((entry) => entry.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ')
  if (!cookieHeader) {
    throw new Error('external sign-in response missing Set-Cookie header')
  }

  const listRes = await httpJsonRequest({
    url: `${params.authUrl.replace(/\/+$/, '')}/api/auth/organization/list`,
    method: 'GET',
    ca,
    headers: {
      Origin: params.webOrigin,
      Cookie: cookieHeader
    }
  })
  if (listRes.status < 200 || listRes.status >= 300) {
    throw new Error(`external organization/list failed with HTTP ${listRes.status}`)
  }
  const orgs = JSON.parse(listRes.body) as Array<{
    id?: unknown
    slug?: unknown
    contentMode?: unknown
    metadata?: { contentMode?: unknown } | string
  }>
  if (!Array.isArray(orgs) || orgs.length === 0) {
    throw new Error('external account has no default workspace after sign-in')
  }
  const org = orgs[0]!
  const id = typeof org.id === 'string' ? org.id : ''
  const slug = typeof org.slug === 'string' ? org.slug : ''
  let contentMode = typeof org.contentMode === 'string' ? org.contentMode : ''
  if (!contentMode && org.metadata) {
    try {
      const meta =
        typeof org.metadata === 'string'
          ? (JSON.parse(org.metadata) as { contentMode?: unknown })
          : org.metadata
      if (typeof meta?.contentMode === 'string') contentMode = meta.contentMode
    } catch {
      // ignore unparseable metadata
    }
  }
  if (!id || !slug) {
    throw new Error('external organization/list entry missing id or slug')
  }
  if (contentMode !== 'plaintext') {
    throw new Error(
      `Expected external workspace contentMode === "plaintext", got "${contentMode || 'missing'}"`
    )
  }
  return { workspaceId: id, workspaceSlug: slug, contentMode, userId }
}

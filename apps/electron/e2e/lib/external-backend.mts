import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { FaultEventRecord } from './fault-proxy.mts'

const execFileAsync = promisify(execFile)

export type ExternalEndpointKey = 'convex' | 'auth' | 'streams' | 'worker'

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
}

export interface TcpTunnelConnectionRecord {
  seq: number
  tsMs: number
  tsIso: string
  endpoint: ExternalEndpointKey
  kind: 'tcp'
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

export interface ExternalTunnelProxyGroup {
  readonly urls: Record<ExternalEndpointKey, string>
  readonly ports: Record<ExternalEndpointKey, number>
  setOffline(offline: boolean, reason?: string): void
  isOffline(): boolean
  getDroppedOrRejected(): number
  armRule(rule: TcpTunnelRule): void
  loadReplay(events: readonly FaultEventRecord[]): void
  getFaultLog(): FaultEventRecord[]
  getConnectionLog(): TcpTunnelConnectionRecord[]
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
  return { web, convex, auth, streams, worker, caFile, accountCommand, email, password }
}

/**
 * Pure TCP passthrough proxy group (TLS untouched) for the 4 external backend endpoints.
 * Each endpoint binds a kernel-assigned loopback port; one switch drops all 4 simultaneously.
 */
export async function createExternalTunnelProxyGroup(
  config: Pick<ExternalBackendConfig, ExternalEndpointKey>
): Promise<ExternalTunnelProxyGroup> {
  const keys: ExternalEndpointKey[] = ['convex', 'auth', 'streams', 'worker']
  let offline = false
  let droppedOrRejected = 0
  let connSeq = 0
  let faultSeq = 0

  const activeSockets = new Set<Socket>()
  const servers: Server[] = []
  const urls = {} as Record<ExternalEndpointKey, string>
  const ports = {} as Record<ExternalEndpointKey, number>
  const faultLog: FaultEventRecord[] = []
  const connectionLog: TcpTunnelConnectionRecord[] = []
  const rules: Array<
    TcpTunnelRule & { afterCount: number; count: number; matched: number; fired: number }
  > = []

  const recordFault = (entry: Omit<FaultEventRecord, 'seq' | 'tsMs' | 'tsIso'>) => {
    const tsMs = Date.now()
    faultSeq += 1
    faultLog.push({ seq: faultSeq, tsMs, tsIso: new Date(tsMs).toISOString(), ...entry })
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

  for (const key of keys) {
    const targetUrl = new URL(config[key])
    const targetHost = targetUrl.hostname
    const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80))

    const server = createServer((clientSocket) => {
      const startedMs = Date.now()
      connSeq += 1
      const mySeq = connSeq
      let bytesC2U = 0
      let bytesU2C = 0
      let faultAction: string | undefined
      let recorded = false
      const finish = () => {
        if (recorded) return
        recorded = true
        connectionLog.push({
          seq: mySeq,
          tsMs: startedMs,
          tsIso: new Date(startedMs).toISOString(),
          endpoint: key,
          kind: 'tcp',
          durationMs: Date.now() - startedMs,
          bytesClientToUpstream: bytesC2U,
          bytesUpstreamToClient: bytesU2C,
          faultAction
        })
      }

      if (offline) {
        droppedOrRejected += 1
        faultAction = 'offline_drop'
        clientSocket.destroy()
        finish()
        return
      }

      const triggered = matchRule(key)
      if (triggered) {
        droppedOrRejected += 1
        faultAction = `rule:${triggered.id}:drop_socket`
        clientSocket.destroy()
        finish()
        return
      }

      const upstream = createConnection({ host: targetHost, port: targetPort })
      activeSockets.add(clientSocket)
      activeSockets.add(upstream)

      const teardown = () => {
        activeSockets.delete(clientSocket)
        activeSockets.delete(upstream)
        clientSocket.destroy()
        upstream.destroy()
        finish()
      }

      clientSocket.on('data', (chunk) => {
        bytesC2U += chunk.length
      })
      upstream.on('data', (chunk) => {
        bytesU2C += chunk.length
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
    getDroppedOrRejected() {
      return droppedOrRejected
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
    getStateSummary() {
      return {
        mode: 'external-tcp-passthrough',
        offline,
        ports,
        droppedOrRejected,
        openSockets: activeSockets.size,
        connectionsRecorded: connectionLog.length,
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
}): Promise<{ workspaceId: string; workspaceSlug: string; contentMode: string }> {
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
  return { workspaceId: id, workspaceSlug: slug, contentMode }
}

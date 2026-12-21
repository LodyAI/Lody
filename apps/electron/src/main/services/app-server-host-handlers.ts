import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AppServerRpcError } from '@lody/shared/node/app-server-pipe'
import { z } from 'zod'
import { JSONRPC_ERROR_CODES } from '../../shared/app-server-wire'
import type { DesktopSafeStorage } from '../e2ee-custody.mjs'
import type { HostControlRequestHandler } from './app-server-host-control'
import type { AuthIdentitySource } from './app-server-runtime'

interface HostOptions {
  dataDir: string
  safeStorage: DesktopSafeStorage
  packaged: boolean
  devCustody: boolean
  authService?: AuthIdentitySource
  selfhostOrigin?: string
  authSiteOrigin?: string
  controlApiOrigin?: string
  fetchFn?: typeof fetch
}

const scope = { namespace: z.string().min(1), keyId: z.string().min(1) }
const wrap = z.strictObject({ ...scope, plaintextKekB64: z.string().length(44) })
const unwrap = z.strictObject({ ...scope, wrappedKekB64: z.string().length(80).optional() })
const auth = z.strictObject({
  serverId: z.string().min(1),
  forceRefresh: z.boolean().optional(),
  targetOrigin: z.string().min(1).optional(),
  credentialKind: z.enum(['session', 'cli_api_key']).optional()
})

interface SealedDaemonCredentialRecord {
  userId: string
  serverId: string
  authSiteOrigin: string
  apiKey: string
  apiKeyId?: string
}

const SealedDaemonCredentialSchema = z.strictObject({
  userId: z.string().min(1),
  serverId: z.string().min(1),
  authSiteOrigin: z.string().min(1),
  apiKey: z.string().min(1),
  apiKeyId: z.string().min(1).optional()
})

const CliApiKeyCreateResponseSchema = z
  .object({
    apiKey: z.string().min(1),
    apiKeyId: z.string().min(1).optional(),
    record: z
      .object({ id: z.string().min(1) })
      .passthrough()
      .optional()
  })
  .passthrough()

const DAEMON_CREDENTIAL_HTTP_TIMEOUT_MS = 10_000
const DAEMON_CREDENTIAL_REVOKE_TIMEOUT_MS = 3_000

function normalizeOrigin(raw?: string): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

async function resolveDefaultFetch(options: HostOptions): Promise<typeof fetch> {
  if (options.fetchFn) return options.fetchFn
  try {
    const electron = await import('electron')
    if (electron.net?.fetch && electron.app?.whenReady) {
      return async (input, init) => {
        await electron.app.whenReady()
        return await electron.net.fetch(input instanceof URL ? input.toString() : input, init)
      }
    }
  } catch {}
  return globalThis.fetch
}

function hostStorageDir(options: HostOptions): string {
  const dev = !options.packaged && options.devCustody
  return join(options.dataDir, dev ? 'desktop-host-e2e-v1' : 'desktop-host-v1')
}

function daemonCredentialBinding(
  expectedServerId: string,
  expectedAuthSiteOrigin: string,
  userId: string
): Buffer {
  return Buffer.from(
    JSON.stringify([
      'lody/desktop-host/daemon-cli-key/v1',
      expectedServerId,
      expectedAuthSiteOrigin,
      userId
    ])
  )
}

function daemonCredentialPath(dir: string, aad: Buffer): string {
  return join(dir, 'daemon-cred-' + createHash('sha256').update(aad).digest('hex') + '.daemon-cred')
}

async function readSealedDaemonCredential(
  dir: string,
  options: HostOptions,
  aad: Buffer
): Promise<SealedDaemonCredentialRecord | null> {
  let blob: Buffer
  try {
    blob = await readFile(daemonCredentialPath(dir, aad))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (blob.length <= 28) return null
  const key = await masterKey(dir, options, false)
  try {
    const nonce = blob.subarray(0, 12)
    const tag = blob.subarray(blob.length - 16)
    const ciphertext = blob.subarray(12, blob.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    try {
      const parsed = SealedDaemonCredentialSchema.safeParse(JSON.parse(plaintext.toString('utf8')))
      return parsed.success ? parsed.data : null
    } finally {
      plaintext.fill(0)
    }
  } catch {
    return null
  } finally {
    key.fill(0)
  }
}

async function writeSealedDaemonCredential(
  dir: string,
  options: HostOptions,
  aad: Buffer,
  record: SealedDaemonCredentialRecord
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const key = await masterKey(dir, options, true)
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8')
  try {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(aad)
    const blob = Buffer.concat([
      nonce,
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag()
    ])
    await publish(daemonCredentialPath(dir, aad), blob)
  } finally {
    plaintext.fill(0)
    key.fill(0)
  }
}

async function revokeCliApiKeyBestEffort(
  fetchImpl: typeof fetch,
  authSiteOrigin: string,
  sessionToken: string,
  keyId: string
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DAEMON_CREDENTIAL_REVOKE_TIMEOUT_MS)
  try {
    await fetchImpl(`${authSiteOrigin}/api/cli/api-key/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({ keyId }),
      signal: controller.signal
    })
  } catch {
    // Best-effort revocation; never block sign-out or key refresh on network failure.
  } finally {
    clearTimeout(timer)
  }
}

async function mintCliApiKey(
  fetchImpl: typeof fetch,
  authSiteOrigin: string,
  sessionToken: string
): Promise<{ apiKey: string; apiKeyId?: string } | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DAEMON_CREDENTIAL_HTTP_TIMEOUT_MS)
  try {
    const res = await fetchImpl(`${authSiteOrigin}/api/cli/api-key/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({ source: 'auto' }),
      signal: controller.signal
    })
    if (!res.ok) return null
    const parsed = CliApiKeyCreateResponseSchema.safeParse(await res.json().catch(() => null))
    if (!parsed.success) return null
    const apiKeyId = parsed.data.apiKeyId ?? parsed.data.record?.id
    return {
      apiKey: parsed.data.apiKey.trim(),
      ...(apiKeyId ? { apiKeyId } : {})
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function revokeDesktopDaemonCredential(options: HostOptions): Promise<void> {
  const source = options.authService
  const expectedAuthSiteOrigin =
    normalizeOrigin(options.authSiteOrigin) ?? normalizeOrigin(options.selfhostOrigin)
  if (!source?.getSessionToken || !expectedAuthSiteOrigin) return
  const expectedServerId = serverId(options.selfhostOrigin)
  const dir = hostStorageDir(options)
  const before = source.getCachedSessionIdentity()
  const sessionToken = await source.getSessionToken().catch(() => null)
  const after = source.getCachedSessionIdentity()
  const userId = after.userId ?? before.userId
  if (!userId) return
  const aad = daemonCredentialBinding(expectedServerId, expectedAuthSiteOrigin, userId)
  const path = daemonCredentialPath(dir, aad)
  let cached: SealedDaemonCredentialRecord | null = null
  try {
    cached = await readSealedDaemonCredential(dir, options, aad)
  } catch {
    cached = null
  }
  try {
    if (cached?.apiKeyId && sessionToken) {
      const fetchImpl = await resolveDefaultFetch(options)
      await revokeCliApiKeyBestEffort(
        fetchImpl,
        expectedAuthSiteOrigin,
        sessionToken,
        cached.apiKeyId
      )
    }
  } finally {
    await unlink(path).catch(() => {})
  }
}

class HostRequestError extends AppServerRpcError {}

function invalid(): never {
  throw new HostRequestError({
    rpcCode: JSONRPC_ERROR_CODES.INVALID_PARAMS,
    message: 'Invalid DesktopHost parameters'
  })
}

function decode(value: string, size: number) {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== size || bytes.toString('base64') !== value) {
    bytes.fill(0)
    invalid()
  }
  return bytes
}

function guarded(handler: HostControlRequestHandler): HostControlRequestHandler {
  return async (params) => {
    try {
      return await handler(params)
    } catch (error) {
      if (error instanceof HostRequestError) throw error
      throw new HostRequestError({
        rpcCode: JSONRPC_ERROR_CODES.UNAVAILABLE,
        message: 'DesktopHost operation unavailable'
      })
    }
  }
}

async function publish(path: string, bytes: Buffer, exclusive = false) {
  const temp = path + '.' + randomUUID()
  await writeFile(temp, bytes, { mode: 0o600, flag: 'wx', flush: true })
  try {
    if (exclusive) {
      await link(temp, path).catch((error) => {
        if (error.code !== 'EEXIST') throw error
      })
    } else {
      await rename(temp, path)
    }
  } finally {
    await unlink(temp).catch(() => {})
  }
}

async function masterKey(dir: string, options: HostOptions, create: boolean) {
  if (!options.packaged && options.devCustody) {
    return createHash('sha256').update(dir).digest()
  }
  const storage = options.safeStorage
  if (!storage.isEncryptionAvailable() || !(await storage.isAsyncEncryptionAvailable()))
    throw new Error('Keychain unavailable')
  if (
    process.platform === 'linux' &&
    !['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(
      storage.getSelectedStorageBackend?.() ?? ''
    )
  )
    throw new Error('Unsupported keychain')

  const path = join(dir, 'master.safe-storage')
  let encrypted: Buffer
  try {
    encrypted = await readFile(path)
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!(await readdir(dir)).some((name) => name.endsWith('.sealed'))) {
      const fresh = randomBytes(32)
      try {
        await publish(
          path,
          await storage.encryptStringAsync('desktop-host-v1:' + fresh.toString('hex')),
          true
        )
      } finally {
        fresh.fill(0)
      }
    }
    encrypted = await readFile(path)
  }
  const { result } = await storage.decryptStringAsync(encrypted)
  const hex = /^desktop-host-v1:([0-9a-f]{64})$/.exec(result)?.[1]
  if (!hex) throw new Error('Invalid host master')
  return Buffer.from(hex, 'hex')
}

function serverId(selfhostOrigin?: string) {
  if (!selfhostOrigin) return 'lody-cloud'
  const { host, origin } = new URL(selfhostOrigin)
  const slug = host
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 32)
    .replace(/-$/, '')
  return slug + '-' + createHash('sha256').update(origin).digest('hex').slice(0, 12)
}

/**
 * Main-only reverse RPCs. Rust binds the DEK context, while the KEK authenticates
 * both wire scope fields. An omitted blob loads the last sealed value for that slot.
 * Only Main's configured server can receive a Better Auth bearer.
 */
export function createHostRequestHandlers(
  options: HostOptions
): Record<string, HostControlRequestHandler> {
  const dir = hostStorageDir(options)
  const expectedServerId = serverId(options.selfhostOrigin)
  const expectedAuthSiteOrigin =
    normalizeOrigin(options.authSiteOrigin) ?? normalizeOrigin(options.selfhostOrigin)
  const expectedControlOrigin = normalizeOrigin(options.controlApiOrigin) ?? expectedAuthSiteOrigin
  const inFlightDaemonCreds = new Map<string, Promise<Record<string, unknown>>>()
  const binding = (p: { namespace: string; keyId: string }) =>
    Buffer.from(JSON.stringify(['lody/desktop-host/kek/v1', p.namespace, p.keyId]))
  const slot = (aad: Buffer) =>
    join(dir, createHash('sha256').update(aad).digest('hex') + '.sealed')

  return {
    'host/kek-wrap': guarded(async (params) => {
      const p = wrap.safeParse(params).data ?? invalid()
      const aad = binding(p)
      const plaintext = decode(p.plaintextKekB64, 32)
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const key = await masterKey(dir, options, true)
        try {
          const nonce = randomBytes(12)
          const cipher = createCipheriv('aes-256-gcm', key, nonce)
          cipher.setAAD(aad)
          const blob = Buffer.concat([
            nonce,
            cipher.update(plaintext),
            cipher.final(),
            cipher.getAuthTag()
          ])
          await publish(slot(aad), blob)
          return { keyId: p.keyId, wrappedKekB64: blob.toString('base64') }
        } finally {
          key.fill(0)
        }
      } finally {
        plaintext.fill(0)
      }
    }),
    'host/kek-unwrap': guarded(async (params) => {
      const p = unwrap.safeParse(params).data ?? invalid()
      const aad = binding(p)
      const blob =
        p.wrappedKekB64 === undefined
          ? await readFile(slot(aad)).catch((error) => {
              if (error.code !== 'ENOENT') throw error
              throw new HostRequestError({
                rpcCode: JSONRPC_ERROR_CODES.UNAVAILABLE,
                message: 'No stored KEK',
                data: { code: 'not_found' }
              })
            })
          : decode(p.wrappedKekB64, 60)
      if (blob.length !== 60) invalid()
      const key = await masterKey(dir, options, false)
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
        decipher.setAAD(aad)
        decipher.setAuthTag(blob.subarray(44))
        const plaintext = decipher.update(blob.subarray(12, 44))
        try {
          decipher.final()
          return { plaintextKekB64: plaintext.toString('base64') }
        } finally {
          plaintext.fill(0)
        }
      } finally {
        key.fill(0)
      }
    }),
    'host/auth-token': guarded(async (params) => {
      const p = auth.safeParse(params).data ?? invalid()
      const source = options.authService
      if (!source?.getSessionToken || p.serverId !== expectedServerId) return {}

      const credentialKind = p.credentialKind ?? 'session'
      if (credentialKind === 'cli_api_key') {
        const requested = normalizeOrigin(p.targetOrigin)
        if (!expectedAuthSiteOrigin || !requested || requested !== expectedAuthSiteOrigin) {
          return {}
        }
      } else if (expectedAuthSiteOrigin) {
        if (p.targetOrigin !== undefined) {
          const requested = normalizeOrigin(p.targetOrigin)
          if (
            !requested ||
            (requested !== expectedAuthSiteOrigin && requested !== expectedControlOrigin)
          ) {
            return {}
          }
        } else if (options.authSiteOrigin) {
          return {}
        }
      } else if (p.targetOrigin !== undefined) {
        return {}
      }

      const before = source.getCachedSessionIdentity()
      const token = await source.getSessionToken()
      const after = source.getCachedSessionIdentity()
      if (
        !token ||
        !after.userId ||
        before.generation !== after.generation ||
        (before.userId && before.userId !== after.userId)
      )
        return {}

      if (credentialKind !== 'cli_api_key') {
        return { token }
      }

      const authSiteOrigin = expectedAuthSiteOrigin!
      const userId = after.userId
      const aad = daemonCredentialBinding(expectedServerId, authSiteOrigin, userId)
      const dedupeKey = `${expectedServerId}\0${authSiteOrigin}\0${userId}\0${p.forceRefresh ? 'refresh' : 'cached'}`
      const existingInFlight = inFlightDaemonCreds.get(dedupeKey)
      if (existingInFlight) return await existingInFlight

      const work = (async (): Promise<Record<string, unknown>> => {
        const cached = await readSealedDaemonCredential(dir, options, aad)
        if (
          !p.forceRefresh &&
          cached &&
          cached.userId === userId &&
          cached.serverId === expectedServerId &&
          cached.authSiteOrigin === authSiteOrigin
        ) {
          return { token: cached.apiKey, userId }
        }
        const fetchImpl = await resolveDefaultFetch(options)
        if (p.forceRefresh && cached?.apiKeyId) {
          await revokeCliApiKeyBestEffort(fetchImpl, authSiteOrigin, token, cached.apiKeyId)
        }
        const minted = await mintCliApiKey(fetchImpl, authSiteOrigin, token)
        if (!minted || !minted.apiKey) return {}
        const postMint = source.getCachedSessionIdentity()
        if (postMint.generation !== before.generation || postMint.userId !== userId) {
          if (minted.apiKeyId) {
            await revokeCliApiKeyBestEffort(fetchImpl, authSiteOrigin, token, minted.apiKeyId)
          }
          return {}
        }
        await writeSealedDaemonCredential(dir, options, aad, {
          userId,
          serverId: expectedServerId,
          authSiteOrigin,
          apiKey: minted.apiKey,
          ...(minted.apiKeyId ? { apiKeyId: minted.apiKeyId } : {})
        })
        return { token: minted.apiKey, userId }
      })()

      inFlightDaemonCreds.set(dedupeKey, work)
      try {
        return await work
      } finally {
        if (inFlightDaemonCreds.get(dedupeKey) === work) {
          inFlightDaemonCreds.delete(dedupeKey)
        }
      }
    })
  }
}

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
}

const scope = { namespace: z.string().min(1), keyId: z.string().min(1) }
const wrap = z.strictObject({ ...scope, plaintextKekB64: z.string().length(44) })
const unwrap = z.strictObject({ ...scope, wrappedKekB64: z.string().length(80).optional() })
const auth = z.strictObject({ serverId: z.string().min(1), forceRefresh: z.boolean().optional() })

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
  const dev = !options.packaged && options.devCustody
  const dir = join(options.dataDir, dev ? 'desktop-host-e2e-v1' : 'desktop-host-v1')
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
      if (!source?.getSessionToken || p.serverId !== serverId(options.selfhostOrigin)) return {}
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
      return { token }
    })
  }
}

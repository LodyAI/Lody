import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { copyFileSync, renameSync } from 'node:fs'
import { classifySafeStorageFailure } from './safe-storage-classification'

// The desktop auth store (`userData/config.json`) only caches Better Auth
// credentials; the durable identity lives on the server. A value in it that can
// never be read again must not block sign-in, so it is backed up and dropped.

export type AuthStorageBackend = {
  readonly path: string
  get: (key: string) => unknown
  set: (key: string, value: unknown) => void
  delete: (key: string) => void
}

export type AuthStorageCipher = {
  isReady: () => boolean
  isEncryptionAvailable: () => boolean
  decryptString: (encrypted: Buffer) => string
}

export type AuthStorageRecovery = {
  key: string
  backupPath: string | null
  error: unknown
}

type Dependencies = {
  // Values written by @better-auth/electron through safeStorage (base64 ciphertext).
  encryptedKeys: readonly string[]
  cipher: AuthStorageCipher
  backup: (path: string) => string | null
  onRecovered: (recovery: AuthStorageRecovery) => void
}

export type AuthStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: unknown) => void
}

export function createRecoveringAuthStorage(
  backend: AuthStorageBackend,
  { encryptedKeys, cipher, backup, onRecovered }: Dependencies
): AuthStorage {
  const verified = new Map<string, string>()
  return {
    getItem: (key) => {
      const value = backend.get(key)
      if (typeof value !== 'string') return null
      if (!encryptedKeys.includes(key) || verified.get(key) === value) return value
      // Before app readiness or without an OS keychain, a failed decrypt says
      // nothing about the ciphertext; it may become readable again later.
      if (!cipher.isReady() || !cipher.isEncryptionAvailable()) return value
      try {
        cipher.decryptString(Buffer.from(value, 'base64'))
        verified.set(key, value)
        return value
      } catch (error) {
        // A temporarily locked OS keychain or user-denied prompt must not destroy
        // stored credentials; only definite ciphertext corruption drops the entry.
        if (
          classifySafeStorageFailure({
            error,
            available: () => cipher.isEncryptionAvailable(),
            value
          }) !== 'corrupt'
        )
          return null
        const backupPath = backup(backend.path)
        backend.delete(key)
        verified.delete(key)
        onRecovered({ key, backupPath, error })
        return null
      }
    },
    setItem: (key, value) => {
      verified.delete(key)
      backend.set(key, value)
    }
  }
}

// Opens the store; an unparsable file is moved aside instead of aborting startup.
export function openAuthStorageBackend<T>(
  open: () => T,
  { path, backup }: { path: string; backup: (path: string, move: boolean) => string | null }
): { store: T; backupPath: string | null; error: unknown } {
  try {
    return { store: open(), backupPath: null, error: null }
  } catch (error) {
    const backupPath = backup(path, true)
    return { store: open(), backupPath, error }
  }
}

// Keeps the unreadable original next to the store for support diagnosis.
export function backupAuthStorageFile(path: string, move = false, now = new Date()): string | null {
  const backupPath = `${path}.unreadable-${now.toISOString().replace(/[:.]/g, '-')}.bak`
  try {
    if (move) renameSync(path, backupPath)
    else copyFileSync(path, backupPath)
    return backupPath
  } catch (error) {
    console.warn(`[Auth] Failed to back up ${path}`, error)
    return null
  }
}

// E2EE local-directory selection only. This is never a cloud credential or a
// ledger permission, and deliberately has no clock-based expiry.
const OFFLINE_IDENTITY_KEY = 'lody-e2ee.offline-identity'
export type OfflineAuthIdentityStore = Pick<AuthStorageBackend, 'get' | 'set' | 'delete'>
export function makeOfflineAuthIdentityCache(store: OfflineAuthIdentityStore) {
  const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
  const rawToken = (token: string) =>
    token.includes('.') ? token.slice(0, token.lastIndexOf('.')) : token
  return {
    remember(token: string, userId: string): void {
      if (!token || !userId) return
      store.set(OFFLINE_IDENTITY_KEY, { tokenHash: tokenHash(rawToken(token)), userId })
    },
    read(token: string | null): string | null {
      if (!token) return null
      const value = store.get(OFFLINE_IDENTITY_KEY)
      if (typeof value !== 'object' || value === null) return null
      const record = value as { tokenHash?: unknown; userId?: unknown }
      const matches =
        record.tokenHash === tokenHash(rawToken(token)) || record.tokenHash === tokenHash(token)
      return matches && typeof record.userId === 'string' && record.userId.length > 0
        ? record.userId
        : null
    },
    clear(): void {
      store.delete(OFFLINE_IDENTITY_KEY)
    }
  }
}

const CROSS_DOMAIN_COOKIE_KEY = 'better-auth_cookie'

export function readStoredCrossDomainCookieHeader(
  storage: Pick<AuthStorage, 'getItem'>,
  cookieKey = CROSS_DOMAIN_COOKIE_KEY,
  nowMs = Date.now()
): string | null {
  const raw = storage.getItem(cookieKey)
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const pairs: string[] = []
  for (const [name, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    const { value, expires } = entry as { value?: unknown; expires?: unknown }
    if (typeof value !== 'string' || value.length === 0) continue
    if (typeof expires === 'string') {
      const expiresAt = Date.parse(expires)
      if (!Number.isNaN(expiresAt) && expiresAt < nowMs) continue
    }
    pairs.push(`${name}=${value}`)
  }
  return pairs.length > 0 ? pairs.join('; ') : null
}

export function mergeAuthCookieHeaders(
  primary: string | null | undefined,
  fallback: string | null | undefined
): string {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const header of [primary, fallback]) {
    if (typeof header !== 'string' || header.trim().length === 0) continue
    for (const rawSegment of header.split(';')) {
      const segment = rawSegment.trim()
      const eq = segment.indexOf('=')
      if (eq <= 0) continue
      const name = segment.slice(0, eq).trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      merged.push(segment)
    }
  }
  return merged.join('; ')
}

export function wrapAuthClientCookieFallback<T extends object>(
  client: T,
  storage: Pick<AuthStorage, 'getItem'>
): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'getCookie') {
        return () => {
          const baseGetCookie = (target as { getCookie?: () => string }).getCookie
          const primary = typeof baseGetCookie === 'function' ? baseGetCookie() : ''
          return mergeAuthCookieHeaders(primary, readStoredCrossDomainCookieHeader(storage))
        }
      }
      return Reflect.get(target, prop, receiver)
    }
  })
}

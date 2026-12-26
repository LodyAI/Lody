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

export const ELECTRON_AUTH_COOKIE_KEY = 'better-auth.cookie'
export const LEGACY_CROSS_DOMAIN_COOKIE_KEY = 'better-auth_cookie'
export const LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY = 'better-auth_session_data'

export type AuthStorageEncryptCipher = AuthStorageCipher & {
  encryptString: (plainText: string) => Buffer
}

export type AuthStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: unknown) => void
}

type CookieJarEntry = { value?: unknown; expires?: unknown }
type CookieJar = Record<string, CookieJarEntry>
type ActiveSessionEntry = { key: string; value: string; expiresMs: number | null }

function decodeLegacyCookieValue(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function decodeLegacyCookieJar(jar: CookieJar): CookieJar {
  const decoded: CookieJar = {}
  for (const [entryKey, entryValue] of Object.entries(jar)) {
    decoded[entryKey] =
      entryValue && typeof entryValue.value === 'string'
        ? { ...entryValue, value: decodeLegacyCookieValue(entryValue.value) }
        : entryValue
  }
  return decoded
}

function parseCookieJar(raw: string): CookieJar | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as CookieJar
  } catch {
    return null
  }
}

function parseExpiryMs(expires: unknown): number | null {
  if (typeof expires !== 'string' || expires.length === 0) return null
  const ms = Date.parse(expires)
  return Number.isFinite(ms) ? ms : null
}

function isActiveCookieEntry(
  entry: CookieJarEntry | undefined,
  nowMs: number
): entry is { value: string; expires?: unknown } {
  if (!entry || typeof entry.value !== 'string' || entry.value.length === 0) return false
  const expiresMs = parseExpiryMs(entry.expires)
  return expiresMs === null || expiresMs > nowMs
}

function findActiveSessionEntry(jar: CookieJar, nowMs: number): ActiveSessionEntry | null {
  let fallback: ActiveSessionEntry | null = null
  for (const [key, entry] of Object.entries(jar)) {
    if (!key.includes('session_token') || !isActiveCookieEntry(entry, nowMs)) continue
    const candidate: ActiveSessionEntry = {
      key,
      value: entry.value,
      expiresMs: parseExpiryMs(entry.expires)
    }
    if (key.startsWith('__Secure-')) return candidate
    fallback ??= candidate
  }
  return fallback
}

function isSessionCookieKey(key: string): boolean {
  return key.includes('session_token') || key.includes('session_data')
}

export function createElectronAuthStorageWithLegacyMigration(
  inner: AuthStorage,
  backend: Pick<AuthStorageBackend, 'get' | 'set' | 'delete'>,
  {
    cipher,
    matchesOfflineIdentity,
    now = Date.now
  }: {
    cipher: AuthStorageEncryptCipher
    matchesOfflineIdentity?: (token: string) => boolean
    now?: () => number
  }
): AuthStorage {
  const clearLegacyKeys = () => {
    backend.delete(LEGACY_CROSS_DOMAIN_COOKIE_KEY)
    backend.delete(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY)
  }

  return {
    getItem: (key) => {
      if (key !== ELECTRON_AUTH_COOKIE_KEY) return inner.getItem(key)
      const legacyRaw = backend.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY)
      if (typeof legacyRaw !== 'string') return inner.getItem(key)
      if (!cipher.isReady() || !cipher.isEncryptionAvailable()) return inner.getItem(key)

      const currentEncrypted = inner.getItem(key)
      // Temporarily locked keychain: leave both entries untouched until readable.
      if (currentEncrypted === null && typeof backend.get(key) === 'string') return null

      const nowMs = now()
      const parsedLegacyJar = parseCookieJar(legacyRaw)
      const legacyJar = parsedLegacyJar ? decodeLegacyCookieJar(parsedLegacyJar) : null
      const legacySession = legacyJar ? findActiveSessionEntry(legacyJar, nowMs) : null
      if (!legacyJar || !legacySession) {
        clearLegacyKeys()
        return currentEncrypted
      }

      let currentJar: CookieJar | null = null
      let currentSession: ActiveSessionEntry | null = null
      if (currentEncrypted !== null) {
        let decrypted: string
        try {
          decrypted = cipher.decryptString(Buffer.from(currentEncrypted, 'base64'))
        } catch {
          return null
        }
        currentJar = parseCookieJar(decrypted)
        currentSession = currentJar ? findActiveSessionEntry(currentJar, nowMs) : null
      }

      let adoptLegacy: boolean
      if (!currentSession) {
        adoptLegacy = true
      } else if (currentSession.value === legacySession.value) {
        adoptLegacy = false
      } else {
        const legacyMatches = matchesOfflineIdentity?.(legacySession.value) ?? false
        const currentMatches = matchesOfflineIdentity?.(currentSession.value) ?? false
        if (legacyMatches && !currentMatches) {
          adoptLegacy = true
        } else if (currentMatches && !legacyMatches) {
          adoptLegacy = false
        } else {
          adoptLegacy =
            legacySession.expiresMs !== null &&
            (currentSession.expiresMs === null ||
              legacySession.expiresMs > currentSession.expiresMs)
        }
      }

      if (!adoptLegacy) {
        clearLegacyKeys()
        return currentEncrypted
      }

      const mergedJar: CookieJar = {}
      if (currentJar) {
        for (const [entryKey, entryValue] of Object.entries(currentJar)) {
          if (!isSessionCookieKey(entryKey)) {
            mergedJar[entryKey] = entryValue
          }
        }
      }
      for (const [entryKey, entryValue] of Object.entries(legacyJar)) {
        if (isActiveCookieEntry(entryValue, nowMs)) {
          mergedJar[entryKey] = entryValue
        }
      }

      let encrypted: string
      try {
        encrypted = cipher.encryptString(JSON.stringify(mergedJar)).toString('base64')
      } catch {
        return currentEncrypted
      }

      inner.setItem(key, encrypted)
      clearLegacyKeys()
      return encrypted
    },
    setItem: (key, value) => {
      inner.setItem(key, value)
      if (key === ELECTRON_AUTH_COOKIE_KEY) {
        clearLegacyKeys()
      }
    }
  }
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
    /** Whether someone signed in on this computer and has not signed out. */
    exists(): boolean {
      return store.get(OFFLINE_IDENTITY_KEY) != null
    },
    clear(): void {
      store.delete(OFFLINE_IDENTITY_KEY)
    }
  }
}

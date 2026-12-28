import { createAuthClient } from 'better-auth/client'
import { electronClient } from '@better-auth/electron/client'
import { organizationClient } from 'better-auth/client/plugins'
import { convexClient } from '@convex-dev/better-auth/client/plugins'
import { app, net, safeStorage, session, type Session } from 'electron'
import Conf from 'conf'
import { Buffer } from 'node:buffer'
import { join, resolve } from 'node:path'
import {
  ELECTRON_AUTH_COOKIE_KEY,
  LEGACY_CROSS_DOMAIN_COOKIE_KEY,
  LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY,
  backupAuthStorageFile,
  createElectronAuthStorageWithLegacyMigration,
  createRecoveringAuthStorage,
  openAuthStorageBackend,
  makeOfflineAuthIdentityCache
} from './auth-storage'
import { isLocalPlatform, desktopInstallationProfile, mainPlatformKind } from './platform'
import { resolveSelfhost, selfhostVerifier } from './e2e-selfhost'
import { readFileSync } from 'node:fs'
import { createDesktopAuthFetch } from './auth-fetch'

const DEV_PLAINTEXT_AUTH_STORAGE_ENV = 'LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE'
const DEV_USER_DATA_DIR_ENV = 'LODY_ELECTRON_USER_DATA_DIR'
const DEV_PLAINTEXT_AUTH_STORAGE_PREFIX = 'lody-dev-plaintext-safe-storage-v1:'

function readNonEmptyEnv(name: string): string | null {
  const value = process.env[name]?.trim()
  return value && value.length > 0 ? value : null
}

function applyDevUserDataDirIfRequested(): void {
  const userDataDir = readNonEmptyEnv(DEV_USER_DATA_DIR_ENV)
  if (!userDataDir) {
    return
  }

  if (app.isPackaged) {
    console.warn(
      `[Auth] Ignoring ${DEV_USER_DATA_DIR_ENV} because custom userData is only allowed in dev builds.`
    )
    return
  }

  const resolvedUserDataDir = resolve(userDataDir)
  app.setPath('userData', resolvedUserDataDir)
  console.warn(`[Auth] ${DEV_USER_DATA_DIR_ENV}: using ${resolvedUserDataDir}`)
}

function enableDevPlaintextAuthStorageIfRequested(): void {
  if (process.env[DEV_PLAINTEXT_AUTH_STORAGE_ENV] !== '1') {
    return
  }

  if (app.isPackaged) {
    console.warn(
      `[Auth] Ignoring ${DEV_PLAINTEXT_AUTH_STORAGE_ENV}=1 because plaintext auth storage is only allowed in dev builds.`
    )
    return
  }

  try {
    Object.defineProperties(safeStorage, {
      decryptString: {
        configurable: true,
        value: (encrypted: Buffer) => {
          const text = encrypted.toString('utf8')
          return text.startsWith(DEV_PLAINTEXT_AUTH_STORAGE_PREFIX)
            ? text.slice(DEV_PLAINTEXT_AUTH_STORAGE_PREFIX.length)
            : ''
        }
      },
      encryptString: {
        configurable: true,
        value: (plainText: string) =>
          Buffer.from(`${DEV_PLAINTEXT_AUTH_STORAGE_PREFIX}${plainText}`, 'utf8')
      },
      isEncryptionAvailable: {
        configurable: true,
        value: () => true
      }
    })
    console.warn(
      `[Auth] ${DEV_PLAINTEXT_AUTH_STORAGE_ENV}=1: using dev-only plaintext auth storage.`
    )
  } catch (error) {
    console.warn(`[Auth] Failed to enable dev plaintext auth storage`, error)
  }
}

applyDevUserDataDirIfRequested()
enableDevPlaintextAuthStorageIfRequested()

function normalizeConvexSiteUrl(url: string): string {
  if (!url) return url
  try {
    const parsed = new URL(url)
    if (parsed.hostname.endsWith('.convex.cloud')) {
      parsed.hostname = parsed.hostname.replace(/\.convex\.cloud$/, '.convex.site')
    }
    parsed.pathname = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return url.replace(/\/$/, '')
  }
}

const rawAuthBaseURL =
  import.meta.env.VITE_CONVEX_SITE_URL || import.meta.env.VITE_CONVEX_DEPLOY_URL
// Local platform builds ship without cloud env and the renderer never
// authenticates: keep the auth client constructible against an inert loopback
// base URL so the main process can boot. Cloud builds still require the env.
export const authBaseURL = rawAuthBaseURL
  ? normalizeConvexSiteUrl(rawAuthBaseURL)
  : isLocalPlatform()
    ? 'http://127.0.0.1:0'
    : ''
if (!authBaseURL) {
  throw new Error(
    'VITE_CONVEX_SITE_URL (or VITE_CONVEX_DEPLOY_URL) is required for Electron auth client'
  )
}
const normalizedConfModule = Conf as typeof Conf | { default?: typeof Conf }
const ConfConstructor =
  typeof normalizedConfModule === 'function' ? normalizedConfModule : normalizedConfModule.default
if (typeof ConfConstructor !== 'function') {
  throw new TypeError('Unable to initialize auth storage: invalid Conf module export shape.')
}

// Same file as @better-auth/electron's storage(): `userData/config.json`.
const authStoragePath = join(app.getPath('userData'), 'config.json')
const opened = openAuthStorageBackend(
  () =>
    new ConfConstructor<Record<string, unknown>>({
      cwd: app.getPath('userData'),
      projectName: app.getName(),
      projectVersion: app.getVersion()
    }),
  { path: authStoragePath, backup: backupAuthStorageFile }
)
if (opened.error) {
  console.warn(
    `[Auth] ${authStoragePath} was unreadable and was moved to ${opened.backupPath ?? '(backup failed)'}; sign in again.`,
    opened.error
  )
}
const confStore = opened.store

export const offlineAuthIdentity = makeOfflineAuthIdentityCache({
  get: (key) => confStore.get(key, null),
  set: (key, value) => confStore.set(key, value),
  delete: (key) => confStore.delete(key)
})

const authStorageBackend = {
  path: authStoragePath,
  get: (key: string) => confStore.get(key, null),
  set: (key: string, value: unknown) => confStore.set(key, value),
  delete: (key: string) => confStore.delete(key)
}

const authStorageCipher = {
  isReady: () => app.isReady(),
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
  encryptString: (plainText: string) => safeStorage.encryptString(plainText)
}

const recoveringAuthStorage = createRecoveringAuthStorage(authStorageBackend, {
  encryptedKeys: [ELECTRON_AUTH_COOKIE_KEY, 'better-auth.local_cache'],
  cipher: authStorageCipher,
  backup: (path) => backupAuthStorageFile(path),
  onRecovered: ({ key, backupPath, error }) => {
    console.warn(
      `[Auth] Dropped undecryptable ${key} from ${authStoragePath} (backup: ${backupPath ?? 'failed'}); sign in again.`,
      error
    )
  }
})

const authStorage = createElectronAuthStorageWithLegacyMigration(
  recoveringAuthStorage,
  authStorageBackend,
  {
    cipher: authStorageCipher,
    matchesOfflineIdentity: (token) => offlineAuthIdentity.read(token) !== null
  }
)

// Electron replaces the Better Auth plugin's native Origin with "null" on
// Chromium POST. Give the unpackaged loopback login its own main-only session.
// Never change requests made by a renderer or a hosted authentication service.
let selfhostLogin: Session | undefined
function fetchDesktopAuth(input: string | Request, init?: RequestInit): Promise<Response> {
  const local = resolveSelfhost(mainPlatformKind, app.isPackaged, process.env)
  const url = typeof input === 'string' ? input : input.url
  if (
    !local ||
    url !== local.VITE_CONVEX_SITE_URL + '/api/auth/sign-in/email' ||
    init?.method?.toUpperCase() !== 'POST'
  ) {
    return net.fetch(input, init)
  }
  if (!selfhostLogin) {
    const ses = session.fromPartition('selfhost-email-login')
    const ca = process.env.LODY_E2E_CA_CERT
    if (ca) ses.setCertificateVerifyProc(selfhostVerifier(local, readFileSync(ca, 'utf8')))
    ses.webRequest.onBeforeSendHeaders({ urls: [url] }, (details, callback) => {
      if (details.url !== url || details.method !== 'POST' || details.webContentsId != null) {
        callback({ cancel: true })
        return
      }
      const headers = details.requestHeaders
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'origin') delete headers[key]
      }
      headers.Origin = desktopInstallationProfile.desktopProtocol + ':/'
      callback({ requestHeaders: headers })
    })
    selfhostLogin = ses
  }
  return selfhostLogin.fetch(input, { ...init, mode: 'no-cors', redirect: 'error' })
}

export const authClient = createAuthClient({
  baseURL: authBaseURL,
  fetchOptions: {
    customFetchImpl: createDesktopAuthFetch({
      whenReady: () => app.whenReady(),
      fetch: fetchDesktopAuth
    }),
    plugins: [
      {
        id: 'lody-legacy-auth-cleanup',
        name: 'Lody legacy auth cleanup',
        init(url, options) {
          if (url.endsWith('/sign-out')) {
            confStore.delete(LEGACY_CROSS_DOMAIN_COOKIE_KEY)
            confStore.delete(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY)
          }
          return { url, options }
        }
      }
    ]
  },
  plugins: [
    organizationClient(),
    convexClient(),
    electronClient({
      signInURL: `${import.meta.env.VITE_SITE_URL || 'https://lody.ai'}/login`,
      protocol: {
        scheme: desktopInstallationProfile.desktopProtocol
      },
      storage: authStorage
    })
  ]
})

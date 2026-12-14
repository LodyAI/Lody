import { constants as fsConstants } from 'node:fs'
import { access, copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { BrowserWindow, CookiesSetDetails, Session } from 'electron'
import { parseBrowserAddress } from '@lody/shared/browser-url'
import type {
  ElectronPublicBrowserExternalProfile,
  ElectronPublicBrowserExternalSourceKind,
  ElectronPublicBrowserImportCookiesResult,
  ElectronPublicBrowserListProfilesResult
} from '@lody/shared/electron-ipc'
import { runCommandTextLegacy } from '@lody/shared/node/process'
import { formatUnknownError } from '../utils'
import {
  buildDomainSqlPatterns,
  chromeMicrosToUnixSeconds,
  decryptMacChromiumCookieValue,
  deriveMacChromiumAesKey,
  extractRegistrableDomain,
  hostMatchesTargetDomain,
  mapChromiumSameSite,
  mapFirefoxSameSite,
  parseChromiumLocalStateProfiles,
  parseFirefoxProfilesIni,
  toElectronCookieSetDetails,
  type RawImportedCookie
} from './browser-cookie-import-core'

const nodeRequire = createRequire(import.meta.url)

type SqliteStatement = {
  all: (...params: unknown[]) => unknown[]
  get: (...params: unknown[]) => unknown
}

type SqliteDatabase = {
  prepare: (sql: string) => SqliteStatement
  close: () => void
}

type SqliteDatabaseConstructor = new (
  filename: string,
  options?: { readonly?: boolean; fileMustExist?: boolean }
) => SqliteDatabase

type MacChromiumBrowserSpec = {
  readonly source: Exclude<ElectronPublicBrowserExternalSourceKind, 'firefox'>
  readonly browserName: string
  readonly relativeUserDataDir: string
  readonly keychainService: string
  readonly keychainAccount: string
}

const MAC_CHROMIUM_BROWSERS: readonly MacChromiumBrowserSpec[] = [
  {
    source: 'chrome',
    browserName: 'Google Chrome',
    relativeUserDataDir: path.join('Library', 'Application Support', 'Google', 'Chrome'),
    keychainService: 'Chrome Safe Storage',
    keychainAccount: 'Chrome'
  },
  {
    source: 'arc',
    browserName: 'Arc',
    relativeUserDataDir: path.join('Library', 'Application Support', 'Arc', 'User Data'),
    keychainService: 'Arc Safe Storage',
    keychainAccount: 'Arc'
  },
  {
    source: 'edge',
    browserName: 'Microsoft Edge',
    relativeUserDataDir: path.join('Library', 'Application Support', 'Microsoft Edge'),
    keychainService: 'Microsoft Edge Safe Storage',
    keychainAccount: 'Microsoft Edge'
  },
  {
    source: 'brave',
    browserName: 'Brave',
    relativeUserDataDir: path.join(
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser'
    ),
    keychainService: 'Brave Safe Storage',
    keychainAccount: 'Brave'
  },
  {
    source: 'vivaldi',
    browserName: 'Vivaldi',
    relativeUserDataDir: path.join('Library', 'Application Support', 'Vivaldi'),
    keychainService: 'Vivaldi Safe Storage',
    keychainAccount: 'Vivaldi'
  },
  {
    source: 'chrome-beta',
    browserName: 'Google Chrome Beta',
    relativeUserDataDir: path.join('Library', 'Application Support', 'Google', 'Chrome Beta'),
    keychainService: 'Chrome Safe Storage',
    keychainAccount: 'Chrome'
  },
  {
    source: 'chrome-canary',
    browserName: 'Google Chrome Canary',
    relativeUserDataDir: path.join('Library', 'Application Support', 'Google', 'Chrome Canary'),
    keychainService: 'Chrome Safe Storage',
    keychainAccount: 'Chrome'
  }
]

type ResolvedExternalProfile = ElectronPublicBrowserExternalProfile & {
  readonly cookieDbPath: string
  readonly keychainService?: string
  readonly keychainAccount?: string
}

type ChromiumCookieRow = {
  host_key: string
  name: string
  value: string
  encrypted_value: Buffer | Uint8Array | null
  path: string
  expires_utc: number | bigint
  is_secure: number
  is_httponly: number
  samesite: number
}

type FirefoxCookieRow = {
  host: string
  name: string
  value: string
  path: string
  expiry: number
  isSecure: number
  isHttpOnly: number
  sameSite: number
}

type CookieTargetSession = {
  cookies: {
    set: (details: CookiesSetDetails) => Promise<void>
    flushStore: () => Promise<void>
  }
}

export type BrowserCookieImportServiceOptions = {
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly appDataDir?: string
  readonly localAppDataDir?: string
  readonly readMacKeychainPassword?: (service: string, account: string) => Promise<string>
  readonly openSqlite?: (filePath: string) => SqliteDatabase
  readonly nowUnixSeconds?: () => number
}

class KeychainAccessDeniedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KeychainAccessDeniedError'
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

function isSafeRelativeProfileDir(name: string): boolean {
  if (!name || name === '.' || name === '..') return false
  return !name.includes('/') && !name.includes('\\') && !name.includes('\0')
}

function isKeychainDeniedResult(exitCode: number | null, stderr: string): boolean {
  const text = stderr.toLowerCase()
  return (
    exitCode === 128 ||
    exitCode === 36 ||
    text.includes('user interaction is not allowed') ||
    text.includes('canceled') ||
    text.includes('cancelled') ||
    text.includes('denied') ||
    text.includes('authorization') ||
    text.includes('errsecauthfailed')
  )
}

async function defaultReadMacKeychainPassword(service: string, account: string): Promise<string> {
  const runSecurity = (args: string[]) =>
    runCommandTextLegacy({
      command: '/usr/bin/security',
      args,
      timeout: 30_000,
      maxOutputBytes: 64 * 1024,
      check: 'none'
    })

  const first = await runSecurity(['find-generic-password', '-w', '-s', service, '-a', account])
  if (first.code === 0) return first.stdout.replace(/\r?\n$/, '')
  if (isKeychainDeniedResult(first.code, first.stderr)) {
    throw new KeychainAccessDeniedError(
      'macOS Keychain access was denied. Allow access when prompted, or sign in directly in Lody.'
    )
  }
  if (first.stderr.toLowerCase().includes('could not be found')) {
    const fallback = await runSecurity(['find-generic-password', '-w', '-s', service])
    if (fallback.code === 0) return fallback.stdout.replace(/\r?\n$/, '')
    if (isKeychainDeniedResult(fallback.code, fallback.stderr)) {
      throw new KeychainAccessDeniedError(
        'macOS Keychain access was denied. Allow access when prompted, or sign in directly in Lody.'
      )
    }
    throw new Error(fallback.stderr.trim() || `security exited with code ${fallback.code}`)
  }
  throw new Error(first.stderr.trim() || `security exited with code ${first.code}`)
}

let cachedSqliteCtor: SqliteDatabaseConstructor | null = null

function defaultOpenSqlite(filePath: string): SqliteDatabase {
  if (!cachedSqliteCtor) {
    cachedSqliteCtor = nodeRequire('better-sqlite3') as SqliteDatabaseConstructor
  }
  return new cachedSqliteCtor(filePath, { readonly: true, fileMustExist: true })
}

async function withSqliteSnapshot<T>(
  sourceDbPath: string,
  openSqlite: (filePath: string) => SqliteDatabase,
  fn: (db: SqliteDatabase) => T
): Promise<T> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lody-cookie-import-'))
  const baseName = path.basename(sourceDbPath)
  const snapshotPath = path.join(tempDir, baseName)
  let db: SqliteDatabase | null = null
  try {
    await copyFile(sourceDbPath, snapshotPath)
    for (const suffix of ['-wal', '-shm']) {
      const sidecarSrc = `${sourceDbPath}${suffix}`
      if (await fileExists(sidecarSrc)) {
        await copyFile(sidecarSrc, `${snapshotPath}${suffix}`).catch(() => {})
      }
    }
    db = openSqlite(snapshotPath)
    return fn(db)
  } finally {
    try {
      db?.close()
    } catch {}
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

export class BrowserCookieImportService {
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private readonly appDataDir: string
  private readonly localAppDataDir: string
  private readonly readMacKeychainPassword: (service: string, account: string) => Promise<string>
  private readonly openSqlite: (filePath: string) => SqliteDatabase
  private readonly nowUnixSeconds: () => number
  private readonly macAesKeyCache = new Map<string, Buffer>()

  constructor(options: BrowserCookieImportServiceOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.homeDir = options.homeDir ?? os.homedir()
    this.appDataDir =
      options.appDataDir ?? process.env.APPDATA ?? path.join(this.homeDir, 'AppData', 'Roaming')
    this.localAppDataDir =
      options.localAppDataDir ??
      process.env.LOCALAPPDATA ??
      path.join(this.homeDir, 'AppData', 'Local')
    this.readMacKeychainPassword = options.readMacKeychainPassword ?? defaultReadMacKeychainPassword
    this.openSqlite = options.openSqlite ?? defaultOpenSqlite
    this.nowUnixSeconds = options.nowUnixSeconds ?? (() => Math.floor(Date.now() / 1000))
  }

  async listProfiles(): Promise<ElectronPublicBrowserListProfilesResult> {
    try {
      const resolved = await this.discoverProfiles()
      const profiles: ElectronPublicBrowserExternalProfile[] = resolved.map((item) => ({
        source: item.source,
        browserName: item.browserName,
        profileId: item.profileId,
        profileName: item.profileName
      }))
      const unsupportedNote = await this.detectUnsupportedNote()
      return {
        ok: true,
        profiles,
        ...(unsupportedNote ? { unsupportedNote } : {})
      }
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) }
    }
  }

  async importCookiesForUrl(input: {
    source: ElectronPublicBrowserExternalSourceKind
    profileId: string
    url: string
    targetSession: CookieTargetSession
    onImported?: () => void
  }): Promise<ElectronPublicBrowserImportCookiesResult> {
    let targetDomain: string
    try {
      const parsedAddress = parseBrowserAddress(input.url)
      if (parsedAddress.engine !== 'public-web') {
        return {
          ok: false,
          code: 'invalid_url',
          error: 'Cookie import is only available for public web pages.'
        }
      }
      targetDomain = extractRegistrableDomain(new URL(parsedAddress.logicalUrl).hostname)
      if (!targetDomain) {
        return {
          ok: false,
          code: 'invalid_url',
          error: 'Could not determine a valid domain for this page.'
        }
      }
    } catch (error) {
      return {
        ok: false,
        code: 'invalid_url',
        error: formatUnknownError(error)
      }
    }

    if (input.source !== 'firefox' && this.platform !== 'darwin') {
      return {
        ok: false,
        code: 'unsupported_platform',
        error:
          this.platform === 'win32'
            ? 'Chrome/Edge on Windows uses App-Bound Encryption and cannot be imported directly. Sign in once here and Lody will save your session.'
            : 'Direct Chromium cookie import is currently supported on macOS. Sign in once here and Lody will save your session.'
      }
    }

    const profiles = await this.discoverProfiles()
    const profile = profiles.find(
      (candidate) => candidate.source === input.source && candidate.profileId === input.profileId
    )
    if (!profile) {
      return {
        ok: false,
        code: 'profile_not_found',
        error: 'The selected browser profile could not be found.'
      }
    }

    let rawCookies: RawImportedCookie[]
    try {
      rawCookies =
        profile.source === 'firefox'
          ? await this.readFirefoxCookies(profile.cookieDbPath, targetDomain)
          : await this.readMacChromiumCookies(profile, targetDomain)
    } catch (error) {
      if (error instanceof KeychainAccessDeniedError) {
        return {
          ok: false,
          code: 'keychain_denied',
          error: error.message
        }
      }
      return {
        ok: false,
        code: 'read_failed',
        error: `Failed to read cookies from ${profile.browserName}: ${formatUnknownError(error)}`
      }
    }

    const nowSec = this.nowUnixSeconds()
    let importedCount = 0
    let skippedCount = 0

    for (const cookie of rawCookies) {
      if (!hostMatchesTargetDomain(cookie.host, targetDomain)) {
        skippedCount += 1
        continue
      }
      const details = toElectronCookieSetDetails(cookie, nowSec)
      if (!details) {
        skippedCount += 1
        continue
      }
      try {
        await input.targetSession.cookies.set(details)
        importedCount += 1
      } catch {
        skippedCount += 1
      }
    }

    if (importedCount > 0) {
      await input.targetSession.cookies.flushStore()
      input.onImported?.()
    }

    return {
      ok: true,
      domain: targetDomain,
      importedCount,
      skippedCount,
      browserName: profile.browserName,
      profileName: profile.profileName
    }
  }

  async importIntoPublicBrowser(input: {
    ownerWindow: BrowserWindow
    browserId: string
    source: ElectronPublicBrowserExternalSourceKind
    profileId: string
    url: string
    getTargetSession: () => Session
    reloadBrowser: (ownerWindow: BrowserWindow, browserId: string) => void
  }): Promise<ElectronPublicBrowserImportCookiesResult> {
    return await this.importCookiesForUrl({
      source: input.source,
      profileId: input.profileId,
      url: input.url,
      targetSession: input.getTargetSession(),
      onImported: () => {
        input.reloadBrowser(input.ownerWindow, input.browserId)
      }
    })
  }

  private async discoverProfiles(): Promise<ResolvedExternalProfile[]> {
    const results: ResolvedExternalProfile[] = []
    if (this.platform === 'darwin') {
      for (const spec of MAC_CHROMIUM_BROWSERS) {
        const discovered = await this.discoverMacChromiumProfiles(spec)
        results.push(...discovered)
      }
    }
    const firefoxProfiles = await this.discoverFirefoxProfiles()
    results.push(...firefoxProfiles)
    return results
  }

  private async discoverMacChromiumProfiles(
    spec: MacChromiumBrowserSpec
  ): Promise<ResolvedExternalProfile[]> {
    const userDataDir = path.join(this.homeDir, spec.relativeUserDataDir)
    if (!(await fileExists(userDataDir))) return []

    const nameById = new Map<string, string>()
    const localStatePath = path.join(userDataDir, 'Local State')
    try {
      const rawLocalState = await readFile(localStatePath, 'utf8')
      for (const entry of parseChromiumLocalStateProfiles(rawLocalState)) {
        if (isSafeRelativeProfileDir(entry.profileId)) {
          nameById.set(entry.profileId, entry.profileName)
        }
      }
    } catch {}

    const candidateDirs = new Set<string>(nameById.keys())
    try {
      const entries = await readdir(userDataDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)) {
          candidateDirs.add(entry.name)
        }
      }
    } catch {
      return []
    }

    const orderedIds = [...candidateDirs].sort((left, right) => {
      if (left === 'Default') return -1
      if (right === 'Default') return 1
      return left.localeCompare(right, undefined, { numeric: true })
    })

    const profiles: ResolvedExternalProfile[] = []
    for (const profileId of orderedIds) {
      if (!isSafeRelativeProfileDir(profileId)) continue
      const cookieDbPath = path.join(userDataDir, profileId, 'Cookies')
      if (!(await fileExists(cookieDbPath))) continue
      profiles.push({
        source: spec.source,
        browserName: spec.browserName,
        profileId,
        profileName: nameById.get(profileId) ?? profileId,
        cookieDbPath,
        keychainService: spec.keychainService,
        keychainAccount: spec.keychainAccount
      })
    }
    return profiles
  }

  private getFirefoxBaseDir(): string {
    if (this.platform === 'darwin') {
      return path.join(this.homeDir, 'Library', 'Application Support', 'Firefox')
    }
    if (this.platform === 'win32') {
      return path.join(this.appDataDir, 'Mozilla', 'Firefox')
    }
    return path.join(this.homeDir, '.mozilla', 'firefox')
  }

  private async discoverFirefoxProfiles(): Promise<ResolvedExternalProfile[]> {
    const baseDir = this.getFirefoxBaseDir()
    if (!(await fileExists(baseDir))) return []

    const profiles: ResolvedExternalProfile[] = []
    const seenPaths = new Set<string>()
    const iniPath = path.join(baseDir, 'profiles.ini')

    try {
      const iniText = await readFile(iniPath, 'utf8')
      const parsed = parseFirefoxProfilesIni(iniText)
      parsed.sort((left, right) => Number(right.isDefault) - Number(left.isDefault))
      for (const entry of parsed) {
        const profileDir = entry.isRelative ? path.resolve(baseDir, entry.path) : entry.path
        const cookieDbPath = path.join(profileDir, 'cookies.sqlite')
        if (seenPaths.has(cookieDbPath)) continue
        if (!(await fileExists(cookieDbPath))) continue
        seenPaths.add(cookieDbPath)
        profiles.push({
          source: 'firefox',
          browserName: 'Firefox',
          profileId: path.basename(profileDir),
          profileName: entry.name,
          cookieDbPath
        })
      }
    } catch {}

    const profilesRoot =
      this.platform === 'darwin' || this.platform === 'win32'
        ? path.join(baseDir, 'Profiles')
        : baseDir
    try {
      const entries = await readdir(profilesRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const cookieDbPath = path.join(profilesRoot, entry.name, 'cookies.sqlite')
        if (seenPaths.has(cookieDbPath)) continue
        if (!(await fileExists(cookieDbPath))) continue
        seenPaths.add(cookieDbPath)
        profiles.push({
          source: 'firefox',
          browserName: 'Firefox',
          profileId: entry.name,
          profileName: entry.name,
          cookieDbPath
        })
      }
    } catch {}

    return profiles
  }

  private async detectUnsupportedNote(): Promise<string | undefined> {
    if (this.platform === 'win32') {
      const winChrome = path.join(this.localAppDataDir, 'Google', 'Chrome', 'User Data')
      const winEdge = path.join(this.localAppDataDir, 'Microsoft', 'Edge', 'User Data')
      if ((await fileExists(winChrome)) || (await fileExists(winEdge))) {
        return 'Chrome and Edge on Windows use App-Bound Encryption and cannot be imported directly. Sign in once here and Lody will save your session.'
      }
    }
    return undefined
  }

  private async getMacChromiumAesKey(service: string, account: string): Promise<Buffer> {
    const cached = this.macAesKeyCache.get(service)
    if (cached) return cached
    const password = await this.readMacKeychainPassword(service, account)
    const key = deriveMacChromiumAesKey(password)
    this.macAesKeyCache.set(service, key)
    return key
  }

  private async readMacChromiumCookies(
    profile: ResolvedExternalProfile,
    targetDomain: string
  ): Promise<RawImportedCookie[]> {
    if (!profile.keychainService || !profile.keychainAccount) {
      throw new Error('Missing Keychain metadata for Chromium profile.')
    }
    const aesKey = await this.getMacChromiumAesKey(profile.keychainService, profile.keychainAccount)
    const patterns = buildDomainSqlPatterns(targetDomain)

    return await withSqliteSnapshot(profile.cookieDbPath, this.openSqlite, (db) => {
      let dbMetaVersion = 0
      try {
        const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version' LIMIT 1").get() as
          | { value?: string | number }
          | undefined
        if (metaRow?.value !== undefined) {
          dbMetaVersion = Number(metaRow.value) || 0
        }
      } catch {}

      const rows = db
        .prepare(
          `SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite
           FROM cookies
           WHERE lower(host_key) = ? OR lower(host_key) = ? OR lower(host_key) LIKE ?`
        )
        .all(patterns.exact, patterns.dotted, patterns.subdomainLike) as ChromiumCookieRow[]

      const results: RawImportedCookie[] = []
      for (const row of rows) {
        const decrypted = decryptMacChromiumCookieValue({
          plainValue: row.value ?? '',
          encryptedValue: row.encrypted_value,
          hostKey: row.host_key,
          aesKey,
          dbMetaVersion
        })
        if (decrypted === null) continue
        results.push({
          host: row.host_key,
          name: row.name,
          value: decrypted,
          path: row.path || '/',
          secure: Boolean(row.is_secure),
          httpOnly: Boolean(row.is_httponly),
          sameSite: mapChromiumSameSite(row.samesite),
          expirationDate: chromeMicrosToUnixSeconds(row.expires_utc)
        })
      }
      return results
    })
  }

  private async readFirefoxCookies(
    cookieDbPath: string,
    targetDomain: string
  ): Promise<RawImportedCookie[]> {
    const patterns = buildDomainSqlPatterns(targetDomain)
    return await withSqliteSnapshot(cookieDbPath, this.openSqlite, (db) => {
      const rows = db
        .prepare(
          `SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite
           FROM moz_cookies
           WHERE lower(host) = ? OR lower(host) = ? OR lower(host) LIKE ?`
        )
        .all(patterns.exact, patterns.dotted, patterns.subdomainLike) as FirefoxCookieRow[]

      return rows.map((row) => ({
        host: row.host,
        name: row.name,
        value: row.value ?? '',
        path: row.path || '/',
        secure: Boolean(row.isSecure),
        httpOnly: Boolean(row.isHttpOnly),
        sameSite: mapFirefoxSameSite(row.sameSite),
        expirationDate:
          typeof row.expiry === 'number' && Number.isFinite(row.expiry) && row.expiry > 0
            ? row.expiry
            : undefined
      }))
    })
  }
}

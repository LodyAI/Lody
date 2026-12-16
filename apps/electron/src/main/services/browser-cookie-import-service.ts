import { constants as fsConstants } from 'node:fs'
import { access, copyFile, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { CookiesSetDetails } from 'electron'
import type {
  ElectronPublicBrowserBlockedExternalBrowser,
  ElectronPublicBrowserExternalProfile,
  ElectronPublicBrowserExternalSourceKind,
  ElectronPublicBrowserImportCookiesResult,
  ElectronPublicBrowserListProfilesResult,
  ElectronPublicBrowserRequestExternalAccessResult
} from '@lody/shared/electron-ipc'
import { runCommandTextLegacy } from '@lody/shared/node/process'
import { formatUnknownError } from '../utils'
import {
  chromeMicrosToUnixSeconds,
  decryptMacChromiumCookieValue,
  deriveMacChromiumAesKey,
  firefoxExpiryToUnixSeconds,
  hostMatchesDomainScope,
  mapCookieSameSiteCode,
  resolveCookieDomainScope,
  toElectronCookieSetDetails,
  type CookieDomainScope,
  type RawImportedCookie
} from './browser-cookie-import-core'
import { parsePublicWebUrl } from './public-browser-state'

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

type MacChromiumSourceKind = Exclude<ElectronPublicBrowserExternalSourceKind, 'firefox'>

type MacChromiumBrowserSpec = {
  readonly source: MacChromiumSourceKind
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
  }
]

type ResolvedMacChromiumProfile = ElectronPublicBrowserExternalProfile & {
  readonly source: MacChromiumSourceKind
  readonly cookieDbPath: string
  readonly keychainService: string
  readonly keychainAccount: string
}

type ResolvedFirefoxProfile = ElectronPublicBrowserExternalProfile & {
  readonly source: 'firefox'
  readonly cookieDbPath: string
}

type ResolvedExternalProfile = ResolvedMacChromiumProfile | ResolvedFirefoxProfile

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
  expiry: number | bigint
  isSecure: number
  isHttpOnly: number
  sameSite: number
}

export type CookieTargetSession = {
  cookies: {
    set: (details: CookiesSetDetails) => Promise<void>
    flushStore: () => Promise<void>
  }
}

export type PathAccessState = 'readable' | 'permission_denied' | 'missing'

export type BrowserCookieImportServiceOptions = {
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly appDataDir?: string
  readonly readMacKeychainPassword?: (service: string, account: string) => Promise<string>
  readonly openSqlite?: (filePath: string) => SqliteDatabase
  readonly nowUnixSeconds?: () => number
  readonly openMacFullDiskAccessSettings?: () => Promise<boolean>
  readonly probePathAccess?: (
    targetPath: string,
    expected: 'dir' | 'file'
  ) => Promise<PathAccessState>
  readonly triggerDirectoryRead?: (dirPath: string) => Promise<void>
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EACCES'
}

async function defaultProbePathAccess(
  targetPath: string,
  expected: 'dir' | 'file'
): Promise<PathAccessState> {
  let info
  try {
    info = await stat(targetPath)
  } catch (error) {
    return isPermissionError(error) ? 'permission_denied' : 'missing'
  }
  if (expected === 'dir' ? !info.isDirectory() : !info.isFile()) return 'missing'
  try {
    await access(targetPath, fsConstants.R_OK)
    return 'readable'
  } catch (error) {
    return isPermissionError(error) ? 'permission_denied' : 'missing'
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  return (await defaultProbePathAccess(targetPath, 'file')) === 'readable'
}

function buildScopeSqlWhere(
  column: 'host_key' | 'host',
  scope: CookieDomainScope
): { sql: string; params: string[] } {
  return scope.matchSubdomains
    ? {
        sql: `(lower(${column}) = ? OR lower(${column}) = ? OR lower(${column}) LIKE ?)`,
        params: [scope.domain, `.${scope.domain}`, `%.${scope.domain}`]
      }
    : {
        sql: `(lower(${column}) = ? OR lower(${column}) = ?)`,
        params: [scope.domain, `.${scope.domain}`]
      }
}

async function defaultReadMacKeychainPassword(service: string, account: string): Promise<string> {
  const result = await runCommandTextLegacy({
    command: '/usr/bin/security',
    args: ['find-generic-password', '-w', '-s', service, '-a', account],
    timeout: 30_000,
    maxOutputBytes: 64 * 1024,
    check: 'none'
  })
  if (result.code === 0) return result.stdout.replace(/\r?\n$/, '')
  if (result.code === 128 || result.code === 36) {
    throw new Error(
      'macOS Keychain access was denied. Allow access when prompted, or sign in directly in Lody.'
    )
  }
  throw new Error(result.stderr.trim() || `Keychain lookup failed (exit ${result.code})`)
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
  const snapshotPath = path.join(tempDir, path.basename(sourceDbPath))
  let db: SqliteDatabase | null = null
  try {
    await copyFile(sourceDbPath, snapshotPath)
    for (const suffix of ['-wal', '-shm']) {
      if (await fileExists(`${sourceDbPath}${suffix}`)) {
        await copyFile(`${sourceDbPath}${suffix}`, `${snapshotPath}${suffix}`).catch(() => {})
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

async function readChromiumProfileNames(userDataDir: string): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  try {
    const parsed = JSON.parse(await readFile(path.join(userDataDir, 'Local State'), 'utf8')) as {
      profile?: { info_cache?: Record<string, { name?: unknown; user_name?: unknown }> }
    }
    for (const [id, info] of Object.entries(parsed?.profile?.info_cache ?? {})) {
      const primary = typeof info?.name === 'string' && info.name.trim() ? info.name.trim() : id
      const email =
        typeof info?.user_name === 'string' && info.user_name.trim() ? info.user_name.trim() : ''
      names.set(id, email && email !== primary ? `${primary} (${email})` : primary)
    }
  } catch {}
  return names
}

function parseFirefoxProfilesIni(
  iniText: string
): { name: string; path: string; isRelative: boolean; isDefault: boolean }[] {
  const profiles: { name: string; path: string; isRelative: boolean; isDefault: boolean }[] = []
  let current: { name?: string; path?: string; isRelative: boolean; isDefault: boolean } | null =
    null
  const flush = () => {
    if (current?.path) {
      profiles.push({
        name: current.name || current.path,
        path: current.path,
        isRelative: current.isRelative,
        isDefault: current.isDefault
      })
    }
    current = null
  }
  for (const rawLine of iniText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('[') && line.endsWith(']')) {
      flush()
      if (/^Profile\d+$/i.test(line.slice(1, -1))) {
        current = { isRelative: true, isDefault: false }
      }
      continue
    }
    if (!current) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key === 'Name') current.name = val
    else if (key === 'Path') current.path = val
    else if (key === 'IsRelative') current.isRelative = val !== '0'
    else if (key === 'Default') current.isDefault = val === '1'
  }
  flush()
  return profiles
}

export class BrowserCookieImportService {
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private readonly appDataDir: string
  private readonly readMacKeychainPassword: (service: string, account: string) => Promise<string>
  private readonly openSqlite: (filePath: string) => SqliteDatabase
  private readonly nowUnixSeconds: () => number
  private readonly openMacFullDiskAccessSettings: (() => Promise<boolean>) | null
  private readonly probePathAccess: (
    targetPath: string,
    expected: 'dir' | 'file'
  ) => Promise<PathAccessState>
  private readonly triggerDirectoryRead: (dirPath: string) => Promise<void>
  private readonly macAesKeyCache = new Map<string, Buffer>()

  constructor(options: BrowserCookieImportServiceOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.homeDir = options.homeDir ?? os.homedir()
    this.appDataDir =
      options.appDataDir ?? process.env.APPDATA ?? path.join(this.homeDir, 'AppData', 'Roaming')
    this.readMacKeychainPassword = options.readMacKeychainPassword ?? defaultReadMacKeychainPassword
    this.openSqlite = options.openSqlite ?? defaultOpenSqlite
    this.nowUnixSeconds = options.nowUnixSeconds ?? (() => Math.floor(Date.now() / 1000))
    this.openMacFullDiskAccessSettings = options.openMacFullDiskAccessSettings ?? null
    this.probePathAccess = options.probePathAccess ?? defaultProbePathAccess
    this.triggerDirectoryRead =
      options.triggerDirectoryRead ??
      (async (dirPath) => {
        await readdir(dirPath)
      })
  }

  async listProfiles(): Promise<ElectronPublicBrowserListProfilesResult> {
    try {
      const discovery = await this.discoverAll()
      return {
        ok: true,
        profiles: discovery.profiles.map(({ source, browserName, profileId, profileName }) => ({
          source,
          browserName,
          profileId,
          profileName
        })),
        blockedBrowsers: discovery.blockedBrowsers
      }
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) }
    }
  }

  async requestExternalAccess(
    source: ElectronPublicBrowserExternalSourceKind
  ): Promise<ElectronPublicBrowserRequestExternalAccessResult> {
    try {
      const targetDir = this.getSourceDataDir(source)
      if (targetDir) {
        await this.triggerDirectoryRead(targetDir).catch(() => {})
      }
      const discovery = await this.discoverAll()
      const stillBlocked = discovery.blockedBrowsers.some((item) => item.source === source)
      const hasProfiles = discovery.profiles.some((item) => item.source === source)
      const granted = !stillBlocked && hasProfiles

      let openedSystemSettings = false
      if (stillBlocked && this.platform === 'darwin' && this.openMacFullDiskAccessSettings) {
        openedSystemSettings = await this.openMacFullDiskAccessSettings().catch(() => false)
      }

      return {
        ok: true,
        granted,
        openedSystemSettings,
        profiles: discovery.profiles.map(
          ({ source: itemSource, browserName, profileId, profileName }) => ({
            source: itemSource,
            browserName,
            profileId,
            profileName
          })
        ),
        blockedBrowsers: discovery.blockedBrowsers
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
    const publicUrl = parsePublicWebUrl(input.url)
    const targetScope = publicUrl ? resolveCookieDomainScope(new URL(publicUrl).hostname) : null
    if (!targetScope) {
      return { ok: false, error: 'Cookie import is only available for public web pages.' }
    }

    const { profiles } = await this.discoverAll()
    const profile = profiles.find(
      (candidate) => candidate.source === input.source && candidate.profileId === input.profileId
    )
    if (!profile) {
      return { ok: false, error: 'The selected browser profile could not be found.' }
    }

    let rawCookies: RawImportedCookie[]
    try {
      rawCookies =
        profile.source === 'firefox'
          ? await this.readFirefoxCookies(profile.cookieDbPath, targetScope)
          : await this.readMacChromiumCookies(profile, targetScope)
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) }
    }

    const nowSec = this.nowUnixSeconds()
    let importedCount = 0
    let skippedCount = 0

    for (const cookie of rawCookies) {
      const details = hostMatchesDomainScope(cookie.host, targetScope)
        ? toElectronCookieSetDetails(cookie, nowSec)
        : null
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
      domain: targetScope.domain,
      importedCount,
      skippedCount,
      browserName: profile.browserName,
      profileName: profile.profileName
    }
  }

  private getFirefoxBaseDir(): string {
    return this.platform === 'darwin'
      ? path.join(this.homeDir, 'Library', 'Application Support', 'Firefox')
      : this.platform === 'win32'
        ? path.join(this.appDataDir, 'Mozilla', 'Firefox')
        : path.join(this.homeDir, '.mozilla', 'firefox')
  }

  private getSourceDataDir(source: ElectronPublicBrowserExternalSourceKind): string | null {
    if (source === 'firefox') return this.getFirefoxBaseDir()
    if (this.platform !== 'darwin') return null
    const spec = MAC_CHROMIUM_BROWSERS.find((item) => item.source === source)
    return spec ? path.join(this.homeDir, spec.relativeUserDataDir) : null
  }

  private async discoverAll(): Promise<{
    profiles: ResolvedExternalProfile[]
    blockedBrowsers: ElectronPublicBrowserBlockedExternalBrowser[]
  }> {
    const profiles: ResolvedExternalProfile[] = []
    const blockedBrowsers: ElectronPublicBrowserBlockedExternalBrowser[] = []

    if (this.platform === 'darwin') {
      for (const spec of MAC_CHROMIUM_BROWSERS) {
        const result = await this.discoverMacChromiumProfiles(spec)
        profiles.push(...result.profiles)
        if (result.blocked) {
          blockedBrowsers.push({
            source: spec.source,
            browserName: spec.browserName,
            reason: 'permission_denied'
          })
        }
      }
    }

    const firefox = await this.discoverFirefoxProfiles()
    profiles.push(...firefox.profiles)
    if (firefox.blocked) {
      blockedBrowsers.push({
        source: 'firefox',
        browserName: 'Firefox',
        reason: 'permission_denied'
      })
    }

    return { profiles, blockedBrowsers }
  }

  private async discoverMacChromiumProfiles(
    spec: MacChromiumBrowserSpec
  ): Promise<{ profiles: ResolvedMacChromiumProfile[]; blocked: boolean }> {
    const userDataDir = path.join(this.homeDir, spec.relativeUserDataDir)
    const dirAccess = await this.probePathAccess(userDataDir, 'dir')
    if (dirAccess === 'missing') return { profiles: [], blocked: false }
    if (dirAccess === 'permission_denied') return { profiles: [], blocked: true }

    let entries
    try {
      entries = await readdir(userDataDir, { withFileTypes: true })
    } catch (error) {
      return { profiles: [], blocked: isPermissionError(error) }
    }

    const names = await readChromiumProfileNames(userDataDir)
    const profileIds = entries
      .filter(
        (entry) =>
          entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name))
      )
      .map((entry) => entry.name)
      .sort((a, b) =>
        a === 'Default'
          ? -1
          : b === 'Default'
            ? 1
            : a.localeCompare(b, undefined, { numeric: true })
      )

    let sawPermissionDenied = false
    const profiles: ResolvedMacChromiumProfile[] = []
    for (const profileId of profileIds) {
      const cookieDbPath = path.join(userDataDir, profileId, 'Cookies')
      const dbAccess = await this.probePathAccess(cookieDbPath, 'file')
      if (dbAccess === 'permission_denied') {
        sawPermissionDenied = true
        continue
      }
      if (dbAccess !== 'readable') continue
      profiles.push({
        source: spec.source,
        browserName: spec.browserName,
        profileId,
        profileName: names.get(profileId) ?? profileId,
        cookieDbPath,
        keychainService: spec.keychainService,
        keychainAccount: spec.keychainAccount
      })
    }
    return { profiles, blocked: profiles.length === 0 && sawPermissionDenied }
  }

  private async discoverFirefoxProfiles(): Promise<{
    profiles: ResolvedFirefoxProfile[]
    blocked: boolean
  }> {
    const baseDir = this.getFirefoxBaseDir()
    const dirAccess = await this.probePathAccess(baseDir, 'dir')
    if (dirAccess === 'missing') return { profiles: [], blocked: false }
    if (dirAccess === 'permission_denied') return { profiles: [], blocked: true }

    let iniText: string
    try {
      iniText = await readFile(path.join(baseDir, 'profiles.ini'), 'utf8')
    } catch (error) {
      return { profiles: [], blocked: isPermissionError(error) }
    }

    const parsed = parseFirefoxProfilesIni(iniText)
    parsed.sort((left, right) => Number(right.isDefault) - Number(left.isDefault))

    let sawPermissionDenied = false
    const profiles: ResolvedFirefoxProfile[] = []
    for (const entry of parsed) {
      const profileDir = entry.isRelative ? path.resolve(baseDir, entry.path) : entry.path
      const cookieDbPath = path.join(profileDir, 'cookies.sqlite')
      const dbAccess = await this.probePathAccess(cookieDbPath, 'file')
      if (dbAccess === 'permission_denied') {
        sawPermissionDenied = true
        continue
      }
      if (dbAccess !== 'readable') continue
      profiles.push({
        source: 'firefox',
        browserName: 'Firefox',
        profileId: path.basename(profileDir),
        profileName: entry.name,
        cookieDbPath
      })
    }
    return { profiles, blocked: profiles.length === 0 && sawPermissionDenied }
  }

  private async getMacChromiumAesKey(service: string, account: string): Promise<Buffer> {
    const cacheKey = `${service}\0${account}`
    const cached = this.macAesKeyCache.get(cacheKey)
    if (cached) return cached
    const key = deriveMacChromiumAesKey(await this.readMacKeychainPassword(service, account))
    this.macAesKeyCache.set(cacheKey, key)
    return key
  }

  private async readMacChromiumCookies(
    profile: ResolvedMacChromiumProfile,
    targetScope: CookieDomainScope
  ): Promise<RawImportedCookie[]> {
    const aesKey = await this.getMacChromiumAesKey(profile.keychainService, profile.keychainAccount)
    const where = buildScopeSqlWhere('host_key', targetScope)

    return await withSqliteSnapshot(profile.cookieDbPath, this.openSqlite, (db) => {
      const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version' LIMIT 1").get() as
        | { value?: string | number }
        | undefined
      const dbMetaVersion = Number(metaRow?.value ?? 0) || 0

      const rows = db
        .prepare(
          `SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite
           FROM cookies
           WHERE ${where.sql} AND (top_frame_site_key IS NULL OR top_frame_site_key = '')`
        )
        .all(...where.params) as ChromiumCookieRow[]

      const cookies: RawImportedCookie[] = []
      for (const row of rows) {
        const decrypted = decryptMacChromiumCookieValue({
          plainValue: row.value ?? '',
          encryptedValue: row.encrypted_value,
          hostKey: row.host_key,
          aesKey,
          dbMetaVersion
        })
        if (decrypted === null) continue
        cookies.push({
          host: row.host_key,
          name: row.name,
          value: decrypted,
          path: row.path || '/',
          secure: Boolean(row.is_secure),
          httpOnly: Boolean(row.is_httponly),
          sameSite: mapCookieSameSiteCode(row.samesite),
          expirationDate: chromeMicrosToUnixSeconds(row.expires_utc)
        })
      }
      return cookies
    })
  }

  private async readFirefoxCookies(
    cookieDbPath: string,
    targetScope: CookieDomainScope
  ): Promise<RawImportedCookie[]> {
    const where = buildScopeSqlWhere('host', targetScope)
    return await withSqliteSnapshot(cookieDbPath, this.openSqlite, (db) => {
      const versionRow = db.prepare('PRAGMA user_version').get() as
        | { user_version?: number }
        | undefined
      const schemaVersion = Number(versionRow?.user_version ?? 0) || 0

      const rows = db
        .prepare(
          `SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite
           FROM moz_cookies
           WHERE ${where.sql} AND (originAttributes IS NULL OR originAttributes = '')`
        )
        .all(...where.params) as FirefoxCookieRow[]

      return rows.map((row) => ({
        host: row.host,
        name: row.name,
        value: row.value ?? '',
        path: row.path || '/',
        secure: Boolean(row.isSecure),
        httpOnly: Boolean(row.isHttpOnly),
        sameSite: mapCookieSameSiteCode(row.sameSite),
        expirationDate: firefoxExpiryToUnixSeconds(row.expiry, schemaVersion)
      }))
    })
  }
}

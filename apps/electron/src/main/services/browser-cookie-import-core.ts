import crypto from 'node:crypto'
import type { CookiesSetDetails } from 'electron'
import { parse as parseTld } from 'tldts'

const CHROME_EPOCH_OFFSET_SECONDS = 11_644_473_600
const MAC_CHROMIUM_PBKDF2_SALT = 'saltysalt'
const MAC_CHROMIUM_PBKDF2_ITERATIONS = 1003
const MAC_CHROMIUM_KEY_LENGTH = 16
const MAC_CHROMIUM_IV = Buffer.alloc(16, 0x20)
const FIREFOX_MS_EXPIRY_SCHEMA_VERSION = 16
const UNIX_MS_HEURISTIC_THRESHOLD = 1e11

export type CookieDomainScope = {
  readonly domain: string
  readonly matchSubdomains: boolean
}

export type HostOnlyCookieSetDetails = Omit<CookiesSetDetails, 'domain'> & {
  readonly domain?: never
}

export type DomainCookieSetDetails = CookiesSetDetails & {
  readonly domain: `.${string}`
}

export type ElectronCookieSetDetails = HostOnlyCookieSetDetails | DomainCookieSetDetails

export function normalizeHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

export function resolveCookieDomainScope(rawHostname: string): CookieDomainScope | null {
  const host = normalizeHostname(rawHostname)
  if (!host) return null
  const parsed = parseTld(host, { allowPrivateDomains: true, allowIcannDomains: true })
  if (parsed.domain && (parsed.isIcann || parsed.isPrivate)) {
    return { domain: parsed.domain, matchSubdomains: true }
  }
  return { domain: host, matchSubdomains: false }
}

export function hostMatchesDomainScope(cookieHost: string, scope: CookieDomainScope): boolean {
  const normalizedHost = normalizeHostname(cookieHost)
  if (!normalizedHost || !scope.domain) return false
  if (scope.matchSubdomains) {
    return normalizedHost === scope.domain || normalizedHost.endsWith(`.${scope.domain}`)
  }
  return normalizedHost === scope.domain
}

export function buildElectronCookieUrl(
  rawHost: string,
  cookiePath: string | undefined,
  secure: boolean
): string | null {
  const cleanHost = normalizeHostname(rawHost)
  if (!cleanHost) return null
  const normalizedPath = cookiePath && cookiePath.startsWith('/') ? cookiePath : '/'
  const urlHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
  return `${secure ? 'https' : 'http'}://${urlHost}${normalizedPath}`
}

export function deriveMacChromiumAesKey(safeStoragePassword: string): Buffer {
  return crypto.pbkdf2Sync(
    safeStoragePassword,
    MAC_CHROMIUM_PBKDF2_SALT,
    MAC_CHROMIUM_PBKDF2_ITERATIONS,
    MAC_CHROMIUM_KEY_LENGTH,
    'sha1'
  )
}

export function decryptMacChromiumCookieValue(input: {
  plainValue: string
  encryptedValue: Uint8Array | Buffer | null
  hostKey: string
  aesKey: Buffer
  dbMetaVersion?: number
}): string | null {
  if (input.plainValue) return input.plainValue
  if (!input.encryptedValue || input.encryptedValue.length === 0) return ''

  const buf = Buffer.isBuffer(input.encryptedValue)
    ? input.encryptedValue
    : Buffer.from(input.encryptedValue)
  if (buf.length <= 3 || buf.subarray(0, 3).toString('ascii') !== 'v10') return null

  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', input.aesKey, MAC_CHROMIUM_IV)
    const decrypted = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()])

    if (decrypted.length >= 32) {
      const hostHash = crypto.createHash('sha256').update(input.hostKey, 'utf8').digest()
      if (decrypted.subarray(0, 32).equals(hostHash)) {
        return decrypted.subarray(32).toString('utf8')
      }
      if ((input.dbMetaVersion ?? 0) >= 24) {
        return null
      }
    }
    return decrypted.toString('utf8')
  } catch {
    return null
  }
}

export function chromeMicrosToUnixSeconds(
  expiresUtc: number | bigint | null | undefined
): number | undefined {
  if (expiresUtc === null || expiresUtc === undefined) return undefined
  const value = typeof expiresUtc === 'bigint' ? Number(expiresUtc) : expiresUtc
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unixSeconds = Math.floor(value / 1_000_000 - CHROME_EPOCH_OFFSET_SECONDS)
  return unixSeconds > 0 ? unixSeconds : undefined
}

export function firefoxExpiryToUnixSeconds(
  expiry: number | bigint | null | undefined,
  schemaVersion: number
): number | undefined {
  if (expiry === null || expiry === undefined) return undefined
  const value = typeof expiry === 'bigint' ? Number(expiry) : expiry
  if (!Number.isFinite(value) || value <= 0) return undefined
  const isMilliseconds =
    schemaVersion >= FIREFOX_MS_EXPIRY_SCHEMA_VERSION ||
    (schemaVersion === 0 && value >= UNIX_MS_HEURISTIC_THRESHOLD)
  const unixSeconds = isMilliseconds ? Math.floor(value / 1000) : Math.floor(value)
  return unixSeconds > 0 ? unixSeconds : undefined
}

export type RawImportedCookie = {
  host: string
  name: string
  value: string
  path: string
  secure: boolean
  httpOnly: boolean
  sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict'
  expirationDate?: number
}

export function mapCookieSameSiteCode(
  value: number | null | undefined
): RawImportedCookie['sameSite'] {
  switch (value) {
    case 0:
      return 'no_restriction'
    case 1:
      return 'lax'
    case 2:
      return 'strict'
    default:
      return 'unspecified'
  }
}

export function toElectronCookieSetDetails(
  cookie: RawImportedCookie,
  nowUnixSeconds: number = Math.floor(Date.now() / 1000)
): ElectronCookieSetDetails | null {
  if (!cookie.name || !cookie.host) return null
  if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowUnixSeconds) {
    return null
  }

  const rawHost = cookie.host.trim()
  const isDomainCookie = rawHost.startsWith('.')
  const cleanHost = normalizeHostname(rawHost)
  const cookiePath = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/'
  const url = buildElectronCookieUrl(rawHost, cookiePath, cookie.secure)
  if (!cleanHost || !url) return null

  if (cookie.name.startsWith('__Host-')) {
    if (!cookie.secure || cookiePath !== '/' || isDomainCookie) return null
  }
  if (cookie.name.startsWith('__Secure-') && !cookie.secure) {
    return null
  }

  const sameSite: CookiesSetDetails['sameSite'] =
    cookie.sameSite === 'no_restriction' && !cookie.secure ? 'unspecified' : cookie.sameSite

  const base = {
    url,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite,
    ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {})
  }

  if (isDomainCookie) {
    return { ...base, domain: `.${cleanHost}` as `.${string}` }
  }
  return base
}

export type ParsedChromiumProfile = {
  profileId: string
  profileName: string
}

export function parseChromiumLocalStateProfiles(localStateJson: string): ParsedChromiumProfile[] {
  try {
    const parsed = JSON.parse(localStateJson) as {
      profile?: {
        info_cache?: Record<string, { name?: unknown; user_name?: unknown }>
      }
    }
    const infoCache = parsed?.profile?.info_cache
    if (!infoCache || typeof infoCache !== 'object') return []
    const results: ParsedChromiumProfile[] = []
    for (const [profileId, info] of Object.entries(infoCache)) {
      if (!profileId || !info || typeof info !== 'object') continue
      const primary =
        typeof info.name === 'string' && info.name.trim() ? info.name.trim() : profileId
      const email =
        typeof info.user_name === 'string' && info.user_name.trim() ? info.user_name.trim() : ''
      results.push({
        profileId,
        profileName: email && email !== primary ? `${primary} (${email})` : primary
      })
    }
    return results
  } catch {
    return []
  }
}

export type ParsedFirefoxProfile = {
  name: string
  path: string
  isRelative: boolean
  isDefault: boolean
}

export function parseFirefoxProfilesIni(iniText: string): ParsedFirefoxProfile[] {
  const profiles: ParsedFirefoxProfile[] = []
  let current: Partial<ParsedFirefoxProfile> | null = null

  const flush = () => {
    if (current?.path) {
      profiles.push({
        name: current.name || current.path,
        path: current.path,
        isRelative: current.isRelative !== false,
        isDefault: Boolean(current.isDefault)
      })
    }
    current = null
  }

  for (const rawLine of iniText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith(';') || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      flush()
      if (/^Profile\d+$/i.test(line.slice(1, -1))) {
        current = { isRelative: true, isDefault: false }
      }
      continue
    }
    if (!current) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    const value = line.slice(eqIndex + 1).trim()
    if (key === 'Name') current.name = value
    else if (key === 'Path') current.path = value
    else if (key === 'IsRelative') current.isRelative = value !== '0'
    else if (key === 'Default') current.isDefault = value === '1'
  }
  flush()
  return profiles
}

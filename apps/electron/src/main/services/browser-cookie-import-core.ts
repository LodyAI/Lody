import crypto from 'node:crypto'
import type { CookiesSetDetails } from 'electron'

const CHROME_EPOCH_OFFSET_SECONDS = 11_644_473_600
const MAC_CHROMIUM_PBKDF2_SALT = 'saltysalt'
const MAC_CHROMIUM_PBKDF2_ITERATIONS = 1003
const MAC_CHROMIUM_KEY_LENGTH = 16
const MAC_CHROMIUM_IV = Buffer.alloc(16, 0x20)

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set<string>([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'com.hk',
  'com.tw',
  'org.tw',
  'com.sg',
  'co.kr',
  'or.kr',
  'com.br',
  'com.in',
  'co.in',
  'com.mx',
  'co.nz',
  'co.za',
  'com.tr',
  'com.ar',
  'com.my',
  'co.id',
  'com.vn',
  'com.ph',
  'co.th',
  'com.ua',
  'com.pl',
  'co.il',
  'github.io',
  'gitlab.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'r2.dev',
  'fly.dev',
  'onrender.com',
  'herokuapp.com',
  'appspot.com',
  'azurewebsites.net',
  'web.app',
  'firebaseapp.com',
  'supabase.co',
  'notion.site',
  'amazonaws.com'
])

const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/

export function normalizeHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

export function extractRegistrableDomain(rawHostname: string): string {
  const host = normalizeHostname(rawHostname)
  if (!host) return ''
  if (host.includes(':') || IPV4_PATTERN.test(host) || host.endsWith('.local')) {
    return host
  }
  const labels = host.split('.').filter(Boolean)
  if (labels.length <= 2) return host
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`
  }
  return lastTwo
}

export function hostMatchesTargetDomain(cookieHost: string, targetDomain: string): boolean {
  const normalizedTarget = normalizeHostname(targetDomain)
  const normalizedHost = normalizeHostname(cookieHost)
  if (!normalizedTarget || !normalizedHost) return false
  return normalizedHost === normalizedTarget || normalizedHost.endsWith(`.${normalizedTarget}`)
}

export function buildDomainSqlPatterns(targetDomain: string): {
  exact: string
  dotted: string
  subdomainLike: string
} {
  const normalized = normalizeHostname(targetDomain)
  return {
    exact: normalized,
    dotted: `.${normalized}`,
    subdomainLike: `%.${normalized}`
  }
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
  if (buf.length <= 3) return null

  const prefix = buf.subarray(0, 3).toString('ascii')
  if (prefix !== 'v10') return null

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

export function mapChromiumSameSite(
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

export function mapFirefoxSameSite(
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
): CookiesSetDetails | null {
  if (!cookie.name || !cookie.host) return null
  if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowUnixSeconds) {
    return null
  }

  const rawHost = cookie.host.trim()
  const isDomainCookie = rawHost.startsWith('.')
  const cleanHost = normalizeHostname(rawHost)
  if (!cleanHost) return null

  const cookiePath = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/'

  if (cookie.name.startsWith('__Host-')) {
    if (!cookie.secure || cookiePath !== '/' || isDomainCookie) return null
  }
  if (cookie.name.startsWith('__Secure-') && !cookie.secure) {
    return null
  }

  const sameSite: CookiesSetDetails['sameSite'] =
    cookie.sameSite === 'no_restriction' && !cookie.secure ? 'unspecified' : cookie.sameSite
  const urlHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
  const scheme = cookie.secure ? 'https' : 'http'

  const details: CookiesSetDetails = {
    url: `${scheme}://${urlHost}${cookiePath}`,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite
  }

  if (isDomainCookie) {
    details.domain = `.${cleanHost}`
  }
  if (cookie.expirationDate !== undefined) {
    details.expirationDate = cookie.expirationDate
  }
  return details
}

export type ParsedChromiumProfile = {
  profileId: string
  profileName: string
}

export function parseChromiumLocalStateProfiles(localStateJson: string): ParsedChromiumProfile[] {
  try {
    const parsed = JSON.parse(localStateJson) as {
      profile?: {
        info_cache?: Record<
          string,
          {
            name?: unknown
            gaia_name?: unknown
            user_name?: unknown
          }
        >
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
      const profileName = email && email !== primary ? `${primary} (${email})` : primary
      results.push({ profileId, profileName })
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
      const section = line.slice(1, -1)
      if (/^Profile\d+$/i.test(section)) {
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

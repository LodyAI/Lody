const REDACTED_TOKEN = '[REDACTED_TOKEN]'
const REDACTED_PASSWORD = '[REDACTED_PASSWORD]'
const REDACTED_EMAIL = '[REDACTED_EMAIL]'

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|cli[-_]?token|session[-_]?token|auth[-_]?token|token|password|passwd|secret|client[-_]?secret|private[-_]?key)$/i

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi
const LODY_CLI_TOKEN_RE = /\blody_cli_[A-Za-z0-9_-]{8,}\b/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
const AUTH_HDR_RE =
  /\b((?:proxy-)?authorization)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?([^\s\r\n;,"]+)/gi
const COOKIE_HDR_RE = /\b((?:set-)?cookie)\s*[:=]\s*([^\r\n;"]+)/gi
const QUERY_SECRET_RE =
  /([?&](?:token|access_token|refresh_token|api_key|apikey|password|secret|code|signature|sig)=)([^&#\s]+)/gi
const JSON_SECRET_RE =
  /("(?:password|passwd|secret|clientSecret|client_secret|token|cliToken|cli_token|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|apiKey|api_key|authorization|cookie|set-cookie)"\s*:\s*")([^"]*)(")/gi
const JSON_EMAIL_RE = /("(?:email|userEmail|user_email)"\s*:\s*")([^"]*)(")/gi
const KV_SECRET_RE =
  /\b(password|passwd|secret|token|api_key|apikey|access_token|refresh_token|cli_token)=([^\s&,;]+)/gi

export function redactText(input: string): string {
  if (!input) return input
  return input
    .replace(BEARER_RE, `$1 ${REDACTED_TOKEN}`)
    .replace(LODY_CLI_TOKEN_RE, REDACTED_TOKEN)
    .replace(JWT_RE, REDACTED_TOKEN)
    .replace(AUTH_HDR_RE, `$1: ${REDACTED_TOKEN}`)
    .replace(COOKIE_HDR_RE, `$1: ${REDACTED_TOKEN}`)
    .replace(QUERY_SECRET_RE, `$1${REDACTED_TOKEN}`)
    .replace(JSON_SECRET_RE, (_m, p1: string, _v: string, p3: string) => {
      const key = p1.toLowerCase()
      const replacement = key.includes('pass') ? REDACTED_PASSWORD : REDACTED_TOKEN
      return `${p1}${replacement}${p3}`
    })
    .replace(JSON_EMAIL_RE, `$1${REDACTED_EMAIL}$3`)
    .replace(KV_SECRET_RE, (_m, key: string) => {
      const replacement = key.toLowerCase().includes('pass') ? REDACTED_PASSWORD : REDACTED_TOKEN
      return `${key}=${replacement}`
    })
    .replace(EMAIL_RE, REDACTED_EMAIL)
}

export function sanitizeRequestPath(rawUrl: string | undefined): string {
  if (!rawUrl) return '/'
  const redacted = redactText(rawUrl)
  const qIndex = redacted.indexOf('?')
  if (qIndex === -1) return redacted
  const path = redacted.slice(0, qIndex)
  const rawQuery = redacted.slice(qIndex + 1)
  const safePairs = rawQuery
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=')
      if (eq === -1) return pair
      const k = pair.slice(0, eq)
      if (SENSITIVE_KEY_RE.test(k)) return `${k}=${REDACTED_TOKEN}`
      return pair
    })
  return safePairs.length > 0 ? `${path}?${safePairs.join('&')}` : path
}

export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map((item) => redactValue(item))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = k.toLowerCase().includes('pass') ? REDACTED_PASSWORD : REDACTED_TOKEN
      } else if (/email/i.test(k) && typeof v === 'string') {
        out[k] = REDACTED_EMAIL
      } else {
        out[k] = redactValue(v)
      }
    }
    return out
  }
  return value
}

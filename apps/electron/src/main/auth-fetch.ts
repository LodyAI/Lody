type DesktopAuthTransport = {
  whenReady: () => Promise<unknown>
  fetch: (input: string | Request, init?: RequestInit) => Promise<Response>
}

function mergeCrossDomainCookie(existing: string, added: string): string {
  if (!existing) return added
  if (existing.includes(added)) return existing
  return `${existing}; ${added}`
}

// Electron net.fetch rewrites custom-scheme Origins to `Origin: null` on POST,
// and Better Auth rejects Cookie-bearing non-GET requests with 403
// MISSING_OR_NULL_ORIGIN. Carry cookies in Better-Auth-Cookie instead.
function moveCookieHeaderToCrossDomain(headers: Headers): Headers | null {
  if (!headers.has('cookie')) return null
  const cookie = headers.get('cookie')?.trim() ?? ''
  const copy = new Headers(headers)
  copy.delete('cookie')
  if (cookie.length > 0) {
    copy.set(
      'better-auth-cookie',
      mergeCrossDomainCookie(copy.get('better-auth-cookie')?.trim() ?? '', cookie)
    )
  }
  return copy
}

function normalizeInitHeaders(headers: HeadersInit | undefined): HeadersInit | undefined {
  if (headers === undefined) return headers
  if (headers instanceof Headers) {
    return moveCookieHeaderToCrossDomain(headers) ?? headers
  }
  if (Array.isArray(headers)) {
    if (!headers.some(([name]) => name.toLowerCase() === 'cookie')) {
      return headers
    }
    const cookieParts: string[] = []
    const existingCrossDomain: string[] = []
    const kept: Array<[string, string]> = []
    for (const [name, value] of headers) {
      const lower = name.toLowerCase()
      if (lower === 'cookie') {
        const trimmed = typeof value === 'string' ? value.trim() : ''
        if (trimmed.length > 0) cookieParts.push(trimmed)
        continue
      }
      if (lower === 'better-auth-cookie') {
        const trimmed = typeof value === 'string' ? value.trim() : ''
        if (trimmed.length > 0) existingCrossDomain.push(trimmed)
        continue
      }
      kept.push([name, value])
    }
    const mergedAdded = cookieParts.join('; ')
    if (mergedAdded.length > 0) {
      let merged = existingCrossDomain.reduce((acc, part) => mergeCrossDomainCookie(acc, part), '')
      merged = mergeCrossDomainCookie(merged, mergedAdded)
      kept.push(['Better-Auth-Cookie', merged])
    } else if (existingCrossDomain.length > 0) {
      for (const [name, value] of headers) {
        if (name.toLowerCase() === 'better-auth-cookie') kept.push([name, value])
      }
    }
    return kept
  }
  const entries = Object.entries(headers)
  if (!entries.some(([name]) => name.toLowerCase() === 'cookie')) {
    return headers
  }
  const cookieParts: string[] = []
  let existingCrossDomain = ''
  const cleaned: Record<string, string> = {}
  for (const [name, value] of entries) {
    const lower = name.toLowerCase()
    if (lower === 'cookie') {
      const trimmed = typeof value === 'string' ? value.trim() : ''
      if (trimmed.length > 0) cookieParts.push(trimmed)
      continue
    }
    if (lower === 'better-auth-cookie') {
      const trimmed = typeof value === 'string' ? value.trim() : ''
      if (trimmed.length > 0) {
        existingCrossDomain = mergeCrossDomainCookie(existingCrossDomain, trimmed)
      }
      continue
    }
    cleaned[name] = value
  }
  const mergedAdded = cookieParts.join('; ')
  if (mergedAdded.length > 0) {
    cleaned['Better-Auth-Cookie'] = mergeCrossDomainCookie(existingCrossDomain, mergedAdded)
  } else if (existingCrossDomain.length > 0) {
    cleaned['Better-Auth-Cookie'] = existingCrossDomain
  }
  return cleaned
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

function mirrorCrossDomainSetCookie(response: Response): Response {
  const mirrored = response.headers.get('set-better-auth-cookie')?.trim()
  if (!mirrored) {
    return response
  }
  const existing = response.headers.get('set-cookie')
  if (existing && (existing.includes(mirrored) || existing.includes('session_token='))) {
    return response
  }
  const headers = new Headers(response.headers)
  headers.append('set-cookie', mirrored)
  return new Response(NULL_BODY_STATUSES.has(response.status) ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

// Keep Better Auth's response/cookie hooks and AbortSignal intact while using
// Electron's Chromium transport, which honors system proxy and certificate trust.
export function createDesktopAuthFetch(transport: DesktopAuthTransport): typeof fetch {
  return async (input, init) => {
    await transport.whenReady()
    const signal =
      init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined
    signal?.throwIfAborted()
    let request = input
    if (input instanceof Request && init?.headers === undefined) {
      const headers = moveCookieHeaderToCrossDomain(input.headers)
      if (headers) {
        request = new Request(input, { headers })
      }
    }
    const normalizedHeaders = init ? normalizeInitHeaders(init.headers) : undefined
    const normalizedInit =
      init && normalizedHeaders !== init.headers ? { ...init, headers: normalizedHeaders } : init
    const response = await transport.fetch(
      request instanceof URL ? request.toString() : request,
      normalizedInit
    )
    return mirrorCrossDomainSetCookie(response)
  }
}

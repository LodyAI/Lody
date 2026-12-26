type DesktopAuthTransport = {
  whenReady: () => Promise<unknown>
  fetch: (input: string | Request, init?: RequestInit) => Promise<Response>
}

function isEmptyCookieEntry(name: string, value: unknown): boolean {
  return name.toLowerCase() === 'cookie' && (typeof value !== 'string' || value.trim().length === 0)
}

function copyHeadersWithoutEmptyCookie(headers: Headers): Headers | null {
  if (!headers.has('cookie') || headers.get('cookie')) return null
  const copy = new Headers(headers)
  copy.delete('cookie')
  return copy
}

function normalizeInitHeaders(headers: HeadersInit | undefined): HeadersInit | undefined {
  if (headers === undefined) return headers
  if (headers instanceof Headers) {
    return copyHeadersWithoutEmptyCookie(headers) ?? headers
  }
  if (Array.isArray(headers)) {
    const kept = headers.filter(([name, value]) => !isEmptyCookieEntry(name, value))
    return kept.length === headers.length ? headers : kept
  }
  const entries = Object.entries(headers)
  if (!entries.some(([name, value]) => isEmptyCookieEntry(name, value))) {
    return headers
  }
  const cleaned: Record<string, string> = {}
  for (const [name, value] of entries) {
    if (isEmptyCookieEntry(name, value)) continue
    cleaned[name] = value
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
      const headers = copyHeadersWithoutEmptyCookie(input.headers)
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

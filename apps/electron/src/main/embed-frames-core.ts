/**
 * Today embeds: the YouTube and X players the renderer may frame (renderer CSP
 * `frame-src`), and the request headers those players need. Pure, for `node --test`.
 */
export const TODAY_EMBED_FRAME_ORIGINS = [
  'https://www.youtube-nocookie.com',
  'https://platform.twitter.com'
] as const

const YOUTUBE_PLAYER = /^https:\/\/www\.youtube-nocookie\.com\/embed\/[^/?#]+(?:[?#]|$)/

function frameOrigin(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** A Today window blocks navigation; only an embed frame may load a player. */
export function allowsTodayEmbedFrameNavigation(frame: {
  url: string
  isMainFrame: boolean
}): boolean {
  if (frame.isMainFrame) return false
  const origin = frameOrigin(frame.url)
  return TODAY_EMBED_FRAME_ORIGINS.some((allowed) => allowed === origin)
}

/**
 * The YouTube player refuses to play without a referrer (its error 153), and a
 * packaged renderer is a `file:` document that sends none. Name the app instead,
 * as YouTube asks embedding apps to; a referrer the browser sent is kept.
 */
export function withTodayEmbedReferrer(
  details: { url: string; requestHeaders: Record<string, string> },
  appId: string
): Record<string, string> {
  const headers = details.requestHeaders
  if (!YOUTUBE_PLAYER.test(details.url)) return headers
  if (Object.keys(headers).some((name) => name.toLowerCase() === 'referer')) return headers
  return { ...headers, Referer: `https://${appId}/` }
}

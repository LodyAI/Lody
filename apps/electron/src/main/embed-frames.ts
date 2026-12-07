import type { Session } from 'electron'
import { TODAY_EMBED_FRAME_ORIGINS, withTodayEmbedReferrer } from './embed-frames-core'

const installed = new WeakSet<Session>()

/** Give Today's YouTube player requests a referrer, once per session. */
export function installTodayEmbedReferrer(session: Session, appId: string): void {
  if (installed.has(session)) return
  installed.add(session)
  session.webRequest.onBeforeSendHeaders(
    { urls: [`${TODAY_EMBED_FRAME_ORIGINS[0]}/embed/*`] },
    (details, callback) => {
      if (details.resourceType !== 'subFrame') {
        callback({})
        return
      }
      callback({ requestHeaders: withTodayEmbedReferrer(details, appId) })
    }
  )
}

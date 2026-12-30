import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { injectSelfhostCsp } from '../../renderer-csp'
import type { Session } from 'electron'

declare const __LODY_NEXT_CLOUD_BUILD__: boolean

const ERR_CERT_AUTHORITY_INVALID = -202
const SERVER_AUTH_OID = '1.3.6.1.5.5.7.3.1'

function loopbackOrigin(value: string): string {
  const match =
    /^(https?):\/\/(127\.0\.0\.1|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*localhost):([1-9]\d{0,4})\/?$/.exec(
      value
    )
  if (
    !match ||
    Number(match[3]) > 65535 ||
    (match[2].includes('.localhost') && match[1] !== 'https')
  ) {
    throw new Error('Expected an explicit loopback origin and port for Electron E2E')
  }
  return new URL(value).origin
}

export function resolveSelfhost(platform: string, packaged: boolean, env: NodeJS.ProcessEnv) {
  if (packaged || platform !== 'cloud' || env.LODY_E2E_SELFHOST_URL === undefined) return null
  const deploy = loopbackOrigin(env.LODY_E2E_SELFHOST_URL)
  const site = loopbackOrigin(env.LODY_E2E_SELFHOST_SITE_URL ?? env.LODY_E2E_SELFHOST_URL)
  const worker = loopbackOrigin(env.LODY_E2E_SELFHOST_WORKER_URL ?? env.LODY_E2E_SELFHOST_URL)
  return {
    VITE_CONVEX_DEPLOY_URL: deploy,
    VITE_CONVEX_SITE_URL: site,
    VITE_SITE_URL: site,
    VITE_SERVER_URL: worker,
    VITE_LORO_STREAMS_BASE_URL: loopbackOrigin(env.LODY_E2E_SELFHOST_STREAMS_URL ?? worker),
    VITE_SESSION_SHARE_ORIGIN: site
  }
}

export type Selfhost = NonNullable<ReturnType<typeof resolveSelfhost>>

export function selfhostVerifier(
  endpoints: Selfhost,
  pem: string,
  now = Date.now
): NonNullable<Parameters<Session['setCertificateVerifyProc']>[0]> {
  const hosts = new Set(
    Object.values(endpoints)
      .filter((url) => url.startsWith('https:'))
      .map((url) => new URL(url).hostname)
  )
  const ca = new X509Certificate(pem)
  if (!ca.ca || !ca.checkIssued(ca) || !ca.verify(ca.publicKey)) {
    throw new Error('LODY_E2E_CA_CERT must contain a self-signed CA')
  }
  return ({ hostname, certificate, errorCode }, callback) => {
    if (!hosts.has(hostname)) return callback(-3)
    let trusted = false
    try {
      const leaf = new X509Certificate(certificate.data)
      const time = now()
      const valid = (cert: X509Certificate) =>
        cert.validFromDate.getTime() <= time && time <= cert.validToDate.getTime()
      const matches = isIP(hostname)
        ? leaf.checkIP(hostname)
        : leaf.checkHost(hostname, { subject: 'never' })
      trusted =
        (errorCode === ERR_CERT_AUTHORITY_INVALID || errorCode === 0) &&
        !!matches &&
        !leaf.ca &&
        valid(leaf) &&
        valid(ca) &&
        leaf.checkIssued(ca) &&
        leaf.verify(ca.publicKey) &&
        !!leaf.keyUsage?.includes(SERVER_AUTH_OID)
    } catch {
      return callback(-2)
    }
    callback(trusted ? 0 : -2)
  }
}

export function installSelfhostSession(ses: Session, selfhost: Selfhost): void {
  const ca = process.env.LODY_E2E_CA_CERT
  if (ca) ses.setCertificateVerifyProc(selfhostVerifier(selfhost, readFileSync(ca, 'utf8')))
  // Next communicates only through its host bridge. Keep its renderer CSP
  // intact, including during loopback tests, and never load the legacy devbar.
  if (typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__) return
  const entries = new Map(
    ['index.html', 'devbar.html'].map((name) => {
      const file = join(__dirname, '../renderer', name)
      return [pathToFileURL(file).href, injectSelfhostCsp(readFileSync(file, 'utf8'), selfhost)]
    })
  )
  ses.protocol.handle('file', (request) => {
    const url = new URL(request.url)
    url.search = url.hash = ''
    const html = entries.get(url.href)
    return html === undefined
      ? ses.fetch(request, { bypassCustomProtocolHandlers: true })
      : new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  })
}

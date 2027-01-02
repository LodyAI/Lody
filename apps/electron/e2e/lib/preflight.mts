import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, statfsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { freemem } from 'node:os'
import { join } from 'node:path'

export interface ArtifactDigest {
  label: string
  path: string
  exists: boolean
  bytes: number
  sha256: string | null
}

export interface ArtifactDiff {
  missingBefore: string[]
  missingAfter: string[]
  changed: Array<{ label: string; path: string; before: string | null; after: string | null }>
}

export interface ResourceCheckResult {
  ok: boolean
  freeMemMb: number
  minFreeMemMb: number
  freeDiskMb: number
  minFreeDiskMb: number
  diskPath: string
  issues: string[]
}

export interface BackendLivenessResult {
  ok: boolean
  endpoints: Array<{ name: string; url: string; alive: boolean; error?: string }>
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function findWasmPath(electronDir: string): string {
  const dir = join(electronDir, 'src/renderer/src/generated/lody-next-wasm')
  if (existsSync(dir)) {
    const wasm = readdirSync(dir)
      .filter((name) => name.endsWith('.wasm'))
      .sort()[0]
    if (wasm) return join(dir, wasm)
  }
  const builtRendererAssets = join(electronDir, 'out/renderer/assets')
  if (existsSync(builtRendererAssets)) {
    const wasm = readdirSync(builtRendererAssets)
      .filter((name) => name.endsWith('.wasm'))
      .sort()[0]
    if (wasm) return join(builtRendererAssets, wasm)
  }
  return join(dir, 'lody_next_wasm_bg.wasm')
}

export async function snapshotBuildArtifacts(params: {
  electronDir: string
  appServerBin: string
  rustCliBin: string
  scriptedAcpBin: string
}): Promise<ArtifactDigest[]> {
  const targets: Array<{ label: string; path: string }> = [
    { label: 'electron-main', path: join(params.electronDir, 'out/main/index.js') },
    { label: 'electron-preload', path: join(params.electronDir, 'out/preload/index.js') },
    { label: 'electron-renderer', path: join(params.electronDir, 'out/renderer/index.html') },
    { label: 'lody-app-server', path: params.appServerBin },
    { label: 'lody-cli', path: params.rustCliBin },
    { label: 'lody-scripted-acp', path: params.scriptedAcpBin },
    { label: 'next-wasm', path: findWasmPath(params.electronDir) }
  ]
  const digests: ArtifactDigest[] = []
  for (const target of targets) {
    if (!existsSync(target.path)) {
      digests.push({
        label: target.label,
        path: target.path,
        exists: false,
        bytes: 0,
        sha256: null
      })
      continue
    }
    const stat = statSync(target.path)
    if (!stat.isFile() || stat.size === 0) {
      digests.push({
        label: target.label,
        path: target.path,
        exists: false,
        bytes: 0,
        sha256: null
      })
      continue
    }
    const sha256 = await sha256File(target.path)
    digests.push({ label: target.label, path: target.path, exists: true, bytes: stat.size, sha256 })
  }
  return digests
}

export function diffBuildArtifacts(
  before: readonly ArtifactDigest[],
  after: readonly ArtifactDigest[]
): ArtifactDiff {
  const missingBefore = before.filter((a) => !a.exists).map((a) => `${a.label} (${a.path})`)
  const missingAfter = after.filter((a) => !a.exists).map((a) => `${a.label} (${a.path})`)
  const changed: ArtifactDiff['changed'] = []
  for (const b of before) {
    const a = after.find((entry) => entry.label === b.label)
    if (!a || (b.exists && (!a.exists || a.sha256 !== b.sha256))) {
      changed.push({
        label: b.label,
        path: b.path,
        before: b.sha256,
        after: a?.sha256 ?? null
      })
    }
  }
  return { missingBefore, missingAfter, changed }
}

export function checkSystemResources(params: {
  diskPath: string
  minFreeMemMb?: number
  minFreeDiskMb?: number
}): ResourceCheckResult {
  const minFreeMemMb = params.minFreeMemMb ?? 2048
  const minFreeDiskMb = params.minFreeDiskMb ?? 2048
  const freeMemMb = Math.round(freemem() / (1024 * 1024))
  let freeDiskMb = 0
  const issues: string[] = []
  try {
    const fsStats = statfsSync(params.diskPath)
    freeDiskMb = Math.round((Number(fsStats.bavail) * Number(fsStats.bsize)) / (1024 * 1024))
  } catch (err) {
    issues.push(`Failed to statfs ${params.diskPath}: ${String(err)}`)
  }
  if (freeMemMb < minFreeMemMb) {
    issues.push(`Insufficient free memory: ${freeMemMb}MB < ${minFreeMemMb}MB required`)
  }
  if (freeDiskMb < minFreeDiskMb) {
    issues.push(
      `Insufficient free disk on ${params.diskPath}: ${freeDiskMb}MB < ${minFreeDiskMb}MB required`
    )
  }
  return {
    ok: issues.length === 0,
    freeMemMb,
    minFreeMemMb,
    freeDiskMb,
    minFreeDiskMb,
    diskPath: params.diskPath,
    issues
  }
}

export async function probeTcpEndpoint(
  urlStr: string,
  timeoutMs = 3000
): Promise<{ alive: boolean; error?: string }> {
  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch (err) {
    return { alive: false, error: `Invalid URL: ${String(err)}` }
  }
  const host = parsed.hostname
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
  return new Promise((resolve) => {
    const sock = createConnection({ host, port })
    let settled = false
    const done = (result: { alive: boolean; error?: string }) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(result)
    }
    sock.setTimeout(timeoutMs, () =>
      done({ alive: false, error: `TCP connect timed out after ${timeoutMs}ms` })
    )
    sock.once('connect', () => done({ alive: true }))
    sock.once('error', (err) => done({ alive: false, error: err.message }))
  })
}

export type ElectronBuildMode = 'cloud' | 'local' | 'unknown'

/**
 * Infers whether the built Electron app under `electronDir` was compiled for cloud
 * (`VITE_LODY_PLATFORM=cloud`) or local mode by inspecting the renderer CSP header.
 */
export async function detectElectronBuildMode(electronDir: string): Promise<ElectronBuildMode> {
  const indexPath = join(electronDir, 'out/renderer/index.html')
  if (!existsSync(indexPath)) return 'unknown'
  const html = await readFile(indexPath, 'utf8').catch(() => '')
  if (!html) return 'unknown'
  if (
    html.includes('streams-api.loro.dev') ||
    html.includes('tokyo-streams.lody.ai') ||
    html.includes('streams-api-x.loro.dev')
  ) {
    return 'cloud'
  }
  return 'local'
}

export async function checkBackendLiveness(
  endpoints: ReadonlyArray<{ name: string; url: string }>,
  timeoutMs = 3000
): Promise<BackendLivenessResult> {
  const results = await Promise.all(
    endpoints.map(async (ep) => {
      const probe = await probeTcpEndpoint(ep.url, timeoutMs)
      return { name: ep.name, url: ep.url, ...probe }
    })
  )
  return {
    ok: results.every((r) => r.alive),
    endpoints: results
  }
}

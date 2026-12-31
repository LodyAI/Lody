import { existsSync as fsExistsSync } from 'node:fs'
import { join } from 'node:path'

export interface AppServerBinaryResolutionOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  readonly existsSync?: (path: string) => boolean
}

export function appServerBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'lody-app-server.exe' : 'lody-app-server'
}

/**
 * Finds `lody-app-server`: `LODY_APP_SERVER_BIN` first, then the copy the
 * Nightly/Canary packager stages beside the bundled `lody` in
 * `app.asar.unpacked/resources/cli`.
 */
export function resolveBundledAppServerBinary(
  options: AppServerBinaryResolutionOptions = {}
): string | null {
  const env = options.env ?? process.env
  const exists = options.existsSync ?? fsExistsSync
  const explicit = env['LODY_APP_SERVER_BIN']?.trim()
  if (explicit && exists(explicit)) return explicit
  const resourcesPath =
    options.resourcesPath ?? (process as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    const packaged = join(
      resourcesPath,
      'app.asar.unpacked',
      'resources',
      'cli',
      appServerBinaryName(options.platform)
    )
    if (exists(packaged)) return packaged
  }
  return null
}

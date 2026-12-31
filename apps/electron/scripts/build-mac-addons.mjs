import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Only stable C Node-API symbols are used. No Electron ABI rebuild or header download.
export function buildNotificationPermission(directory, arch) {
  return buildAddon(
    directory,
    arch,
    'notification_permission',
    'notifications/permission.m',
    'UserNotifications'
  )
}

export function buildWindowButtons(directory, arch) {
  return buildAddon(directory, arch, 'window_buttons', 'window-buttons/layout.m', 'AppKit')
}

function buildAddon(directory, arch, name, file, framework) {
  if (arch !== 'arm64' && arch !== 'x64') throw new Error(`Unsupported macOS architecture: ${arch}`)
  const slice = arch === 'x64' ? 'x86_64' : 'arm64'
  const output = path.join(directory, name + '.node')
  const source = fileURLToPath(new URL('../native/' + file, import.meta.url))
  mkdirSync(directory, { recursive: true })
  execFileSync('xcrun', [
    'clang',
    '-arch',
    slice,
    '-mmacosx-version-min=13.0',
    '-fobjc-arc',
    '-bundle',
    '-undefined',
    'dynamic_lookup',
    '-framework',
    'Foundation',
    '-framework',
    framework,
    '-I',
    path.resolve(path.dirname(process.execPath), '../include/node'),
    source,
    '-o',
    output
  ])
  execFileSync('lipo', [output, '-verify_arch', slice])
  return output
}

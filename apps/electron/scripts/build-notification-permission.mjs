import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Only stable C Node-API symbols are used. No Electron ABI rebuild or header download.
export function buildNotificationPermission(directory, arch) {
  if (arch !== 'arm64' && arch !== 'x64') throw new Error(`Unsupported macOS architecture: ${arch}`)
  const slice = arch === 'x64' ? 'x86_64' : 'arm64'
  const output = path.join(directory, 'notification_permission.node')
  const source = fileURLToPath(new URL('../native/notifications/permission.m', import.meta.url))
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
    'UserNotifications',
    '-I',
    path.resolve(path.dirname(process.execPath), '../include/node'),
    source,
    '-o',
    output
  ])
  execFileSync('lipo', [output, '-verify_arch', slice])
  return output
}

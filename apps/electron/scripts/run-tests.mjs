#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const nativeFlags = [
  '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
  '--experimental-strip-types',
  '--import',
  './scripts/node-test-ts-resolve.mjs'
]

// Each group shares transforms and module state. The large runtime suites retain
// separate processes and start first (longest-processing-time order) so a 4-worker
// runner avoids tailing on a slow suite started late.
export const ELECTRON_TEST_GROUPS = [
  {
    id: 'e2ee-runtime',
    flags: nativeFlags,
    files: ['src/main/services/e2ee-runtime.test.mjs']
  },
  {
    id: 'e2ee-account-runtime-part-3',
    flags: nativeFlags,
    files: ['src/main/services/e2ee-account-runtime-part-3.test.mjs']
  },
  {
    id: 'desktop',
    flags: [
      '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      '--experimental-strip-types',
      '--import',
      './scripts/node-test-ts-resolve.mjs'
    ],
    files: [
      'src/devbar.test.mjs',
      'src/main/auth-fetch.test.mjs',
      'src/main/auth-storage.test.mjs',
      'src/main/renderer-process-gone.test.mjs',
      'src/main/app-language-core.test.mjs',
      'src/main/desktop-log-core.test.mjs',
      'src/main/renderer-hang-watchdog.test.mjs',
      'src/main/close-focused-tab-or-window.test.mjs',
      'src/main/next-session-target.test.mjs',
      'src/main/window-shortcuts.test.mjs',
      'src/main/companion-window-policy.test.mjs',
      'src/main/today-window-lifecycle.test.mjs',
      'src/main/embed-frames.test.mjs',
      'src/main/context-menu-template.test.mjs',
      'src/main/window-persistence-core.test.mjs',
      'src/main/onboarding-launch-policy.test.mjs',
      'src/main/window-runtime-policy.test.mjs',
      'src/main/window-theme.test.mjs',
      'src/main/desktop-channel.test.mjs',
      'src/main/desktop-startup.test.mjs',
      'src/main/services/cli-service.test.mjs',
      'src/main/services/desktop-exclusion.test.mjs',
      'src/main/ipc/ipc-channel-list.test.mjs',
      'src/main/ipc/local-project-dispatch.test.mjs',
      'src/main/services/local-file-resource.test.mjs',
      'src/main/services/local-html-preview.test.mjs',
      'src/main/services/local-path-launcher-core.test.mjs',
      'src/main/services/mac-install-location-core.test.mjs',
      'src/main/services/shell-env.test.mjs',
      'src/main/services/native-session-read.test.mjs',
      'src/main/services/notification-delivery.test.mjs',
      'src/main/services/browser-cookie-import.test.mjs',
      'src/main/services/public-browser-state.test.mjs',
      'src/main/services/app-updater-linux-install.test.mjs',
      'src/main/services/app-updater-sparkle-policy.test.mjs',
      'src/main/services/app-updater-service.test.mjs',
      'src/main/services/loro-data-plane-relay.test.mjs',
      'src/main/services/storage-guard.test.mjs',
      'src/main/services/workspace-bundle-service.test.mjs',
      'src/main/app-server-bridge.test.mjs',
      'src/main/app-server-cutover-switch.test.mjs',
      'src/main/services/app-server-bridge-manager.test.mjs',
      'src/main/services/app-server-host-handlers.test.mjs',
      'src/main/services/app-server-runtime.test.mjs',
      'src/main/desktop-bootstrap.test.mjs',
      'src/main/services/next-pairing-input.test.mjs',
      'src/main/services/next-personal-pairing.test.mjs',
      'src/main/services/next-runtime-lifecycle.test.mjs',
      'src/main/services/window-badge-service.test.mjs',
      'src/main/services/sync-logs-export.test.mjs',
      'src/renderer/src/native-tab-behavior.test.mjs',
      'src/renderer/src/app-server-bridge-client.test.mjs',
      'src/renderer/src/app-server-canonical-client.test.mjs',
      'src/renderer/src/app-server-canonical-cloud.test.mjs',
      'src/renderer/src/app-server-canonical-doc.test.mjs',
      'src/renderer/src/app-server-doc-bridge.test.mjs',
      'src/renderer/src/app-server-recovery-banner.test.mjs',
      'src/renderer/src/app-server-wasm-loader.test.mjs',
      'src/renderer/src/app-server-workspace.test.mjs',
      'src/renderer/src/app-server-terminal-files.test.mjs',
      'src/renderer/renderer-csp.test.mjs',
      'src/renderer/src/auth-callback-transaction.test.mjs',
      'src/renderer/src/local-e2ee-repair-wizard.test.mjs',
      'src/renderer/src/renderer-error-reporting.test.mjs'
    ]
  },
  {
    id: 'e2ee-runtime-part-3',
    flags: nativeFlags,
    files: ['src/main/services/e2ee-runtime-part-3.test.mjs']
  },
  {
    id: 'e2ee-adapters',
    flags: nativeFlags,
    files: [
      'src/main/e2ee-custody.test.mjs',
      'src/main/services/e2ee-bootstrap.test.mjs',
      'src/main/services/e2ee-cloud-client.test.mjs',
      'src/main/services/e2ee-account-pairing.test.mjs',
      'src/main/services/e2ee-recovery-vault.test.mjs',
      'src/main/services/e2ee-passkey-macos.test.mjs'
    ]
  },
  {
    id: 'e2ee-runtime-part-2',
    flags: nativeFlags,
    files: ['src/main/services/e2ee-runtime-part-2.test.mjs']
  },
  {
    id: 'e2ee-account-runtime-part-2',
    flags: nativeFlags,
    files: ['src/main/services/e2ee-account-runtime-part-2.test.mjs']
  },
  {
    id: 'native-packaging',
    flags: [
      '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      '--experimental-strip-types',
      '--import',
      './scripts/node-test-ts-resolve.mjs'
    ],
    files: [
      'scripts/app-server-packaging.test.mjs',
      'scripts/build-next-wasm.test.mjs',
      'scripts/cli-native-deps.test.mjs',
      'scripts/rust-cli-packaging.test.mjs'
    ]
  },
  {
    id: 'e2ee-account-runtime',
    flags: nativeFlags,
    files: ['src/main/services/e2ee-account-runtime.test.mjs']
  },
  {
    id: 'vite-config',
    flags: [],
    files: ['scripts/electron.vite.test.config.test.mjs']
  }
]

export function isolationFlag(nodeVersion = process.versions.node) {
  return Number(nodeVersion.split('.')[0]) === 22
    ? '--experimental-test-isolation=none'
    : '--test-isolation=none'
}

export async function runElectronTests({
  run = runGroup,
  concurrency = Number(process.env.LODY_ELECTRON_TEST_CONCURRENCY) || 4
} = {}) {
  const pending = [...ELECTRON_TEST_GROUPS]
  const results = []
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (pending.length) {
        const group = pending.shift()
        results.push(await run(group))
      }
    })
  )
  return results.every(Boolean)
}

function runGroup(group) {
  const started = performance.now()
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [...group.flags, isolationFlag(), '--test', ...group.files],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        stdio: 'inherit'
      }
    )
    child.on('error', (error) => {
      console.error(error)
      resolve(false)
    })
    child.on('close', (code, signal) => {
      console.log(`[electron:${group.id}] ${(performance.now() - started).toFixed(0)}ms`)
      resolve(code === 0 && signal === null)
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = (await runElectronTests()) ? 0 : 1
}

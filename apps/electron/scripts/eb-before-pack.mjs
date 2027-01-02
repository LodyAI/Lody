import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  installSorbetTargetBinaries,
  installEmbeddedEsbuildBinary,
  installEmbeddedNativeRepoEngineBinding,
  installEmbeddedRoostBinding,
  installEmbeddedNodePtyBinding,
  installEmbeddedSqliteBinding,
  sqlitePrebuildFileName
} from './cli-native-deps.mjs'
import { withDesktopResourceProtocols } from './desktop-protocols.mjs'
import {
  resolveBuilderReleaseChannel,
  stageAppServerBinaryForTarget
} from './app-server-packaging.mjs'
import { assertPackagedCanonicalNextWasm } from './build-next-wasm.mjs'
import { stageRustCliBinaryForTarget } from './rust-cli-packaging.mjs'
import { validateIcns } from './validate-mac-icon.mjs'
import { NEXT_TEST_CHANNEL, NEXT_TEST_IDENTITY } from '../next-test-identity.mjs'

// electron-builder Arch enum (electron-builder/out/index Arch).
const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }

// Extend the normalized root filter. A platform-specific files list creates a
// second app matcher that can bypass the root exclusions and collect dist/.
export function selectMainSqlitePrebuild(config, target) {
  const root = config.files.find((set) => !set.from && !set.to)
  const prefix = '!node_modules/better-sqlite3/prebuilds/!('
  // A single builder invocation can reuse this config for several targets.
  root.filter = [
    ...root.filter.filter((pattern) => !pattern.startsWith(prefix)),
    `${prefix}${sqlitePrebuildFileName(target)})`
  ]
}

/**
 * Swaps the embedded CLI native bindings to the packaging target's
 * platform/arch before files are copied. Required because one electron-builder
 * invocation can pack several arches (`--mac --arm64 --x64`) from the same
 * resources/ staging dir.
 */
export default async function beforePack(context) {
  // Applied to the resolved configuration, including channel-specific overrides.
  context.packager.config.protocols = withDesktopResourceProtocols(
    context.packager.config.protocols
  )
  const archName = ARCH_NAMES[context.arch]
  const platform = context.electronPlatformName === 'mas' ? 'darwin' : context.electronPlatformName
  if (!archName || archName === 'universal') {
    throw new Error(
      `Unsupported packaging arch ${String(context.arch)} for the embedded CLI sqlite binding; ` +
        `universal builds would need one binding per slice.`
    )
  }
  if (platform === 'darwin') {
    // Fail packaging loudly if build/icon.icns is malformed (issue #2887):
    // every PNG chunk must carry the pixel size its OSType slot requires.
    const icnsPath = fileURLToPath(new URL('../build/icon.icns', import.meta.url))
    const { problems, report } = validateIcns(icnsPath)
    console.log(report.join('\n'))
    if (problems.length > 0) {
      throw new Error(
        `build/icon.icns is invalid (${problems.length} problem(s)). ` +
          `Regenerate with: python3 scripts/pad-mac-icon.py\n  ${problems.join('\n  ')}`
      )
    }
    console.log(`[icon.icns] validated ${path.basename(icnsPath)}`)
  }
  installSorbetTargetBinaries({ platform, arch: archName })
  selectMainSqlitePrebuild(context.packager.config, { platform, arch: archName })
  installEmbeddedSqliteBinding({ platform, arch: archName })
  installEmbeddedNodePtyBinding({ platform, arch: archName })
  installEmbeddedEsbuildBinary({ platform, arch: archName })
  installEmbeddedNativeRepoEngineBinding({ platform, arch: archName })
  installEmbeddedRoostBinding({ platform, arch: archName })
  const rustStage = stageRustCliBinaryForTarget({ platform, arch: archName })
  if (rustStage.staged) {
    console.log(`[rust-cli] staged ${rustStage.binaryName} (${platform}-${archName})`)
    if (rustStage.stripError) {
      console.log(
        `::warning::strip failed, packaging an unstripped lody for ${platform}-${archName}: ${rustStage.stripError}`
      )
    }
  }
  const releaseChannel = resolveBuilderReleaseChannel(context.packager.config)
  if (releaseChannel === NEXT_TEST_CHANNEL) {
    const cfg = context.packager.config
    if (cfg.appId !== NEXT_TEST_IDENTITY.appId) {
      throw new Error(
        `[next-test] beforePack isolation check failed: appId=${JSON.stringify(cfg.appId)}, expected ${JSON.stringify(NEXT_TEST_IDENTITY.appId)}`
      )
    }
    if (cfg.productName !== NEXT_TEST_IDENTITY.productName) {
      throw new Error(
        `[next-test] beforePack isolation check failed: productName=${JSON.stringify(cfg.productName)}, expected ${JSON.stringify(NEXT_TEST_IDENTITY.productName)}`
      )
    }
    if (Array.isArray(cfg.protocols) && cfg.protocols.length > 0) {
      throw new Error(
        `[next-test] beforePack isolation check failed: protocols must be empty (found ${JSON.stringify(cfg.protocols)})`
      )
    }
    if (cfg.publish != null && !(Array.isArray(cfg.publish) && cfg.publish.length === 0)) {
      throw new Error(
        `[next-test] beforePack isolation check failed: publish must be null/empty (auto-update disabled)`
      )
    }
  }
  const appServerStage = stageAppServerBinaryForTarget({
    platform,
    arch: archName,
    channel: releaseChannel,
    version:
      context.packager.config?.extraMetadata?.lodyBuild?.version ??
      context.packager.appInfo?.version
  })
  if (appServerStage.staged) {
    console.log(`[app-server] staged ${appServerStage.binaryName} (${platform}-${archName})`)
  } else if (appServerStage.missing) {
    throw new Error(
      `[app-server] lody-app-server was not built for ${releaseChannel} ${platform}-${archName}; refusing to package without it`
    )
  }
  const builtRendererAssetsDir = fileURLToPath(new URL('../out/renderer/assets', import.meta.url))
  const nextWasmPreCheck = assertPackagedCanonicalNextWasm({
    assetsDir: builtRendererAssetsDir,
    channel: releaseChannel
  })
  if (nextWasmPreCheck.present) {
    console.log(
      `[next-wasm] pre-pack verified ${nextWasmPreCheck.jsFileName} + ${nextWasmPreCheck.wasmFileName} (${nextWasmPreCheck.wasmByteLength} bytes)`
    )
  }
}

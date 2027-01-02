import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  installEmbeddedKoffiBinding,
  installEmbeddedNodePtyBinding,
  installEmbeddedEsbuildBinary,
  installEmbeddedNativeRepoEngineBinding,
  installEmbeddedRoostBinding,
  installEmbeddedSqliteBinding,
  installSorbetTargetBinaries,
  stageCliRuntimePackages
} from './cli-native-deps.mjs'
import { defaultRepoRoot, stageRustCliBinaryForTarget } from './rust-cli-packaging.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const defaultSourceDir = path.resolve(__dirname, '../../cli/dist')
const defaultDestDir = path.resolve(__dirname, '../resources/cli')
const defaultCliPackagePath = path.resolve(__dirname, '../../cli/package.json')
const defaultRoostDestDir = path.resolve(__dirname, '../resources/roost')

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

function copyDir(fromDir, toDir) {
  ensureDir(toDir)
  const entries = fs.readdirSync(fromDir, { withFileTypes: true })
  for (const entry of entries) {
    const fromPath = path.join(fromDir, entry.name)
    const toPath = path.join(toDir, entry.name)
    if (entry.isDirectory()) {
      copyDir(fromPath, toPath)
      continue
    }
    if (entry.name.endsWith('.map')) {
      continue
    }
    fs.copyFileSync(fromPath, toPath)
  }
}

function writeCliPackageMetadata(cliPackagePath, destDir) {
  const cliPackage = JSON.parse(fs.readFileSync(cliPackagePath, 'utf8'))
  const provenancePath = path.join(destDir, 'lody-desktop-build.json')
  let version = cliPackage.version || '0.0.0'
  if (fs.existsSync(provenancePath)) {
    const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'))
    version = typeof provenance?.version === 'string' ? provenance.version.trim() : ''
    if (!version) {
      throw new Error(`Invalid lody-desktop-build.json in ${destDir}: missing version`)
    }
  }
  const metadata = {
    name: cliPackage.name || 'lody',
    version,
    private: true,
    type: 'module',
    main: 'index.js'
  }
  fs.writeFileSync(path.join(destDir, 'package.json'), `${JSON.stringify(metadata, null, 2)}\n`)
}

export async function syncCliDist({
  sourceDir = defaultSourceDir,
  destDir = defaultDestDir,
  cliPackagePath = defaultCliPackagePath,
  roostDestDir = defaultRoostDestDir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  repoRoot = defaultRepoRoot,
  skipNativeDeps = false
} = {}) {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(
      `CLI dist not found at ${sourceDir}. Run \`pnpm --dir apps/cli run build\` first.`
    )
  }

  fs.rmSync(destDir, { recursive: true, force: true })
  copyDir(sourceDir, destDir)
  writeCliPackageMetadata(cliPackagePath, destDir)

  // Stage the host Rust binary if built/available (non-fatal here because cross-arch
  // builds only compile the target arch, which eb-before-pack stages per target).
  const rustResult = stageRustCliBinaryForTarget({
    platform,
    arch,
    destDir,
    env,
    repoRoot,
    required: false,
    allowDebugFallback: false,
    // Development copy; eb-before-pack re-stages (and strips) it for every package.
    stripDebug: false
  })

  if (!skipNativeDeps) {
    // The CLI bundle keeps native addons external, so the embedded copy needs
    // resources/cli/node_modules plus the per-platform prebuilt bindings. The host
    // platform/arch bindings staged here make local `electron-vite preview` and
    // same-arch packaging work; electron-builder's beforePack hook re-stages bindings
    // per packaging target (mac release builds both arm64 and x64).
    fs.rmSync(roostDestDir, { recursive: true, force: true })
    await stageCliRuntimePackages()
    installSorbetTargetBinaries({ platform, arch })
    installEmbeddedSqliteBinding({ platform, arch })
    installEmbeddedNodePtyBinding({ platform, arch })
    installEmbeddedKoffiBinding({ platform, arch })
    installEmbeddedEsbuildBinary({ platform, arch })
    installEmbeddedNativeRepoEngineBinding({ platform, arch })
    installEmbeddedRoostBinding({ platform, arch })
  }

  console.log(
    `Synced CLI dist to ${destDir}${rustResult.staged ? ` (with Rust CLI ${rustResult.binaryName})` : ''}`
  )
  return { destDir, rustResult }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await syncCliDist()
}

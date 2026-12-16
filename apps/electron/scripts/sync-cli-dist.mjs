import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  installEmbeddedNodePtyBinding,
  installEmbeddedKeyringBinding,
  installEmbeddedEsbuildBinary,
  installEmbeddedNativeRepoEngineBinding,
  installEmbeddedRoostBinding,
  installEmbeddedSqliteBinding,
  installSorbetTargetBinaries,
  stageCliRuntimePackages
} from './cli-native-deps.mjs'
import { stageRustCli } from './cli-rust-binary.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const sourceDir = path.resolve(__dirname, '../../cli/dist')
const destDir = path.resolve(__dirname, '../resources/cli')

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

function writeCliPackageMetadata() {
  const cliPackage = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../cli/package.json'), 'utf8')
  )
  const metadata = {
    name: cliPackage.name || 'lody',
    version: cliPackage.version || '0.0.0',
    private: true,
    type: 'module',
    main: 'index.js'
  }
  fs.writeFileSync(path.join(destDir, 'package.json'), `${JSON.stringify(metadata, null, 2)}\n`)
}

if (!fs.existsSync(sourceDir)) {
  throw new Error(
    `CLI dist not found at ${sourceDir}. Run \`pnpm --dir apps/cli run build\` first.`
  )
}

fs.rmSync(destDir, { recursive: true, force: true })
copyDir(sourceDir, destDir)
writeCliPackageMetadata()
stageRustCli({ platform: process.platform, arch: process.arch }, { dir: destDir, hostSync: true })

// The CLI bundle keeps native addons external, so the embedded copy needs
// resources/cli/node_modules plus the per-platform prebuilt bindings. The host
// platform/arch bindings staged here make local `electron-vite preview` and
// same-arch packaging work; electron-builder's beforePack hook re-stages bindings
// per packaging target (mac release builds both arm64 and x64).
fs.rmSync(path.resolve(__dirname, '../resources/roost'), { recursive: true, force: true })
await stageCliRuntimePackages()
installSorbetTargetBinaries({ platform: process.platform, arch: process.arch })
installEmbeddedSqliteBinding({ platform: process.platform, arch: process.arch })
installEmbeddedNodePtyBinding({ platform: process.platform, arch: process.arch })
installEmbeddedKeyringBinding({ platform: process.platform, arch: process.arch })
installEmbeddedEsbuildBinary({ platform: process.platform, arch: process.arch })
installEmbeddedNativeRepoEngineBinding({ platform: process.platform, arch: process.arch })
installEmbeddedRoostBinding({ platform: process.platform, arch: process.arch })

console.log(`Synced CLI dist to ${destDir}`)

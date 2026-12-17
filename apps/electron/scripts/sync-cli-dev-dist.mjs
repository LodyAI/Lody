import { createHash } from 'node:crypto'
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

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const sourceDir = path.resolve(__dirname, '../../cli/dist-dev')
const destDir = path.resolve(__dirname, '../resources/cli')
const cliPackagePath = path.resolve(__dirname, '../../cli/package.json')
const ossRoot = path.resolve(__dirname, '../../..')
const nativeDepsScriptPath = path.resolve(__dirname, './cli-native-deps.mjs')
const nativeStampPath = path.join(destDir, '.native-deps-stamp.json')
const roostDestDir = path.resolve(__dirname, '../resources/roost')

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

function collectFiles(rootDir, currentDir = rootDir, result = new Map()) {
  if (!fs.existsSync(currentDir)) return result
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (
      currentDir === rootDir &&
      (entry.name === 'node_modules' || entry.name === '.native-deps-stamp.json')
    ) {
      continue
    }
    const fullPath = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      collectFiles(rootDir, fullPath, result)
      continue
    }
    if (entry.name.endsWith('.map')) continue
    result.set(path.relative(rootDir, fullPath), fullPath)
  }
  return result
}

function syncBundleFiles(fromDir, toDir) {
  ensureDir(toDir)
  const sourceFiles = collectFiles(fromDir)
  const destFiles = collectFiles(toDir)

  for (const [relPath, destPath] of destFiles) {
    if (relPath === 'package.json') continue
    if (!sourceFiles.has(relPath)) {
      fs.rmSync(destPath, { force: true })
    }
  }

  for (const [relPath, srcPath] of sourceFiles) {
    const dstPath = path.join(toDir, relPath)
    ensureDir(path.dirname(dstPath))
    fs.copyFileSync(srcPath, dstPath)
  }
}

function writeCliPackageMetadata() {
  const cliPackage = JSON.parse(fs.readFileSync(cliPackagePath, 'utf8'))
  const metadata = {
    name: cliPackage.name || 'lody',
    version: cliPackage.version || '0.0.0',
    private: true,
    type: 'module',
    main: 'index.js'
  }
  const content = `${JSON.stringify(metadata, null, 2)}\n`
  const target = path.join(destDir, 'package.json')
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content) {
    fs.writeFileSync(target, content)
  }
}

function computeNativeStamp() {
  const cliPackage = JSON.parse(fs.readFileSync(cliPackagePath, 'utf8'))
  const hash = createHash('sha256')
  hash.update(`${process.platform}:${process.arch}:${process.versions.node}\n`)
  hash.update(JSON.stringify(cliPackage.dependencies ?? {}))
  hash.update(fs.readFileSync(nativeDepsScriptPath))
  for (const lockfile of [
    path.join(ossRoot, 'pnpm-workspace.yaml'),
    path.join(ossRoot, 'pnpm-lock.yaml'),
    path.resolve(ossRoot, '../pnpm-workspace.yaml'),
    path.resolve(ossRoot, '../pnpm-lock.yaml')
  ]) {
    if (fs.existsSync(lockfile)) {
      const stat = fs.statSync(lockfile)
      hash.update(`${lockfile}:${stat.size}:${Math.trunc(stat.mtimeMs)}\n`)
    }
  }
  return hash.digest('hex')
}

function hasValidNativeStaging(expectedStamp) {
  if (!fs.existsSync(path.join(destDir, 'node_modules'))) return false
  if (!fs.existsSync(roostDestDir)) return false
  if (!fs.existsSync(nativeStampPath)) return false
  try {
    const parsed = JSON.parse(fs.readFileSync(nativeStampPath, 'utf8'))
    return parsed?.stamp === expectedStamp
  } catch {
    return false
  }
}

if (!fs.existsSync(sourceDir)) {
  throw new Error(
    `CLI dist-dev not found at ${sourceDir}. Run \`pnpm --dir apps/cli run dev:build\` first.`
  )
}

const forceNative =
  process.argv.includes('--force-native') || process.env.LODY_FORCE_CLI_NATIVE_SYNC === '1'
const expectedStamp = computeNativeStamp()
const reuseNative = !forceNative && hasValidNativeStaging(expectedStamp)

if (!reuseNative) {
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.rmSync(path.resolve(__dirname, '../resources/roost'), { recursive: true, force: true })
}

syncBundleFiles(sourceDir, destDir)
writeCliPackageMetadata()

if (!reuseNative) {
  await stageCliRuntimePackages()
  installSorbetTargetBinaries({ platform: process.platform, arch: process.arch })
  installEmbeddedSqliteBinding({ platform: process.platform, arch: process.arch })
  installEmbeddedNodePtyBinding({ platform: process.platform, arch: process.arch })
  installEmbeddedKeyringBinding({ platform: process.platform, arch: process.arch })
  installEmbeddedEsbuildBinary({ platform: process.platform, arch: process.arch })
  installEmbeddedNativeRepoEngineBinding({ platform: process.platform, arch: process.arch })
  installEmbeddedRoostBinding({ platform: process.platform, arch: process.arch })
  fs.writeFileSync(
    nativeStampPath,
    `${JSON.stringify({ stamp: expectedStamp, platform: process.platform, arch: process.arch }, null, 2)}\n`
  )
}

console.log(`Synced CLI dist-dev to ${destDir}${reuseNative ? ' (reused staged native deps)' : ''}`)

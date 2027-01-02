import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The embedded CLI bundle (resources/cli/index.js) keeps native addons external
// so the packaged app must ship those packages plus their runtime require-chain
// under resources/cli/node_modules, where Node resolution from index.js finds
// them. Both bindings are N-API addons, so one prebuilt binary per platform/arch
// loads under Node and under Electron alike (the CLI runs via
// ELECTRON_RUN_AS_NODE inside the app binary) — no ABI-specific rebuild.
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const electronAppRoot = path.resolve(__dirname, '..')
const cliAppRoot = process.env.LODY_CLI_SOURCE_ROOT
  ? path.resolve(process.env.LODY_CLI_SOURCE_ROOT)
  : path.resolve(electronAppRoot, '../cli')
const require = createRequire(import.meta.url)

// Mirror of the published CLI's runtime dependencies (enforced by
// apps/cli/scripts/check-published-bundle-imports.js): the bundle keeps
// better-sqlite3 and node-pty external, and worker_threads pools
// require.resolve('loro-crdt') at module scope to hand workers a real on-disk
// package (workers cannot share the wasm module inlined into the bundle).
// better-sqlite3 >=13 has no runtime require-chain of its own (node-addon-api is
// build-time only); its prebuilt binaries live in `prebuilds/<platform>-<arch>.node`
// inside the package and are staged per packaging target by
// installEmbeddedSqliteBinding, so the whole 8-platform set never ships.
// @lydell/node-pty's own binding lives in a sibling per-platform package
// (@lydell/node-pty-<platform>-<arch>) that it pulls in through optionalDependencies,
// so a package manager only installs the host's. It is staged per packaging target by
// installEmbeddedNodePtyBinding instead of being listed here.
// Each entry resolves from its dependent's real directory because pnpm's
// strict layout exposes transitive deps only next to the package that
// declares them (.pnpm/<pkg>/node_modules/<dep>), not under apps/cli.
const CLI_RUNTIME_PACKAGE_CHAIN = [
  { name: '@loro-dev/roost-node', from: 'cli', entry: '@loro-dev/roost-node/native' },
  { name: '@loro-dev/loro-repo-engine', from: 'cli' },
  { name: 'better-sqlite3', from: 'cli' },
  { name: 'loro-crdt', from: 'cli' },
  { name: '@lydell/node-pty', from: 'cli' },
  // tinypool drives the diff line-count worker pool; it stays external because it
  // resolves its own entry/worker.js relative to its package dir. Pure JS, no deps.
  { name: 'esbuild', from: 'cli' },
  { name: 'zod', from: 'cli' },
  { name: 'tinypool', from: 'cli' }
]

// Top-level package dirs that are never needed at runtime (C++ sources, the
// sqlite amalgamation, node-gyp output). `prebuilds/` is excluded here on
// purpose: better-sqlite3 ships every platform's binary (~17 MB) and
// installEmbeddedSqliteBinding copies back only the packaging target's.
const EXCLUDED_PACKAGE_DIRS = new Set([
  'build',
  'deps',
  'src',
  'prebuilds',
  'bin',
  'docs',
  'benchmark',
  'test',
  'node_modules'
])
export const stagedCliDir = process.env.LODY_CLI_STAGING_DIR
  ? path.resolve(process.env.LODY_CLI_STAGING_DIR)
  : path.join(electronAppRoot, 'resources', 'cli')
export const stagedNodeModulesDir = path.join(stagedCliDir, 'node_modules')
export const stagedSqliteDir = path.join(stagedNodeModulesDir, 'better-sqlite3')
export const stagedNodePtyDir = path.join(stagedNodeModulesDir, '@lydell', 'node-pty')
export const stagedRoostDir = path.join(stagedNodeModulesDir, '@loro-dev', 'roost-node')

export function roostPrebuildFileName({ platform, arch }) {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
    throw new Error(`No Roost native binding for ${platform}-${arch}`)
  }
  const suffix = platform === 'linux' ? '-gnu' : platform === 'win32' ? '-msvc' : ''
  return `roost.${platform}-${arch}${suffix}.node`
}

export function stagedRoostBindingPath(target) {
  return path.join(stagedRoostDir, roostPrebuildFileName(target))
}

// Keep the client's relative Worker and binding paths; ship one target prebuild.
export function installEmbeddedRoostBinding(target) {
  const sourceDir = resolvePackageDir(
    '@loro-dev/roost-node',
    cliAppRoot,
    '@loro-dev/roost-node/native'
  )
  stageRoostBinding(sourceDir, stagedRoostDir, target)
}

export function stageRoostBinding(
  sourceDir,
  destinationDir,
  target,
  { fetchBinaryPackage = fetchNativeBinaryPackage } = {}
) {
  const name = roostPrebuildFileName(target)
  if (
    !fs.existsSync(path.join(destinationDir, 'client.mjs')) ||
    !fs.existsSync(path.join(sourceDir, 'package.json'))
  ) {
    throw new Error(
      `Roost native runtime for ${target.platform}-${target.arch} is missing; run pnpm install and sync:cli`
    )
  }
  let source = path.join(sourceDir, name)
  let downloaded
  try {
    if (!fs.existsSync(source)) {
      const packageName = `@loro-dev/roost-node-${name.slice('roost.'.length, -'.node'.length)}`
      const metadata = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'))
      const version = metadata.optionalDependencies?.[packageName]
      if (!version || version !== metadata.version) {
        throw new Error(
          `Roost native runtime for ${target.platform}-${target.arch} is missing an exact platform dependency`
        )
      }
      let platformDir
      try {
        platformDir = resolvePackageDir(packageName, sourceDir)
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error
        downloaded = fetchBinaryPackage(packageName, version)
        platformDir = downloaded.packageDir
      }
      const platform = JSON.parse(fs.readFileSync(path.join(platformDir, 'package.json'), 'utf8'))
      if (platform.name !== packageName || platform.version !== version) {
        throw new Error(
          `Roost platform package version mismatch: expected ${packageName}@${version}`
        )
      }
      source = path.join(platformDir, name)
      if (!fs.existsSync(source))
        throw new Error(`Roost platform package ${packageName}@${version} is missing ${name}`)
    }
    // Resolve and read the complete replacement before touching the working runtime.
    const binary = fs.readFileSync(source)
    fs.writeFileSync(path.join(destinationDir, name), binary)
    for (const entry of fs.readdirSync(destinationDir)) {
      if (entry.endsWith('.node') && entry !== name) fs.rmSync(path.join(destinationDir, entry))
    }
  } finally {
    downloaded?.cleanup()
  }
}

/**
 * better-sqlite3 >=13 resolves `prebuilds/<target>.node` from process.platform/arch
 * (lib/binding.js). Electron only ships glibc Linux builds, so the `linuxmusl-*`
 * variants that package also carries are never the right target here.
 */
export function sqlitePrebuildFileName({ platform, arch }) {
  return `${platform}-${arch}.node`
}

export function stagedSqliteBindingPath(target) {
  return path.join(stagedSqliteDir, 'prebuilds', sqlitePrebuildFileName(target))
}

/** Sibling package @lydell/node-pty requires the binding from, keyed by target. */
export function nodePtyBinaryPackageName({ platform, arch }) {
  return `@lydell/node-pty-${platform}-${arch}`
}

const napiTargetSuffix = ({ platform, arch }) =>
  `${platform}-${arch}${platform === 'linux' ? '-gnu' : platform === 'win32' ? '-msvc' : ''}`

export function nativeRepoEngineBinaryPackageName(target) {
  return `@loro-dev/loro-repo-engine-${napiTargetSuffix(target)}`
}

/** Stages a napi-rs wrapper's exact-version platform package for the target. */
function installEmbeddedNapiBinding(wrapperName, packageName, target) {
  const wrapper = resolvePackageDir(wrapperName, cliAppRoot)
  const metadata = JSON.parse(fs.readFileSync(path.join(wrapper, 'package.json'), 'utf8'))
  const version = metadata.optionalDependencies?.[packageName]
  if (!version) throw new Error(`No ${wrapperName} binary for ${target.platform}-${target.arch}`)
  const [scopeName, wrapperBase] = wrapperName.split('/')
  const scope = path.join(stagedNodeModulesDir, scopeName)
  fs.mkdirSync(scope, { recursive: true })
  for (const entry of fs.readdirSync(scope)) {
    if (entry.startsWith(`${wrapperBase}-`))
      fs.rmSync(path.join(scope, entry), { recursive: true, force: true })
  }
  const sibling = path.join(path.dirname(wrapper), packageName.slice(scopeName.length + 1))
  const installed = fs.existsSync(path.join(sibling, 'package.json')) ? sibling : undefined
  const downloaded = installed ? undefined : fetchNativeBinaryPackage(packageName, version)
  try {
    copyPackageDir(
      installed ?? downloaded.packageDir,
      path.join(stagedNodeModulesDir, ...packageName.split('/')),
      { isTopLevel: false }
    )
  } finally {
    downloaded?.cleanup()
  }
}

export function installEmbeddedEsbuildBinary({ platform, arch }) {
  const wrapper = resolvePackageDir('esbuild', cliAppRoot)
  stageEsbuildBinary(wrapper, path.join(stagedNodeModulesDir, '@esbuild'), { platform, arch })
}

export function stageEsbuildBinary(
  wrapper,
  scope,
  { platform, arch },
  fetchPackage = fetchNativeBinaryPackage
) {
  const name = `@esbuild/${platform}-${arch}`
  const version = JSON.parse(fs.readFileSync(path.join(wrapper, 'package.json'), 'utf8'))
    .optionalDependencies[name]
  if (!version) throw new Error(`Unsupported esbuild target: ${name}`)
  const binary = platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'
  const installed = path.join(path.dirname(wrapper), name)
  const downloaded = fs.existsSync(path.join(installed, binary))
    ? undefined
    : fetchPackage(name, version)
  try {
    const source = downloaded?.packageDir ?? installed
    const metadata = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'))
    if (
      metadata.name !== name ||
      metadata.version !== version ||
      !fs.existsSync(path.join(source, binary))
    )
      throw new Error(`Invalid esbuild binary package: ${name}@${version}`)
    fs.rmSync(scope, { recursive: true, force: true })
    fs.cpSync(source, path.join(scope, `${platform}-${arch}`), {
      recursive: true,
      dereference: true
    })
  } finally {
    downloaded?.cleanup()
  }
}

export function installEmbeddedNativeRepoEngineBinding(target) {
  installEmbeddedNapiBinding(
    '@loro-dev/loro-repo-engine',
    nativeRepoEngineBinaryPackageName(target),
    target
  )
}

export function stagedNodePtyBinaryDir({ platform, arch }) {
  return path.join(stagedNodeModulesDir, '@lydell', `node-pty-${platform}-${arch}`)
}

/**
 * Windows drives the pty through ConPTY (`windowsPtyAgent.js` requires `conpty.node`);
 * every other platform forks a pty directly (`unixTerminal.js` requires `pty.node`).
 * There is no `pty.node` in the win32 packages at all.
 */
export function nodePtyBindingFileName({ platform }) {
  return platform === 'win32' ? 'conpty.node' : 'pty.node'
}

export function stagedNodePtyBindingPath({ platform, arch }) {
  return path.join(
    stagedNodePtyBinaryDir({ platform, arch }),
    'prebuilds',
    `${platform}-${arch}`,
    nodePtyBindingFileName({ platform })
  )
}

/** macOS forks the pty through this helper binary; other platforms never read it. */
export function stagedNodePtySpawnHelperPath({ platform, arch }) {
  return path.join(
    stagedNodePtyBinaryDir({ platform, arch }),
    'prebuilds',
    `${platform}-${arch}`,
    'spawn-helper'
  )
}

function resolvePackageDir(packageName, fromDir, entry = packageName) {
  const resolveOptions = { paths: [fromDir] }
  try {
    // Packages with no `exports` map expose package.json directly.
    return path.dirname(require.resolve(`${packageName}/package.json`, resolveOptions))
  } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
    // Restricted exports need a public entry. Roost's root is import-only;
    // its explicit ./native export also supports require.resolve.
    let dir = path.dirname(require.resolve(entry, resolveOptions))
    while (!fs.existsSync(path.join(dir, 'package.json'))) {
      const parent = path.dirname(dir)
      if (parent === dir) {
        throw new Error(`Cannot resolve the package root of ${packageName} from ${fromDir}.`)
      }
      dir = parent
    }
    return dir
  }
}

const PRUNED_CLOSURE_FILE_PATTERN = /\.(?:d\.[cm]?ts|map)$/i
const PRUNED_PACKAGE_FILE_PATTERN = /\.(?:md|markdown|map|d\.[cm]?ts)$/i

function resolveInstalledPackageDir(packageName, fromDir) {
  const search = createRequire(path.join(fromDir, 'package.json')).resolve.paths(packageName) ?? []
  const manifest = search
    .map((root) => path.join(root, packageName, 'package.json'))
    .find((file) => fs.existsSync(file))
  return manifest ? fs.realpathSync(path.dirname(manifest)) : undefined
}

function copyDirDereferenced(fromDir, toDir, filter) {
  fs.cpSync(fromDir, toDir, {
    recursive: true,
    dereference: true,
    ...(filter ? { filter } : {})
  })
}

function stageMinifiedEffectDist(sourceDir, destinationDir, esbuild, rootDir = sourceDir) {
  fs.mkdirSync(destinationDir, { recursive: true })
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (sourceDir === rootDir && entry.isDirectory() && entry.name === 'http-api') continue
    const srcPath = path.join(sourceDir, entry.name)
    const destPath = path.join(destinationDir, entry.name)
    if (entry.isDirectory()) {
      stageMinifiedEffectDist(srcPath, destPath, esbuild, rootDir)
      continue
    }
    if (PRUNED_CLOSURE_FILE_PATTERN.test(entry.name)) continue
    if (entry.name.endsWith('.js')) {
      const minified = esbuild.transformSync(fs.readFileSync(srcPath, 'utf8'), {
        minify: true,
        loader: 'js',
        format: 'esm',
        target: 'node22'
      }).code
      fs.writeFileSync(destPath, minified)
    } else {
      fs.copyFileSync(srcPath, destPath)
    }
  }
}

function copyFileIfPresent(sourcePath, destinationPath) {
  if (!fs.existsSync(sourcePath)) return false
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true })
  fs.copyFileSync(sourcePath, destinationPath)
  return true
}

function copyPackageDir(fromDir, toDir, { isTopLevel }) {
  fs.mkdirSync(toDir, { recursive: true })
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const fromPath = path.join(fromDir, entry.name)
    const toPath = path.join(toDir, entry.name)
    if (entry.isDirectory()) {
      if (isTopLevel && EXCLUDED_PACKAGE_DIRS.has(entry.name)) {
        continue
      }
      copyPackageDir(fromPath, toPath, { isTopLevel: false })
      continue
    }
    if (!entry.isFile()) continue
    if (PRUNED_PACKAGE_FILE_PATTERN.test(entry.name)) continue
    fs.copyFileSync(fromPath, toPath)
  }
}

export function stageLoroRuntimePackage(fromDir, toDir) {
  // CLI workers resolve the Node entry, which loads its adjacent WASM. Browser,
  // bundler, web and base64 distributions belong to renderer builds, not here.
  fs.mkdirSync(toDir, { recursive: true })
  for (const name of ['package.json', 'LICENSE']) {
    fs.copyFileSync(path.join(fromDir, name), path.join(toDir, name))
  }
  copyPackageDir(path.join(fromDir, 'nodejs'), path.join(toDir, 'nodejs'), {
    isTopLevel: false
  })
}

function loadEsbuild(sourceRoot) {
  try {
    return createRequire(path.join(sourceRoot, 'package.json'))('esbuild')
  } catch {
    return createRequire(path.join(cliAppRoot, 'package.json'))('esbuild')
  }
}

function collectSorbetEntryPoints(sorbetDir, sorbetPkg) {
  const required = ['stdio-cli.js', 'acp-service.js', 'index.js']
  const entryPoints = {}
  for (const file of required) {
    const fullPath = path.join(sorbetDir, 'dist', file)
    if (!fs.existsSync(fullPath)) {
      throw new Error(`@sorbetai/acp runtime entrypoint is missing: ${fullPath}`)
    }
    entryPoints[file.replace(/\.js$/u, '')] = fullPath
  }

  const addExportTarget = (target) => {
    if (typeof target !== 'string') return
    if (!target.startsWith('./dist/') || !target.endsWith('.js')) return
    const relFromDist = target.slice('./dist/'.length)
    if (
      relFromDist === 'filesystem-worker.js' ||
      relFromDist === 'image-worker.js' ||
      relFromDist.startsWith('plugin/')
    )
      return
    const fullPath = path.join(sorbetDir, target)
    if (fs.existsSync(fullPath)) {
      entryPoints[relFromDist.replace(/\.js$/u, '')] = fullPath
    }
  }

  for (const spec of Object.values(sorbetPkg.exports ?? {})) {
    if (typeof spec === 'string') {
      addExportTarget(spec)
    } else if (spec && typeof spec === 'object') {
      addExportTarget(spec.import)
      addExportTarget(spec.default)
    }
  }

  return { entryPoints }
}

const JS_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/u
const SORBET_SINGLETON_PACKAGES = new Set(['@earendil-works/pi-ai', 'openai', 'undici'])
const SORBET_DUPLICATE_CHUNK_MIN_BYTES = 4096

function isCommonJsFile(filePath) {
  if (filePath.endsWith('.cjs')) return true
  if (filePath.endsWith('.mjs')) return false
  if (!filePath.endsWith('.js')) return false
  let dir = path.dirname(filePath)
  while (true) {
    const manifestPath = path.join(dir, 'package.json')
    if (fs.existsSync(manifestPath)) {
      return JSON.parse(fs.readFileSync(manifestPath, 'utf8')).type !== 'module'
    }
    const parent = path.dirname(dir)
    if (parent === dir) return true
    dir = parent
  }
}

function discoverCjsNamedExports(realPath, cache) {
  if (cache.has(realPath)) return cache.get(realPath)
  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'const mod = await import(process.argv[1]); process.stdout.write(JSON.stringify(Object.keys(mod)));',
      pathToFileURL(realPath).href
    ],
    { encoding: 'utf8', timeout: 15000 }
  )
  if (probe.error || probe.status !== 0) {
    const detail = [probe.error?.message, probe.stderr, probe.stdout].filter(Boolean).join('\n')
    throw new Error(`Failed to inspect CJS dynamic-import exports for ${realPath}:\n${detail}`)
  }
  const names = JSON.parse(probe.stdout).filter(
    (name) =>
      name !== 'default' &&
      name !== 'module.exports' &&
      name !== '__esModule' &&
      JS_IDENTIFIER_PATTERN.test(name)
  )
  cache.set(realPath, names)
  return names
}

function createCjsDynamicImportInteropPlugin() {
  const exportsCache = new Map()
  return {
    name: 'sorbet-cjs-dynamic-import-interop',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind !== 'dynamic-import') return null
        if (args.pluginData?.cjsInterop) return null
        const resolved = await build.resolve(args.path, {
          kind: 'dynamic-import',
          resolveDir: args.resolveDir,
          importer: args.importer,
          pluginData: { ...args.pluginData, cjsInterop: true }
        })
        if (resolved.errors.length > 0 || resolved.external || !resolved.path) return null
        if (!isCommonJsFile(resolved.path)) return null
        return {
          path: `${resolved.path}?cjs-dyn-interop.mjs`,
          namespace: 'cjs-dyn-interop',
          pluginData: { realPath: resolved.path }
        }
      })
      build.onLoad({ filter: /.*/, namespace: 'cjs-dyn-interop' }, (args) => {
        const realPath = args.pluginData.realPath
        const names = discoverCjsNamedExports(realPath, exportsCache)
        const lines = [
          `import * as __ns from ${JSON.stringify(realPath)};`,
          'export default ("default" in __ns && __ns.default !== void 0 ? __ns.default : __ns);',
          ...names.map((name) => `export const ${name} = __ns[${JSON.stringify(name)}];`)
        ]
        return { contents: lines.join('\n'), loader: 'js', resolveDir: path.dirname(realPath) }
      })
    }
  }
}

function assertSorbetBundleMetafile(metafile, outDistDir) {
  for (const info of Object.values(metafile.outputs)) {
    for (const imp of info.imports) {
      if (imp.kind !== 'dynamic-import' || imp.external) continue
      const target = metafile.outputs[imp.path]
      const entryPoint = target?.entryPoint
      if (entryPoint && metafile.inputs[entryPoint]?.format === 'cjs') {
        throw new Error(
          `[sorbet] unwrapped CJS dynamic-import chunk ${path.basename(imp.path)} (${entryPoint}) loses named exports under esbuild ESM splitting`
        )
      }
    }
  }

  const packageRoots = new Map()
  for (const inputPath of Object.keys(metafile.inputs)) {
    if (inputPath.includes(':') && !/^[A-Za-z]:[\\/]/u.test(inputPath)) continue
    const normalized = inputPath.replaceAll('\\', '/')
    const match = normalized.match(/^(.*\/node_modules\/(@[^/]+\/[^/]+|[^/]+))\//u)
    if (!match) continue
    const [, pkgRoot, pkgName] = match
    if (!SORBET_SINGLETON_PACKAGES.has(pkgName)) continue
    let roots = packageRoots.get(pkgName)
    if (!roots) {
      roots = new Set()
      packageRoots.set(pkgName, roots)
    }
    roots.add(pkgRoot)
  }
  for (const [pkgName, roots] of packageRoots) {
    if (roots.size > 1) {
      throw new Error(
        `[sorbet] duplicate physical instances of ${pkgName} in esbuild graph (${roots.size}):\n  ${[...roots].join('\n  ')}`
      )
    }
  }

  const chunksByHash = new Map()
  for (const entry of fs.readdirSync(outDistDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue
    const filePath = path.join(outDistDir, entry.name)
    const content = fs.readFileSync(filePath)
    if (content.length < SORBET_DUPLICATE_CHUNK_MIN_BYTES) continue
    const digest = createHash('sha256').update(content).digest('hex')
    let group = chunksByHash.get(digest)
    if (!group) {
      group = []
      chunksByHash.set(digest, group)
    }
    group.push({ name: entry.name, size: content.length })
  }
  const duplicateGroups = [...chunksByHash.values()].filter((group) => group.length > 1)
  if (duplicateGroups.length > 0) {
    const summary = duplicateGroups
      .map((group) => `${group.map((item) => item.name).join(' == ')} (${group[0].size} bytes)`)
      .join('; ')
    throw new Error(`[sorbet] duplicate bundled output chunks detected: ${summary}`)
  }
}

/**
 * Bundles `@sorbetai/acp` entrypoints with esbuild and stages only the minimal
 * external packages (`effect`, bundled `@anthropic-ai/sandbox-runtime`, and
 * `@silvia-odwyer/photon-node`) as dereferenced real files. Platform-specific
 * binaries (connectors, sandbox-runtime vendor files, and win32-only `koffi`)
 * are staged per target by `installSorbetTargetBinaries`.
 */
export async function stageSorbetRuntimePackage(
  sourceRoot = cliAppRoot,
  destinationRoot = stagedNodeModulesDir
) {
  const sorbetDir = resolveInstalledPackageDir('@sorbetai/acp', sourceRoot)
  if (!sorbetDir) {
    throw new Error(`Missing runtime dependency @sorbetai/acp from ${sourceRoot}`)
  }
  const sorbetPkg = JSON.parse(fs.readFileSync(path.join(sorbetDir, 'package.json'), 'utf8'))
  const esbuild = loadEsbuild(sourceRoot)

  const outPkgDir = path.join(destinationRoot, '@sorbetai', 'acp')
  const outDistDir = path.join(outPkgDir, 'dist')
  const outNmDir = path.join(outPkgDir, 'node_modules')
  fs.rmSync(outPkgDir, { recursive: true, force: true })
  fs.mkdirSync(outDistDir, { recursive: true })
  fs.mkdirSync(outNmDir, { recursive: true })

  fs.copyFileSync(path.join(sorbetDir, 'package.json'), path.join(outPkgDir, 'package.json'))
  copyFileIfPresent(path.join(sorbetDir, 'agent.json'), path.join(outPkgDir, 'agent.json'))
  copyFileIfPresent(path.join(sorbetDir, 'LICENSE'), path.join(outPkgDir, 'LICENSE'))

  const srcDistDir = path.join(sorbetDir, 'dist')
  for (const entry of fs.readdirSync(srcDistDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith('LICENSE')) {
      fs.copyFileSync(path.join(srcDistDir, entry.name), path.join(outDistDir, entry.name))
    }
  }

  copyFileIfPresent(path.join(srcDistDir, 'build-id'), path.join(outDistDir, 'build-id'))
  copyFileIfPresent(path.join(srcDistDir, 'version'), path.join(outDistDir, 'version'))

  // Standalone workers copied from sibling packages in @sorbetai/acp dist.
  const fsWorkerSrc = path.join(srcDistDir, 'filesystem-worker.js')
  if (!fs.existsSync(fsWorkerSrc)) {
    throw new Error(`@sorbetai/acp filesystem-worker is missing: ${fsWorkerSrc}`)
  }
  fs.copyFileSync(fsWorkerSrc, path.join(outDistDir, 'filesystem-worker.js'))

  const imageWorkerSrc = path.join(srcDistDir, 'image-worker.js')
  if (!fs.existsSync(imageWorkerSrc)) {
    throw new Error(`@sorbetai/acp image-worker is missing: ${imageWorkerSrc}`)
  }
  fs.copyFileSync(imageWorkerSrc, path.join(outDistDir, 'image-worker.js'))

  const isolateWorkerSrc = path.join(srcDistDir, 'isolate-worker.mjs')
  if (!fs.existsSync(isolateWorkerSrc)) {
    throw new Error(`@sorbetai/acp isolate-worker is missing: ${isolateWorkerSrc}`)
  }
  const isolateWorkerMinified = esbuild.transformSync(fs.readFileSync(isolateWorkerSrc, 'utf8'), {
    minify: true,
    loader: 'js',
    format: 'esm',
    target: 'node22'
  }).code
  fs.writeFileSync(path.join(outDistDir, 'isolate-worker.mjs'), isolateWorkerMinified)

  const pluginSrcDir = path.join(srcDistDir, 'plugin')
  if (!fs.existsSync(pluginSrcDir)) {
    throw new Error(`@sorbetai/acp plugin directory is missing: ${pluginSrcDir}`)
  }
  copyDirDereferenced(
    pluginSrcDir,
    path.join(outDistDir, 'plugin'),
    (file) => !PRUNED_CLOSURE_FILE_PATTERN.test(path.basename(file))
  )
  if (!fs.existsSync(path.join(outDistDir, 'plugin', 'codemode.js'))) {
    throw new Error('@sorbetai/acp staged plugin/codemode.js is missing')
  }

  const { entryPoints } = collectSorbetEntryPoints(sorbetDir, sorbetPkg)
  const buildResult = await esbuild.build({
    entryPoints,
    outdir: outDistDir,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    metafile: true,
    define: { PI_BUNDLED_NODE: 'true' },
    external: [
      'effect',
      'effect/*',
      'typescript',
      '@earendil-works/pi-coding-agent',
      '@earendil-works/pi-coding-agent/*',
      '@earendil-works/pi-tui',
      '@earendil-works/pi-tui/*',
      'esbuild',
      '@esbuild/*',
      '@anthropic-ai/sandbox-runtime',
      '@silvia-odwyer/photon-node',
      '@sorbetai/acp-*',
      '@koromix/*',
      'koffi',
      'bufferutil',
      'utf-8-validate',
      'kerberos',
      'fsevents'
    ],
    banner: {
      js: 'import { createRequire as __sorbetCreateRequire } from "node:module"; const require = __sorbetCreateRequire(import.meta.url);'
    },
    plugins: [createCjsDynamicImportInteropPlugin()],
    logLevel: 'warning'
  })
  assertSorbetBundleMetafile(buildResult.metafile, outDistDir)

  // Keep `effect` external so NodePluginPackageLoader resolves one shared plugin instance.
  const effectDir = resolveInstalledPackageDir('effect', sorbetDir)
  const effectDistDir = effectDir && path.join(effectDir, 'dist')
  if (!effectDir || !fs.existsSync(effectDistDir)) {
    throw new Error(`Missing external effect dist/ for @sorbetai/acp from ${sorbetDir}`)
  }
  const outEffectDir = path.join(outNmDir, 'effect')
  fs.mkdirSync(outEffectDir, { recursive: true })
  fs.copyFileSync(path.join(effectDir, 'package.json'), path.join(outEffectDir, 'package.json'))
  copyFileIfPresent(path.join(effectDir, 'LICENSE'), path.join(outEffectDir, 'LICENSE'))
  stageMinifiedEffectDist(effectDistDir, path.join(outEffectDir, 'dist'), esbuild)

  const srtDir = resolveInstalledPackageDir('@anthropic-ai/sandbox-runtime', sorbetDir)
  if (!srtDir || !fs.existsSync(path.join(srtDir, 'dist', 'index.js'))) {
    throw new Error(`Missing @anthropic-ai/sandbox-runtime for @sorbetai/acp from ${sorbetDir}`)
  }
  const outSrtDir = path.join(outNmDir, '@anthropic-ai', 'sandbox-runtime')
  fs.mkdirSync(path.join(outSrtDir, 'dist', 'sandbox'), { recursive: true })
  fs.copyFileSync(path.join(srtDir, 'package.json'), path.join(outSrtDir, 'package.json'))
  copyFileIfPresent(path.join(srtDir, 'LICENSE'), path.join(outSrtDir, 'LICENSE'))
  esbuild.buildSync({
    entryPoints: [path.join(srtDir, 'dist', 'index.js')],
    outfile: path.join(outSrtDir, 'dist', 'sandbox', 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    banner: {
      js: 'import { createRequire as __srtCreateRequire } from "node:module"; const require = __srtCreateRequire(import.meta.url);'
    },
    logLevel: 'warning'
  })
  fs.writeFileSync(path.join(outSrtDir, 'dist', 'index.js'), "export * from './sandbox/index.js'\n")

  const photonDir = resolveInstalledPackageDir('@silvia-odwyer/photon-node', sorbetDir)
  if (
    !photonDir ||
    !fs.existsSync(path.join(photonDir, 'photon_rs.js')) ||
    !fs.existsSync(path.join(photonDir, 'photon_rs_bg.wasm'))
  ) {
    throw new Error(`Missing @silvia-odwyer/photon-node runtime assets from ${sorbetDir}`)
  }
  const outPhotonDir = path.join(outNmDir, '@silvia-odwyer', 'photon-node')
  fs.mkdirSync(outPhotonDir, { recursive: true })
  for (const file of ['package.json', 'photon_rs.js', 'photon_rs_bg.wasm']) {
    fs.copyFileSync(path.join(photonDir, file), path.join(outPhotonDir, file))
  }
  copyFileIfPresent(path.join(photonDir, 'LICENSE'), path.join(outPhotonDir, 'LICENSE'))
}

const KOFFI_RUNTIME_FILES = [
  'package.json',
  'index.js',
  'index.cjs',
  'indirect.js',
  'indirect.cjs',
  path.join('src', 'koffi', 'index.js'),
  path.join('src', 'koffi', 'index.cjs'),
  path.join('src', 'koffi', 'indirect.js'),
  path.join('src', 'koffi', 'indirect.cjs'),
  path.join('src', 'koffi', 'src', 'static.js'),
  path.join('src', 'koffi', 'src', 'static.cjs')
]

function clearStagedSorbetConnectors(scopeDir, keepName) {
  if (!fs.existsSync(scopeDir)) return
  for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('acp-') || entry.name === keepName) continue
    fs.rmSync(path.join(scopeDir, entry.name), { recursive: true, force: true })
  }
}

function clearStagedKoromixKoffiPackages(scopeDir, keepName) {
  if (!fs.existsSync(scopeDir)) return
  for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('koffi-') || entry.name === keepName)
      continue
    fs.rmSync(path.join(scopeDir, entry.name), { recursive: true, force: true })
  }
}

function removeStagedSorbetKoffi(sorbetRoot) {
  fs.rmSync(path.join(sorbetRoot, 'node_modules', 'koffi'), { recursive: true, force: true })
  fs.rmSync(path.join(sorbetRoot, 'node_modules', '@koromix'), { recursive: true, force: true })
}

function hasCompleteKoffiRuntime(dir, expectedVersion) {
  const manifestPath = path.join(dir, 'package.json')
  if (!fs.existsSync(manifestPath)) return false
  const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (pkg.name !== 'koffi' || pkg.version !== expectedVersion) return false
  return KOFFI_RUNTIME_FILES.every((relPath) => fs.existsSync(path.join(dir, relPath)))
}

function stageWindowsKoffiRuntime({
  destinationNodeModulesDir,
  arch,
  declaredVersion,
  koffiSrcDir,
  sourceLabel,
  fetchPackage
}) {
  if (!koffiSrcDir || !fs.existsSync(path.join(koffiSrcDir, 'package.json'))) {
    throw new Error(`Missing koffi source package for ${sourceLabel}`)
  }
  const koffiPkg = JSON.parse(fs.readFileSync(path.join(koffiSrcDir, 'package.json'), 'utf8'))
  if (
    koffiPkg.name !== 'koffi' ||
    (typeof declaredVersion === 'string' &&
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(declaredVersion) &&
      koffiPkg.version !== declaredVersion)
  ) {
    throw new Error(
      `Invalid koffi source package: expected koffi@${declaredVersion ?? koffiPkg.version}, found ${koffiPkg.name}@${koffiPkg.version}`
    )
  }
  const missingKoffiFiles = KOFFI_RUNTIME_FILES.filter(
    (relPath) => !fs.existsSync(path.join(koffiSrcDir, relPath))
  )
  if (missingKoffiFiles.length > 0) {
    throw new Error(
      `Invalid koffi source package at ${koffiSrcDir}: missing ${missingKoffiFiles.join(', ')}`
    )
  }

  const binDirName = `koffi-win32-${arch}`
  const binPackageName = `@koromix/${binDirName}`
  const expectedBinVersion = koffiPkg.optionalDependencies?.[binPackageName]
  if (!expectedBinVersion) {
    throw new Error(`No koffi native binary package for win32-${arch}`)
  }
  const binRelPath = path.join(`win32_${arch}`, 'koffi.node')
  const koffiDestDir = path.join(destinationNodeModulesDir, 'koffi')
  const koromixScopeDir = path.join(destinationNodeModulesDir, '@koromix')
  const binTargetDir = path.join(koromixScopeDir, binDirName)
  const binTargetManifestPath = path.join(binTargetDir, 'package.json')
  const binTargetEntryPath = path.join(binTargetDir, 'index.js')
  const binTargetNodePath = path.join(binTargetDir, binRelPath)

  if (
    hasCompleteKoffiRuntime(koffiDestDir, koffiPkg.version) &&
    fs.existsSync(binTargetManifestPath) &&
    fs.existsSync(binTargetEntryPath) &&
    fs.existsSync(binTargetNodePath)
  ) {
    const installedBin = JSON.parse(fs.readFileSync(binTargetManifestPath, 'utf8'))
    if (installedBin.name === binPackageName && installedBin.version === expectedBinVersion) {
      clearStagedKoromixKoffiPackages(koromixScopeDir, binDirName)
      return
    }
  }

  const installedBinDir = resolveInstalledPackageDir(binPackageName, koffiSrcDir)
  const downloaded = installedBinDir ? undefined : fetchPackage(binPackageName, expectedBinVersion)
  try {
    const sourceBinDir = downloaded?.packageDir ?? installedBinDir
    const sourceBinManifestPath = path.join(sourceBinDir, 'package.json')
    const sourceBinEntryPath = path.join(sourceBinDir, 'index.js')
    const sourceBinNodePath = path.join(sourceBinDir, binRelPath)
    const sourceBinPkg = fs.existsSync(sourceBinManifestPath)
      ? JSON.parse(fs.readFileSync(sourceBinManifestPath, 'utf8'))
      : undefined
    if (
      sourceBinPkg?.name !== binPackageName ||
      sourceBinPkg?.version !== expectedBinVersion ||
      !fs.existsSync(sourceBinEntryPath) ||
      !fs.existsSync(sourceBinNodePath)
    ) {
      throw new Error(
        `Invalid koffi binary package: expected ${binPackageName}@${expectedBinVersion}`
      )
    }

    fs.rmSync(koffiDestDir, { recursive: true, force: true })
    for (const relPath of KOFFI_RUNTIME_FILES) {
      const destPath = path.join(koffiDestDir, relPath)
      fs.mkdirSync(path.dirname(destPath), { recursive: true })
      fs.copyFileSync(path.join(koffiSrcDir, relPath), destPath)
    }
    copyFileIfPresent(path.join(koffiSrcDir, 'LICENSE.txt'), path.join(koffiDestDir, 'LICENSE.txt'))
    copyFileIfPresent(path.join(koffiSrcDir, 'LICENSE'), path.join(koffiDestDir, 'LICENSE'))

    fs.rmSync(koromixScopeDir, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(binTargetNodePath), { recursive: true })
    fs.copyFileSync(sourceBinManifestPath, binTargetManifestPath)
    fs.copyFileSync(sourceBinEntryPath, binTargetEntryPath)
    fs.copyFileSync(sourceBinNodePath, binTargetNodePath)
    copyFileIfPresent(
      path.join(sourceBinDir, 'LICENSE.txt'),
      path.join(binTargetDir, 'LICENSE.txt')
    )
    copyFileIfPresent(path.join(sourceBinDir, 'LICENSE'), path.join(binTargetDir, 'LICENSE'))
  } finally {
    downloaded?.cleanup()
  }
}

function stageSorbetWindowsKoffi({
  arch,
  sorbetRoot,
  sorbetPkg,
  sorbetSourceDir,
  sourceRoot,
  koffiSourceDir,
  fetchPackage
}) {
  stageWindowsKoffiRuntime({
    destinationNodeModulesDir: path.join(sorbetRoot, 'node_modules'),
    arch,
    declaredVersion: sorbetPkg.dependencies?.koffi,
    koffiSrcDir:
      koffiSourceDir ??
      (sorbetSourceDir ? resolveInstalledPackageDir('koffi', sorbetSourceDir) : undefined),
    sourceLabel: `@sorbetai/acp from ${sourceRoot}`,
    fetchPackage
  })
}

/**
 * Stages the CLI's own win32 koffi runtime under `node_modules/koffi` for the
 * kill-on-close Job Object. Non-win32 staging removes it: only the win32
 * binding is needed, and `@sorbetai/acp` keeps its own nested copy.
 */
export function installEmbeddedKoffiBinding(
  { platform, arch },
  {
    destinationNodeModulesDir = stagedNodeModulesDir,
    sourceRoot = cliAppRoot,
    koffiSourceDir,
    fetchPackage = fetchNativeBinaryPackage
  } = {}
) {
  if (platform !== 'win32') {
    fs.rmSync(path.join(destinationNodeModulesDir, 'koffi'), { recursive: true, force: true })
    fs.rmSync(path.join(destinationNodeModulesDir, '@koromix'), { recursive: true, force: true })
    return
  }
  const cliPkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'))
  const declaredVersion = cliPkg.dependencies?.koffi
  if (
    typeof declaredVersion !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(declaredVersion)
  ) {
    throw new Error(`CLI package must pin an exact koffi version, found ${String(declaredVersion)}`)
  }
  stageWindowsKoffiRuntime({
    destinationNodeModulesDir,
    arch,
    declaredVersion,
    koffiSrcDir: koffiSourceDir ?? resolveInstalledPackageDir('koffi', sourceRoot),
    sourceLabel: `lody from ${sourceRoot}`,
    fetchPackage
  })
}

/** Stages target Sorbet connector, sandbox-runtime vendor binaries, and win32 koffi. */
export function installSorbetTargetBinaries(
  { platform, arch },
  {
    sorbetRoot = path.join(stagedNodeModulesDir, '@sorbetai', 'acp'),
    sourceRoot = cliAppRoot,
    sandboxRuntimeSourceDir,
    koffiSourceDir,
    fetchPackage = fetchNativeBinaryPackage
  } = {}
) {
  const sorbetManifestPath = path.join(sorbetRoot, 'package.json')
  if (!fs.existsSync(sorbetManifestPath)) {
    throw new Error(
      `Staged @sorbetai/acp not found at ${sorbetRoot}. Run \`pnpm run sync:cli\` first.`
    )
  }
  const sorbetPkg = JSON.parse(fs.readFileSync(sorbetManifestPath, 'utf8'))
  const sorbetSourceDir = resolveInstalledPackageDir('@sorbetai/acp', sourceRoot)

  const scopeDir = path.join(sorbetRoot, 'node_modules', '@sorbetai')
  const srtDestDir = path.join(sorbetRoot, 'node_modules', '@anthropic-ai', 'sandbox-runtime')
  if (!fs.existsSync(path.join(srtDestDir, 'package.json'))) {
    throw new Error(`Staged @anthropic-ai/sandbox-runtime not found at ${srtDestDir}`)
  }
  const srtSrcDir =
    sandboxRuntimeSourceDir ??
    (sorbetSourceDir
      ? resolveInstalledPackageDir('@anthropic-ai/sandbox-runtime', sorbetSourceDir)
      : undefined)
  if (!srtSrcDir) {
    throw new Error(`Missing @anthropic-ai/sandbox-runtime source package from ${sourceRoot}`)
  }

  const vendorFiles = []
  const proxyAgentRel = path.join('vendor', 'java-proxy-agent', 'srt-proxy-agent.jar')
  if (fs.existsSync(path.join(srtSrcDir, proxyAgentRel))) {
    vendorFiles.push({ relPath: proxyAgentRel, executable: false })
  }
  if (platform === 'linux') {
    const seccompRel = path.join('vendor', 'seccomp', arch, 'apply-seccomp')
    if (!fs.existsSync(path.join(srtSrcDir, seccompRel))) {
      throw new Error(`Missing sandbox-runtime seccomp binary: ${path.join(srtSrcDir, seccompRel)}`)
    }
    vendorFiles.push({ relPath: seccompRel, executable: true })
  } else if (platform === 'win32') {
    const srtWinRel = path.join('vendor', 'srt-win', arch, 'srt-win.exe')
    if (!fs.existsSync(path.join(srtSrcDir, srtWinRel))) {
      throw new Error(`Missing sandbox-runtime Windows binary: ${path.join(srtSrcDir, srtWinRel)}`)
    }
    vendorFiles.push({ relPath: srtWinRel, executable: false })
  }

  if (platform === 'win32') {
    stageSorbetWindowsKoffi({
      arch,
      sorbetRoot,
      sorbetPkg,
      sorbetSourceDir,
      sourceRoot,
      koffiSourceDir,
      fetchPackage
    })
    clearStagedSorbetConnectors(scopeDir)
  } else {
    const dirName = `acp-${platform}-${arch}`
    const packageName = `@sorbetai/${dirName}`
    const expectedVersion = sorbetPkg.optionalDependencies?.[packageName]
    if (!expectedVersion) {
      throw new Error(`No Sorbet connector binary for ${platform}-${arch}`)
    }
    const targetDir = path.join(scopeDir, dirName)
    const binRelPath = path.join('bin', 'sorbet-acp-connector')
    const targetManifestPath = path.join(targetDir, 'package.json')
    const targetBinPath = path.join(targetDir, binRelPath)
    let reused = false
    if (fs.existsSync(targetManifestPath) && fs.existsSync(targetBinPath)) {
      const installed = JSON.parse(fs.readFileSync(targetManifestPath, 'utf8'))
      if (installed.name === packageName && installed.version === expectedVersion) {
        clearStagedSorbetConnectors(scopeDir, dirName)
        fs.chmodSync(targetBinPath, 0o755)
        reused = true
      }
    }
    if (!reused) {
      const installedDir = sorbetSourceDir
        ? resolveInstalledPackageDir(packageName, sorbetSourceDir)
        : undefined
      const downloaded = installedDir ? undefined : fetchPackage(packageName, expectedVersion)
      try {
        const sourceDir = downloaded?.packageDir ?? installedDir
        const sourceManifestPath = path.join(sourceDir, 'package.json')
        const sourceBinPath = path.join(sourceDir, binRelPath)
        const sourcePkg = fs.existsSync(sourceManifestPath)
          ? JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8'))
          : undefined
        if (
          sourcePkg?.name !== packageName ||
          sourcePkg?.version !== expectedVersion ||
          !fs.existsSync(sourceBinPath)
        ) {
          throw new Error(
            `Invalid Sorbet connector package: expected ${packageName}@${expectedVersion}`
          )
        }
        clearStagedSorbetConnectors(scopeDir)
        fs.mkdirSync(path.join(targetDir, 'bin'), { recursive: true })
        fs.copyFileSync(sourceManifestPath, targetManifestPath)
        fs.copyFileSync(sourceBinPath, targetBinPath)
        fs.chmodSync(targetBinPath, 0o755)
      } finally {
        downloaded?.cleanup()
      }
    }
    removeStagedSorbetKoffi(sorbetRoot)
  }

  const srtVendorDest = path.join(srtDestDir, 'vendor')
  fs.rmSync(srtVendorDest, { recursive: true, force: true })
  for (const { relPath, executable } of vendorFiles) {
    const destPath = path.join(srtDestDir, relPath)
    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    fs.copyFileSync(path.join(srtSrcDir, relPath), destPath)
    if (executable) fs.chmodSync(destPath, 0o755)
  }
}

export async function stageCliRuntimePackages() {
  fs.rmSync(stagedNodeModulesDir, { recursive: true, force: true })
  await stageSorbetRuntimePackage(cliAppRoot, stagedNodeModulesDir)
  const resolvedDirs = { cli: cliAppRoot }
  for (const { name, from, entry } of CLI_RUNTIME_PACKAGE_CHAIN) {
    const fromDir = resolvePackageDir(name, resolvedDirs[from], entry)
    resolvedDirs[name] = fromDir
    const toDir = path.join(stagedNodeModulesDir, name)
    if (name === 'loro-crdt') {
      stageLoroRuntimePackage(fromDir, toDir)
    } else {
      copyPackageDir(fromDir, toDir, { isTopLevel: true })
    }
  }
}

/**
 * Stages the prebuilt sqlite binding matching the packaging target.
 *
 * better-sqlite3 >=13 is an N-API addon whose prebuilt binaries ship inside the npm
 * package, so this is a plain copy out of the workspace install: no node-gyp, no
 * GitHub download, and no Electron-ABI variant to fetch. Must still run once per
 * packaging target — `--arm64 --x64` mac builds share one resources/ dir, so each
 * beforePack swaps the binary.
 */
export function installEmbeddedSqliteBinding({ platform, arch }) {
  if (!fs.existsSync(path.join(stagedSqliteDir, 'package.json'))) {
    throw new Error(
      `Staged better-sqlite3 not found at ${stagedSqliteDir}. Run \`pnpm run sync:cli\` first.`
    )
  }

  const workspaceSqliteDir = resolvePackageDir('better-sqlite3', cliAppRoot)
  const fileName = sqlitePrebuildFileName({ platform, arch })
  const sourcePath = path.join(workspaceSqliteDir, 'prebuilds', fileName)
  if (!fs.existsSync(sourcePath)) {
    const available = fs.existsSync(path.join(workspaceSqliteDir, 'prebuilds'))
      ? fs.readdirSync(path.join(workspaceSqliteDir, 'prebuilds')).join(', ')
      : 'none'
    throw new Error(
      `better-sqlite3 ships no prebuilt binary for ${platform}-${arch} (has: ${available}). ` +
        `Since 13.0.2 the package has no install script, so there is no source build to ` +
        `fall back on — that platform cannot ship an embedded CLI.`
    )
  }

  // Drop previously staged binaries first: one resources/ dir is reused across the
  // arches of a `--arm64 --x64` run, and a stale wrong-arch binary left next to the
  // right one would still be picked by the loader on that other arch.
  const stagedPrebuildsDir = path.join(stagedSqliteDir, 'prebuilds')
  fs.rmSync(stagedPrebuildsDir, { recursive: true, force: true })
  fs.mkdirSync(stagedPrebuildsDir, { recursive: true })
  const bindingPath = stagedSqliteBindingPath({ platform, arch })
  fs.copyFileSync(sourcePath, bindingPath)

  console.log(`Staged embedded better-sqlite3 binding (${platform}-${arch})`)
  return bindingPath
}

/** Exact version @lydell/node-pty pins its binary packages to (they move in lockstep). */
function resolveNodePtyBinaryVersion(packageName) {
  const wrapperPackageJson = JSON.parse(
    fs.readFileSync(path.join(stagedNodePtyDir, 'package.json'), 'utf8')
  )
  const version = wrapperPackageJson.optionalDependencies?.[packageName]
  if (!version) {
    throw new Error(
      `@lydell/node-pty@${wrapperPackageJson.version} has no binary package ${packageName}. ` +
        `That platform/arch has no prebuilt pty binding, so the embedded CLI cannot ship a terminal for it.`
    )
  }
  return version
}

/**
 * The host's own binary package is already installed; foreign targets are not.
 *
 * The binary packages restrict `exports` to "." and expose no resolvable subpath, so
 * find them by layout instead: they are always siblings of the wrapper inside the
 * `@lydell` scope directory, under both pnpm's store and npm's flat tree.
 */
function resolveInstalledNodePtyBinaryDir(packageName) {
  const scopeDir = path.dirname(resolvePackageDir('@lydell/node-pty', cliAppRoot))
  const candidate = path.join(scopeDir, packageName.slice('@lydell/'.length))
  return fs.existsSync(path.join(candidate, 'package.json')) ? candidate : undefined
}

/**
 * Fetches a binary package for a platform/arch the build host is not. npm refuses to
 * install across its `os`/`cpu` fields without `--force`; the download itself is
 * platform-agnostic. Installed into a throwaway prefix so the workspace tree is untouched.
 */
export function fetchNativeBinaryPackage(
  packageName,
  version,
  spawn = spawnSync,
  baseEnvironment = process.env
) {
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-native-binding-'))
  const result = spawn(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    [
      'install',
      `${packageName}@${version}`,
      '--prefix',
      downloadDir,
      '--no-save',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      '--force'
    ],
    {
      stdio: 'inherit',
      // This child alone must revalidate the registry packument. The harness
      // exports prefer-offline; a stale cache would otherwise hide new versions.
      env: { ...baseEnvironment, npm_config_prefer_offline: 'false' }
    }
  )

  const packageDir = path.join(downloadDir, 'node_modules', ...packageName.split('/'))
  if (result.status !== 0 || !fs.existsSync(path.join(packageDir, 'package.json'))) {
    fs.rmSync(downloadDir, { recursive: true, force: true })
    throw new Error(
      `Failed to download ${packageName}@${version} for an embedded CLI native binding. ` +
        `It is fetched from the npm registry because the build host is ` +
        `${process.platform}-${process.arch}; set a registry mirror on restricted networks.`
    )
  }
  return { packageDir, cleanup: () => fs.rmSync(downloadDir, { recursive: true, force: true }) }
}

/**
 * Stages the prebuilt pty binary package matching the packaging target.
 *
 * @lydell/node-pty repackages node-pty's own prebuilt bindings as per-platform npm
 * packages and never runs node-gyp. The binding is an N-API addon
 * (napi_register_module_v1), so a single build loads under both Node and Electron —
 * no ABI-specific rebuild, same as better-sqlite3 since 13.0.0.
 */
export function installEmbeddedNodePtyBinding({ platform, arch }) {
  if (!fs.existsSync(path.join(stagedNodePtyDir, 'package.json'))) {
    throw new Error(
      `Staged @lydell/node-pty not found at ${stagedNodePtyDir}. Run \`pnpm run sync:cli\` first.`
    )
  }

  const packageName = nodePtyBinaryPackageName({ platform, arch })
  const version = resolveNodePtyBinaryVersion(packageName)

  // Drop previously staged binary packages first: one resources/ dir is reused across
  // the arches of a `--arm64 --x64` run, and a failed fetch must not leave a stale
  // binary that the afterPack assertions would then happily accept.
  removeStagedNodePtyBinaryPackages()

  const installedDir = resolveInstalledNodePtyBinaryDir(packageName)
  const downloaded = installedDir ? undefined : fetchNativeBinaryPackage(packageName, version)
  const targetDir = stagedNodePtyBinaryDir({ platform, arch })
  try {
    // Copied as a non-top-level dir so the `prebuilds/` exclusion does not apply: in this
    // layout the binary lives there, and the package holds nothing else worth pruning.
    copyPackageDir(installedDir ?? downloaded.packageDir, targetDir, { isTopLevel: false })
  } finally {
    downloaded?.cleanup()
  }

  const bindingPath = stagedNodePtyBindingPath({ platform, arch })
  if (!fs.existsSync(bindingPath)) {
    throw new Error(
      `${packageName} staged without its ${nodePtyBindingFileName({ platform })} binding at ${bindingPath}.`
    )
  }
  if (platform === 'darwin') {
    // macOS execs spawn-helper to fork the pty. It is copied rather than produced by a
    // build here, so re-assert the executable bit — a non-executable helper fails only
    // at terminal-open time, long after packaging.
    const spawnHelperPath = stagedNodePtySpawnHelperPath({ platform, arch })
    if (!fs.existsSync(spawnHelperPath)) {
      throw new Error(`${packageName} staged without spawn-helper at ${spawnHelperPath}.`)
    }
    fs.chmodSync(spawnHelperPath, 0o755)
    repairStagedSpawnHelperAsarPath(targetDir, packageName)
  }

  console.log(
    `Staged embedded pty binding ${packageName}@${version} (${platform}-${arch}` +
      `${installedDir ? '' : ', downloaded'})`
  )
  return bindingPath
}

const SPAWN_HELPER_ASAR_REWRITES = [
  {
    from: "helperPath = helperPath.replace('app.asar', 'app.asar.unpacked');",
    to: "helperPath = helperPath.replace(/app\\.asar(?!\\.unpacked)/, 'app.asar.unpacked');"
  },
  {
    from: "helperPath = helperPath.replace('node_modules.asar', 'node_modules.asar.unpacked');",
    to: "helperPath = helperPath.replace(/node_modules\\.asar(?!\\.unpacked)/, 'node_modules.asar.unpacked');"
  }
]

/**
 * Fixes node-pty's asar path rewrite in the staged copy (originally #2492).
 *
 * The embedded CLI is packed into `app.asar.unpacked/resources/cli`, so the resolved
 * spawn-helper path already contains `app.asar.unpacked`. node-pty's unconditional
 * `.replace('app.asar', 'app.asar.unpacked')` then rewrites that first substring and
 * yields `app.asar.unpacked.unpacked`, i.e. a helper macOS cannot exec.
 *
 * Applied here rather than through pnpm `patchedDependencies` because the affected file
 * ships inside the per-platform binary package, and the foreign-arch package is fetched
 * straight from the registry by fetchNativeBinaryPackage — a pnpm patch would never
 * reach it, silently leaving the `--x64` slice of a mac release broken.
 */
function repairStagedSpawnHelperAsarPath(targetDir, packageName) {
  const unixTerminalPath = path.join(targetDir, 'lib', 'unixTerminal.js')
  const source = fs.readFileSync(unixTerminalPath, 'utf8')
  let patched = source
  for (const { from, to } of SPAWN_HELPER_ASAR_REWRITES) {
    if (!patched.includes(from)) {
      throw new Error(
        `Cannot apply the spawn-helper asar fix to ${packageName}: expected to find ` +
          `${JSON.stringify(from)} in ${unixTerminalPath}. node-pty likely reworked the ` +
          `helper path; re-check it against app.asar.unpacked before shipping macOS.`
      )
    }
    patched = patched.replace(from, to)
  }
  fs.writeFileSync(unixTerminalPath, patched)
}

function removeStagedNodePtyBinaryPackages() {
  const scopeDir = path.join(stagedNodeModulesDir, '@lydell')
  if (!fs.existsSync(scopeDir)) return
  for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('node-pty-')) continue
    fs.rmSync(path.join(scopeDir, entry.name), { recursive: true, force: true })
  }
}

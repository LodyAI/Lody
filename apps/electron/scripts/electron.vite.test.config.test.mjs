import { testOutputBoundary, cleanTestBuildOutput } from './test-output-boundary.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadConfigFromFile, build } from 'vite'
import { mkdtemp, writeFile, readFile, rm, realpath, mkdir, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

void test('real Vite refuses every linked boundary and invalid output without deleting sentinels', async () => {
  for (const kind of [
    'output-link',
    'ancestor-link',
    'root-link',
    'root',
    'dotdot',
    'escape',
    'empty'
  ]) {
    const checkout = await realpath(await mkdtemp(join(tmpdir(), 'output-boundary-')))
    const outside = await mkdtemp(join(tmpdir(), 'output-sentinel-'))
    try {
      const isolated = join(checkout, '.test-build')
      await mkdir(isolated, { recursive: true })
      await mkdir(join(outside, 'app'))
      await writeFile(join(outside, 'sentinel'), 'keep')
      await writeFile(join(outside, 'app/sentinel'), 'keep')
      await writeFile(join(isolated, 'sentinel'), 'keep')
      const source = join(checkout, 'source')
      await mkdir(source)
      await writeFile(join(source, 'entry.js'), 'globalThis.current = 1')
      let output = join(isolated, 'app')
      if (kind === 'root-link') {
        await rm(isolated, { recursive: true })
        await symlink(outside, isolated, 'dir')
      } else if (kind === 'output-link') await symlink(outside, output, 'dir')
      else if (kind === 'ancestor-link') {
        await symlink(outside, join(isolated, 'parent'), 'dir')
        output = join(isolated, 'parent/app')
      } else if (kind === 'root' || kind === 'dotdot') output = join(isolated, 'child', '..')
      else if (kind === 'escape') output = join(isolated, '..', '..', '..', 'escape')
      else if (kind === 'empty') output = ''
      await assert.rejects(cleanTestBuildOutput(checkout, output), /unsafe_test_build_output/)
      // Vite resolves an empty outDir to its root, also outside the boundary.
      await assert.rejects(
        build({
          configFile: false,
          root: source,
          logLevel: 'silent',
          plugins: [testOutputBoundary(checkout)],
          build: {
            outDir: output,
            emptyOutDir: false,
            rollupOptions: { input: join(source, 'entry.js') }
          }
        }),
        /unsafe_test_build_output/
      )
      assert.equal(await readFile(join(outside, 'sentinel'), 'utf8'), 'keep')
      assert.equal(await readFile(join(outside, 'app/sentinel'), 'utf8'), 'keep')
      assert.equal(await readFile(join(isolated, 'sentinel'), 'utf8'), 'keep')
    } finally {
      await rm(checkout, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  }
})

void test('configuration and prerender resolution only validate and never clean output', async () => {
  const checkout = await realpath(await mkdtemp(join(tmpdir(), 'readonly-test-config-')))
  try {
    const output = join(checkout, '.test-build', 'app')
    await mkdir(output, { recursive: true })
    await writeFile(join(output, 'sentinel'), 'keep')
    const guard = testOutputBoundary(checkout)
    for (const command of ['build', 'serve', 'build']) {
      await guard.configResolved({ command, root: checkout, build: { outDir: output } })
      await guard.buildStart()
      assert.equal(await readFile(join(output, 'sentinel'), 'utf8'), 'keep')
    }
  } finally {
    await rm(checkout, { recursive: true, force: true })
  }
})

void test('test config retains main externalization, native probes and renderer entry points', async () => {
  const directory = fileURLToPath(new URL('../', import.meta.url))
  const load = async (name) => {
    const loaded = await loadConfigFromFile(
      { command: 'build', mode: 'oss' },
      fileURLToPath(new URL(name, import.meta.url)),
      directory,
      'silent'
    )
    assert.ok(loaded)
    return loaded.config
  }
  const release = await load('../electron.vite.config.ts')
  const profile = await load('electron.vite.test.config.ts')
  assert.deepEqual(profile.main.build.externalizeDeps, release.main.build.externalizeDeps)
  assert.deepEqual(profile.main.build.lib, release.main.build.lib)
  assert.deepEqual(
    profile.renderer.build.rollupOptions.input,
    release.renderer.build.rollupOptions.input
  )
  assert.equal(
    release.renderer.build.rollupOptions.output.manualChunks('\0__vite-browser-external'),
    'browser-external'
  )
  for (const id of [
    'react',
    '/node_modules/mermaid/dist/mermaid.js',
    '/app.tsx',
    '\0__vite-browser-external'
  ]) {
    assert.equal(
      profile.renderer.build.rollupOptions.output.manualChunks(id),
      release.renderer.build.rollupOptions.output.manualChunks(id)
    )
  }
  const definitions = (config) =>
    Object.fromEntries(
      Object.entries(config.renderer.define).filter(([key]) => key !== '__BUILD_DATE__')
    )
  assert.deepEqual(definitions(profile), definitions(release))
  for (const name of ['main', 'preload', 'renderer']) {
    const options = profile[name].build
    assert.ok(options.outDir.endsWith(join('.test-build', 'electron', 'out', name)))
    assert.equal(options.emptyOutDir, false)
    assert.equal(options.minify, false)
    assert.equal(options.cssMinify, false)
    assert.equal(options.sourcemap, false)
    assert.equal(options.reportCompressedSize, false)
    const marker = profile[name].plugins.find((plugin) => plugin?.name === 'lody-test-build-marker')
    assert.ok(marker)
  }
  assert.equal(profile.renderer.build.target, 'esnext')
  assert.equal(release.renderer.build.minify, true)
  assert.equal(release.renderer.build.cssMinify, true)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lody-test-profile-')))
  try {
    await writeFile(join(root, 'index.html'), '<script type="module" src="/entry.js"></script>')
    await writeFile(join(root, 'entry.js'), 'globalThis.answer = await Promise.resolve(42)')
    await build({
      configFile: false,
      root,
      logLevel: 'silent',
      plugins: [
        testOutputBoundary(root),
        ...profile.renderer.plugins.filter((plugin) => plugin?.name === 'lody-test-build-marker')
      ],
      build: {
        ...profile.renderer.build,
        outDir: join(root, '.test-build/renderer'),
        rollupOptions: { input: join(root, 'index.html') }
      }
    })
    assert.deepEqual(
      JSON.parse(await readFile(join(root, '.test-build/renderer/test-build.json'), 'utf8')),
      {
        profile: 'test-build',
        version: 1
      }
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

void test('each isolated section removes a deleted entry on the next build', async () => {
  const loaded = await loadConfigFromFile(
    { command: 'build', mode: 'oss' },
    fileURLToPath(new URL('electron.vite.test.config.ts', import.meta.url)),
    fileURLToPath(new URL('../', import.meta.url)),
    'silent'
  )
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lody-clean-test-output-')))
  try {
    const source = join(root, 'source')
    await mkdir(source)
    const current = join(source, 'current.js')
    const probe = join(source, 'probe.js')
    await writeFile(current, 'globalThis.current = 1')
    await writeFile(probe, 'globalThis.probe = 1')
    const sentinel = join(root, 'do-not-delete.txt')
    await writeFile(sentinel, 'sibling')
    for (const name of ['main', 'preload', 'renderer']) {
      const section = loaded.config[name]
      const output = join(root, '.test-build', name)
      const compile = async (input) => {
        await cleanTestBuildOutput(root, output)
        return build({
          configFile: false,
          root: source,
          logLevel: 'silent',
          plugins: [
            testOutputBoundary(root),
            ...section.plugins.filter((plugin) => plugin?.name === 'lody-test-build-marker')
          ],
          build: {
            ...section.build,
            outDir: output,
            lib: undefined,
            rollupOptions: { input, output: { entryFileNames: '[name].js' } }
          }
        })
      }
      await compile({ current, 'native-storage-smoke': probe })
      await readFile(join(output, 'native-storage-smoke.js'))
      await compile({ current })
      await readFile(join(output, 'current.js'))
      await readFile(join(output, 'test-build.json'))
      await assert.rejects(readFile(join(output, 'native-storage-smoke.js')), { code: 'ENOENT' })
      assert.equal(await readFile(sentinel, 'utf8'), 'sibling')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

void test('real Vite rejects a linked output before touching its external contents', async () => {
  const directory = fileURLToPath(new URL('../', import.meta.url))
  const loaded = await loadConfigFromFile(
    { command: 'build', mode: 'oss' },
    fileURLToPath(new URL('electron.vite.test.config.ts', import.meta.url)),
    directory,
    'silent'
  )
  const checkout = fileURLToPath(new URL('../../../', import.meta.url))
  await mkdir(join(checkout, '.test-build'), { recursive: true })
  const base = await mkdtemp(join(checkout, '.test-build', 'boundary-'))
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'public-outside-')))
  try {
    const source = join(base, 'source')
    await mkdir(source)
    await writeFile(join(source, 'entry.js'), 'globalThis.current = 1')
    await writeFile(join(outside, 'sentinel'), 'keep')
    const output = join(base, 'output')
    await symlink(outside, output, 'dir')
    await assert.rejects(
      build({
        configFile: false,
        root: source,
        logLevel: 'silent',
        plugins: loaded.config.main.plugins.filter((p) =>
          ['lody-test-build-marker', 'lody-test-output-boundary'].includes(p?.name)
        ),
        build: {
          ...loaded.config.main.build,
          outDir: output,
          lib: undefined,
          rollupOptions: { input: join(source, 'entry.js') }
        }
      }),
      /unsafe_test_build_output/
    )
    assert.equal(await readFile(join(outside, 'sentinel'), 'utf8'), 'keep')
  } finally {
    await rm(base, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

void test('renderer StyleX plugin injects into entry main CSS instead of a lazy index chunk CSS', async () => {
  const directory = fileURLToPath(new URL('../', import.meta.url))
  const loaded = await loadConfigFromFile(
    { command: 'build', mode: 'oss' },
    fileURLToPath(new URL('../electron.vite.config.ts', import.meta.url)),
    directory,
    'silent'
  )
  assert.ok(loaded)
  const stylexPlugin = loaded.config.renderer.plugins.find((plugin) =>
    String(plugin?.name ?? '').includes('stylex')
  )
  assert.ok(stylexPlugin, 'Expected StyleX Vite plugin in electron renderer config')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lody-stylex-target-')))
  try {
    await mkdir(join(root, 'lazy'), { recursive: true })
    await writeFile(join(root, 'index.html'), '<script type="module" src="/main.js"></script>')
    await writeFile(join(root, 'devbar.html'), '<script type="module" src="/main.js"></script>')
    await writeFile(join(root, 'main.css'), '.entry-marker { color: black; }\n')
    await writeFile(join(root, 'lazy/index.css'), '.lazy-marker { color: gray; }\n')
    await writeFile(
      join(root, 'lazy/index.js'),
      "import './index.css'\nexport const lazyLoaded = true\n"
    )
    await writeFile(
      join(root, 'main.js'),
      [
        "import * as stylex from '@stylexjs/stylex'",
        "import './main.css'",
        'const styles = stylex.create({ root: { display: "flex" } })',
        "const readNodeOnly = async () => (await import('node:fs/promises')).readFile",
        'globalThis.__attrs = [stylex.props(styles.root), readNodeOnly]',
        "if (globalThis.__loadLazy) void import('./lazy/index.js')"
      ].join('\n')
    )
    const outDir = join(root, 'out')
    const requireFromComponents = createRequire(
      new URL('../../../packages/components/package.json', import.meta.url)
    )
    await build({
      configFile: false,
      root,
      logLevel: 'silent',
      resolve: {
        alias: {
          '@stylexjs/stylex': requireFromComponents.resolve('@stylexjs/stylex')
        }
      },
      plugins: [stylexPlugin],
      build: {
        outDir,
        minify: false,
        cssMinify: false,
        rollupOptions: {
          input: {
            index: join(root, 'index.html'),
            devbar: join(root, 'devbar.html')
          },
          output: loaded.config.renderer.build.rollupOptions.output
        }
      }
    })
    const html = await readFile(join(outDir, 'index.html'), 'utf8')
    const mainCssMatch = html.match(/assets\/main-[^"]+\.css/)
    assert.ok(mainCssMatch, `Expected index.html to link main-*.css, got:\n${html}`)
    const mainCss = await readFile(join(outDir, mainCssMatch[0]), 'utf8')
    assert.match(mainCss, /@layer stylex/)
    assert.match(mainCss, /display:\s*flex/)
    const assetDir = await import('node:fs/promises').then((fs) =>
      fs.readdir(join(outDir, 'assets'))
    )
    assert.equal(
      assetDir.some((name) => name.includes('__vite-browser-external') && name.endsWith('.css')),
      false,
      `Expected no __vite-browser-external-*.css asset, got: ${assetDir.join(', ')}`
    )
    const lazyCssName = assetDir.find((name) => /^index-[^/]+\.css$/.test(name))
    assert.ok(lazyCssName, `Expected lazy index-*.css asset, got: ${assetDir.join(', ')}`)
    const lazyCss = await readFile(join(outDir, 'assets', lazyCssName), 'utf8')
    assert.doesNotMatch(lazyCss, /@layer stylex/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

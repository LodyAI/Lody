import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { loadConfigFromFile } from 'electron-vite'
const directory = fileURLToPath(new URL('.', import.meta.url))
async function config(mode = 'oss') {
  return (
    await loadConfigFromFile(
      { command: 'build', mode },
      fileURLToPath(new URL('./electron.vite.config.ts', import.meta.url)),
      directory
    )
  ).config
}
const cloudEnv = {
  VITE_LODY_PLATFORM: 'cloud',
  LODY_ENV: 'production',
  VITE_CONVEX_DEPLOY_URL: 'https://deploy.example.test',
  VITE_CONVEX_SITE_URL: 'https://auth.example.test',
  VITE_SERVER_URL: 'https://server.example.test',
  VITE_SITE_URL: 'https://site.example.test',
  VITE_ELECTRON_UPDATE_URL: 'https://updates.example.test/production',
  VITE_ELECTRON_UPDATE_CHANNEL: 'latest'
}
test('default local discards inherited cloud values and telemetry', async (t) => {
  const old = { ...process.env }
  t.after(() => {
    process.env = old
  })
  Object.assign(process.env, cloudEnv, {
    VITE_PUBLIC_POSTHOG_HOST: 'https://analytics.example.test',
    LODY_LORO_STREAMS_WS_ENABLED: '1',
    VITE_LORO_STREAMS_WS_ENABLED: '1'
  })
  delete process.env.VITE_LODY_PLATFORM
  const built = await config()
  assert.equal(built.main.define['import.meta.env.VITE_LODY_PLATFORM'], '"local"')
  assert.equal(built.renderer.envDir, false)
  assert.equal(built.renderer.define['import.meta.env.VITE_SERVER_URL'], undefined)
  assert.equal(process.env.VITE_PUBLIC_POSTHOG_HOST, undefined)
  assert.equal(built.renderer.define['import.meta.env.VITE_LORO_STREAMS_WS_ENABLED'], undefined)
})
test('explicit cloud fails closed for each missing required endpoint', async (t) => {
  const old = { ...process.env }
  t.after(() => {
    process.env = old
  })
  for (const key of Object.keys(cloudEnv).filter(
    (k) => k.startsWith('VITE_') && k !== 'VITE_LODY_PLATFORM'
  )) {
    Object.assign(process.env, cloudEnv)
    delete process.env[key]
    await assert.rejects(config('production'), new RegExp(key))
  }
})
test('explicit cloud injects audited endpoints, cloud CSP and update identity', async (t) => {
  const old = { ...process.env }
  t.after(() => {
    process.env = old
  })
  Object.assign(process.env, cloudEnv)
  const built = await config('production')
  assert.equal(built.main.define['import.meta.env.VITE_LODY_PLATFORM'], '"cloud"')
  assert.equal(
    built.renderer.define['import.meta.env.VITE_SERVER_URL'],
    built.main.define['import.meta.env.VITE_SERVER_URL']
  )
  assert.equal(
    JSON.parse(built.main.define.__LODY_BUILD_ENDPOINTS__).VITE_SERVER_URL,
    cloudEnv.VITE_SERVER_URL
  )
  assert.equal(built.renderer.envDir, false)
  assert.ok(built.renderer.plugins.some((p) => p?.name === 'lody-electron-cloud-renderer-csp'))
  assert.ok(built.main.plugins.some((p) => p?.name === 'lody-electron-update-config-manifest'))
  assert.ok(built.main.build.externalizeDeps.include.includes('better-sqlite3'))
})

test('Cloud gives main and renderer the same Streams WebSocket setting', async (t) => {
  const old = { ...process.env }
  t.after(() => {
    process.env = old
  })
  const key = 'VITE_LORO_STREAMS_WS_ENABLED'
  for (const [flag, legacy, expected] of [
    [undefined, undefined, '0'],
    ['1', undefined, '1'],
    ['true', '0', '1'],
    ['0', '1', '0'],
    [undefined, 'true', '1'],
    ['on', '1', '0']
  ]) {
    Object.assign(process.env, cloudEnv)
    delete process.env.LODY_LORO_STREAMS_WS_ENABLED
    delete process.env[key]
    if (flag !== undefined) process.env.LODY_LORO_STREAMS_WS_ENABLED = flag
    if (legacy !== undefined) process.env[key] = legacy
    const built = await config('production')
    assert.equal(built.main.define[`import.meta.env.${key}`], JSON.stringify(expected))
    assert.equal(built.renderer.define[`import.meta.env.${key}`], JSON.stringify(expected))
  }
})

test('local main and preload bundle every workspace dependency', async () => {
  const built = await config()
  for (const section of [built.main, built.preload]) {
    const { exclude } = section.build.externalizeDeps
    for (const name of ['@lody/cloud-api', '@lody/loro-streams-rpc', '@lody/shared']) {
      assert.ok(exclude.includes(name), `${name} must be bundled, not required at runtime`)
    }
  }
  assert.equal(built.main.define.__LODY_NEXT_BUILD__, 'false')
})

test('LODY_NEXT=1 builds only the local Next renderer entry with wasm-safe CSP and refuses cloud', async (t) => {
  const old = { ...process.env }
  t.after(() => {
    process.env = old
  })
  process.env.LODY_NEXT = '1'
  delete process.env.VITE_LODY_PLATFORM
  const built = await config('oss')
  assert.equal(built.main.define.__LODY_NEXT_BUILD__, 'true')
  assert.deepEqual(Object.keys(built.renderer.build.rollupOptions.input), ['index', 'recovery'])
  const entryPlugin = built.renderer.plugins.find((p) => p?.name === 'lody-next-entry')
  assert.ok(entryPlugin)
  const sampleHtml =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'self\';" /><!-- lody:boot-shell-head --><div id="root"><!-- lody:boot-shell --></div><script type="module" src="/src/main.tsx"></script>'
  const transformed = entryPlugin.transformIndexHtml.handler(sampleHtml, {
    path: '/index.html',
    filename: '/tmp/src/renderer/index.html'
  })
  assert.ok(transformed.includes('src="/src/next/index.tsx"'))
  assert.ok(transformed.includes("script-src 'self' 'wasm-unsafe-eval'"))
  assert.ok(!transformed.includes("script-src 'self' 'unsafe-inline'"))
  // The embedded SDK initializes from bytes. It must not require network
  // requests or a data: exception under file://.
  assert.ok(transformed.includes("connect-src 'self' blob:;"))
  assert.throws(
    () =>
      entryPlugin.transformIndexHtml.handler('<script src="/src/main.tsx"></script>', {
        path: '/index.html',
        filename: '/tmp/src/renderer/index.html'
      }),
    /Content-Security-Policy/
  )
  assert.ok(!transformed.includes('boot-shell'))
  assert.ok(!transformed.includes('https://'))
  const recoveryHtml = '<script type="module" src="/src/recovery-entry.ts"></script>'
  assert.equal(
    entryPlugin.transformIndexHtml.handler(recoveryHtml, {
      path: '/recovery.html',
      filename: '/tmp/src/renderer/recovery.html'
    }),
    recoveryHtml
  )
  Object.assign(process.env, cloudEnv, { LODY_NEXT: '1' })
  const nextCloud = await config('production')
  assert.equal(nextCloud.main.define.__LODY_NEXT_BUILD__, 'true')
  assert.equal(nextCloud.main.define.__LODY_NEXT_CLOUD_BUILD__, 'true')
  assert.equal(nextCloud.preload.define.__LODY_NEXT_CLOUD_BUILD__, 'true')
  assert.equal(built.main.define.__LODY_NEXT_CLOUD_BUILD__, 'false')
  assert.deepEqual(Object.keys(nextCloud.renderer.build.rollupOptions.input), ['index', 'recovery'])
  const cloudEntryPlugin = nextCloud.renderer.plugins.find((p) => p?.name === 'lody-next-entry')
  assert.ok(cloudEntryPlugin)
  const cloudTransformed = cloudEntryPlugin.transformIndexHtml.handler(sampleHtml, {
    path: '/index.html',
    filename: '/tmp/src/renderer/index.html'
  })
  assert.ok(cloudTransformed.includes('src="/src/next/CloudEntry.tsx"'))
  assert.ok(cloudTransformed.includes("script-src 'self' 'wasm-unsafe-eval'"))
  assert.ok(cloudTransformed.includes("connect-src 'self' blob:;"))
  assert.ok(!cloudTransformed.includes('boot-shell'))
  assert.ok(!cloudTransformed.includes('https://'))
  assert.equal(
    cloudEntryPlugin.transformIndexHtml.handler(recoveryHtml, {
      path: '/recovery.html',
      filename: '/tmp/src/renderer/recovery.html'
    }),
    recoveryHtml
  )
})

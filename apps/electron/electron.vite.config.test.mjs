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
  assert.equal(built.main.define.__LODY_NEXT_CLOUD_BUILD__, 'false')
  assert.equal(built.preload.define.__LODY_NEXT_BUILD__, 'false')
  assert.equal(built.preload.define.__LODY_NEXT_CLOUD_BUILD__, 'false')
})

test('retired LODY_NEXT=1 is rejected and standard builds keep main.tsx inputs with false defines', async (t) => {
  const old = { ...process.env }
  t.after(() => {
    process.env = old
  })
  delete process.env.VITE_LODY_PLATFORM
  delete process.env.LODY_NEXT
  const local = await config('oss')
  assert.equal(local.main.define.__LODY_NEXT_BUILD__, 'false')
  assert.equal(local.main.define.__LODY_NEXT_CLOUD_BUILD__, 'false')
  assert.equal(local.preload.define.__LODY_NEXT_BUILD__, 'false')
  assert.equal(local.preload.define.__LODY_NEXT_CLOUD_BUILD__, 'false')
  assert.deepEqual(Object.keys(local.renderer.build.rollupOptions.input), [
    'index',
    'devbar',
    'prImage',
    'recovery'
  ])
  assert.ok(!local.renderer.plugins.some((p) => p?.name === 'lody-next-entry'))

  Object.assign(process.env, cloudEnv)
  delete process.env.LODY_NEXT
  const cloud = await config('production')
  assert.equal(cloud.main.define.__LODY_NEXT_BUILD__, 'false')
  assert.equal(cloud.main.define.__LODY_NEXT_CLOUD_BUILD__, 'false')
  assert.equal(cloud.preload.define.__LODY_NEXT_BUILD__, 'false')
  assert.equal(cloud.preload.define.__LODY_NEXT_CLOUD_BUILD__, 'false')
  assert.ok(!cloud.renderer.plugins.some((p) => p?.name === 'lody-next-entry'))

  process.env.LODY_NEXT = '1'
  delete process.env.VITE_LODY_PLATFORM
  await assert.rejects(
    config('oss'),
    /Parallel LODY_NEXT renderer shell has been retired; build standard main\.tsx Desktop with LODY_REQUIRE_CANONICAL_WASM=1 instead/
  )

  Object.assign(process.env, cloudEnv, { LODY_NEXT: '1' })
  await assert.rejects(
    config('production'),
    /Parallel LODY_NEXT renderer shell has been retired; build standard main\.tsx Desktop with LODY_REQUIRE_CANONICAL_WASM=1 instead/
  )
})

test('canonical Wasm requirement defaults on for cloud nightly/canary and stays off for local/stable/staging', async (t) => {
  const old = { ...process.env }
  t.after(() => {
    process.env = old
  })
  delete process.env.VITE_LODY_PLATFORM
  delete process.env.LODY_RELEASE_CHANNEL
  delete process.env.LODY_REQUIRE_CANONICAL_WASM
  delete process.env.LODY_NEXT_PACKAGE
  const local = await config('oss')
  assert.equal(local.renderer.define.__LODY_REQUIRE_CANONICAL_WASM__, 'false')

  Object.assign(process.env, cloudEnv)
  delete process.env.LODY_RELEASE_CHANNEL
  const stable = await config('production')
  assert.equal(stable.renderer.define.__LODY_REQUIRE_CANONICAL_WASM__, 'false')

  Object.assign(process.env, cloudEnv, {
    LODY_ENV: 'staging',
    VITE_ELECTRON_UPDATE_URL: 'https://updates.example.test/staging',
    VITE_ELECTRON_UPDATE_CHANNEL: 'next'
  })
  delete process.env.LODY_RELEASE_CHANNEL
  const staging = await config('staging')
  assert.equal(staging.renderer.define.__LODY_REQUIRE_CANONICAL_WASM__, 'false')

  Object.assign(process.env, cloudEnv, {
    LODY_ENV: 'production',
    LODY_RELEASE_CHANNEL: 'nightly',
    LODY_NIGHTLY_VERSION: '0.114.0-nightly.1',
    LODY_NIGHTLY_BUILD_NUMBER: '1',
    LODY_SOURCE_SHA: 'a'.repeat(40),
    LODY_BUILD_TIMESTAMP: '2026-12-21T00:00:00.000Z',
    LODY_BUILD_RUN_ID: '1',
    VITE_ELECTRON_UPDATE_URL: 'https://updates.example.test/production/nightly',
    VITE_ELECTRON_UPDATE_CHANNEL: 'nightly'
  })
  const nightly = await config('production')
  assert.equal(nightly.renderer.define.__LODY_REQUIRE_CANONICAL_WASM__, 'true')
})

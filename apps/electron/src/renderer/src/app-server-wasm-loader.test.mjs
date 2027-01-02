import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  defaultCanonicalWasmOutDir,
  ensureCanonicalNextWasm,
  hasCanonicalWasmBundle,
  parseBuildNextWasmArgs
} from '../../../scripts/build-next-wasm.mjs'
import { createCanonicalWasmLoader, loadCanonicalWasmModule } from './app-server-wasm-loader.ts'

function makeFakeWasmModule(initCalls, createdClients = []) {
  class NextClient {
    constructor(scopeId, inputSubmit, inputReceipt, turnStop) {
      this.args = { scopeId, inputSubmit, inputReceipt, turnStop }
      createdClients.push(this)
    }
    watch() {
      return '{}'
    }
    read() {
      return '{}'
    }
    read_range() {
      return '{}'
    }
    submit() {
      return '{}'
    }
    lookup() {
      return '{}'
    }
    stop() {
      return '{}'
    }
    watch_close() {}
    call_cancel() {}
    finish() {}
    receive() {
      return '{}'
    }
    receive_range() {
      return '{}'
    }
    receive_refresh() {
      return 'null'
    }
    notice() {
      return '{}'
    }
    close() {}
    fail() {}
    disconnect(reason) {
      this.lastDisconnect = reason
    }
    check_retention(ms) {
      this.lastRetention = ms
    }
    free() {
      this.freed = true
    }
  }

  class NextTransport {
    state() {
      return 'connected'
    }
    set_network_hint(hint) {
      this.lastHint = hint
    }
    watch() {
      return {
        close() {},
        free() {}
      }
    }
    reconnect() {
      return 1
    }
    connected() {}
    disconnect() {}
    is_current() {
      return true
    }
    free() {}
  }

  return {
    default: async (arg) => {
      initCalls.push(arg)
    },
    NextClient,
    NextTransport
  }
}

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function writeBundle(outDir, js = 'export default function init() {}', wasm = 'wasm-bytes') {
  mkdirSync(outDir, { recursive: true })
  writeFileSync(path.join(outDir, 'lody_next_wasm.js'), js, 'utf8')
  writeFileSync(path.join(outDir, 'lody_next_wasm_bg.wasm'), wasm, 'utf8')
}

void test('loader returns null when optional bundle is absent, yet rejects when required is true (even after null)', async () => {
  const loader = createCanonicalWasmLoader({})

  assert.equal(await loader(), null)
  await assert.rejects(() => loader({ required: true }), {
    message: 'canonical_wasm_bundle_missing'
  })
  // Non-required remains compatible after a required rejection.
  assert.equal(await loader({ required: false }), null)
})

void test('loader rejects missing partial bundle when required and does not cache the failure', async () => {
  let available = false
  const initCalls = []
  const createdClients = []
  const rawMod = makeFakeWasmModule(initCalls, createdClients)
  const loader = createCanonicalWasmLoader(() =>
    available
      ? {
          loadJs: async () => rawMod,
          loadWasm: async () => ({
            default: `data:application/wasm;base64,${Buffer.from([0x00, 0x61, 0x73, 0x6d]).toString('base64')}`
          })
        }
      : { loadJs: async () => rawMod }
  )

  await assert.rejects(() => loader({ required: true }), {
    message: 'canonical_wasm_bundle_missing'
  })

  available = true
  const loaded = await loader({ required: true })
  assert.ok(loaded)
  assert.equal(initCalls.length, 1)
  assert.deepEqual(Array.from(initCalls[0].module_or_path), [0x00, 0x61, 0x73, 0x6d])

  // Subsequent calls share the initialized module.
  assert.equal(await loader(), loaded)
  assert.equal(initCalls.length, 1)

  const client = loaded.createClient(7, {
    inputSubmit: true,
    inputReceipt: true,
    turnStop: false
  })
  assert.deepEqual(createdClients[0].args, {
    scopeId: 7,
    inputSubmit: true,
    inputReceipt: true,
    turnStop: false
  })
  assert.equal(client.receive_refresh(1, '{}'), JSON.stringify({ kind: 'unchanged' }))
  client.check_retention(-5.8)
  assert.equal(createdClients[0].lastRetention, 0n)
  client.disconnect()
  assert.equal(createdClients[0].lastDisconnect, JSON.stringify({ kind: 'remoteOrUnverified' }))
})

void test('loader clears cached failure when initialization rejects so retry can succeed', async () => {
  let attempt = 0
  const initCalls = []
  const fetchedUrls = []
  const rawMod = makeFakeWasmModule(initCalls)
  const loader = createCanonicalWasmLoader({
    loadJs: async () => rawMod,
    loadWasm: async () => {
      attempt += 1
      if (attempt === 1) return { default: 'data:application/wasm,not-base64' }
      if (attempt === 2) return { default: 'not-a-valid-url' }
      return {
        default:
          'file:///app/Contents/Resources/app.asar/out/renderer/assets/lody_next_wasm_bg-abc.wasm'
      }
    },
    fetchBytes: async (url) => {
      fetchedUrls.push(url)
      return new Uint8Array([0x00, 0x61, 0x73, 0x6d])
    }
  })

  await assert.rejects(() => loader({ required: true }), {
    message: 'canonical_wasm_invalid_data_url'
  })
  await assert.rejects(() => loader({ required: true }), {
    message: 'canonical_wasm_invalid_url'
  })

  const loaded = await loader({ required: true })
  assert.ok(loaded)
  assert.deepEqual(fetchedUrls, [
    'file:///app/Contents/Resources/app.asar/out/renderer/assets/lody_next_wasm_bg-abc.wasm'
  ])
  assert.deepEqual(Array.from(initCalls[0].module_or_path), [0x00, 0x61, 0x73, 0x6d])
})

void test('loader fetches packaged asset URL via default fetch and clears cache on HTTP failure', async () => {
  const originalFetch = globalThis.fetch
  let failOnce = true
  const initCalls = []
  const rawMod = makeFakeWasmModule(initCalls)
  globalThis.fetch = async (url) => {
    assert.equal(
      url,
      'file:///app/Resources/app.asar/out/renderer/assets/lody_next_wasm_bg-1234.wasm'
    )
    if (failOnce) {
      failOnce = false
      return { ok: false, status: 404 }
    }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]).buffer
    }
  }
  try {
    const loader = createCanonicalWasmLoader({
      loadJs: async () => rawMod,
      loadWasm: async () => ({
        default: 'file:///app/Resources/app.asar/out/renderer/assets/lody_next_wasm_bg-1234.wasm'
      })
    })
    await assert.rejects(() => loader({ required: true }), {
      message: 'canonical_wasm_fetch_failed:404'
    })
    const loaded = await loader({ required: true })
    assert.ok(loaded)
    assert.deepEqual(Array.from(initCalls[0].module_or_path), [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
  } finally {
    globalThis.fetch = originalFetch
  }
})

void test('default loadCanonicalWasmModule handles missing Vite glob safely in Node', async () => {
  assert.equal(await loadCanonicalWasmModule(), null)
  await assert.rejects(() => loadCanonicalWasmModule({ required: true }), {
    message: 'canonical_wasm_bundle_missing'
  })
})

void test('ensureCanonicalNextWasm skips build when bundle exists, rebuilds with --force/--release, and honors CARGO_TARGET_DIR', () => {
  const repo = makeTempDir('lody-next-wasm-test-')
  try {
    const outDir = defaultCanonicalWasmOutDir(repo)
    writeBundle(outDir)
    assert.equal(hasCanonicalWasmBundle(outDir), true)

    const skippedCalls = []
    const skipped = ensureCanonicalNextWasm({
      repoRoot: repo,
      outDir,
      env: {},
      spawn: (cmd, args) => {
        skippedCalls.push([cmd, args])
        return { status: 0 }
      }
    })
    assert.deepEqual(skipped, { built: false, present: true, outDir })
    assert.deepEqual(skippedCalls, [])

    // Empty file must be treated as missing.
    writeFileSync(path.join(outDir, 'lody_next_wasm_bg.wasm'), '', 'utf8')
    assert.equal(hasCanonicalWasmBundle(outDir), false)

    const customTarget = path.join(repo, 'custom-target')
    const builtWasmPath = path.join(
      customTarget,
      'wasm32-unknown-unknown',
      'release',
      'lody_next_wasm.wasm'
    )
    const calls = []
    const built = ensureCanonicalNextWasm({
      repoRoot: repo,
      outDir,
      force: true,
      env: { CARGO_TARGET_DIR: customTarget, LODY_RELEASE_WASM: '1' },
      spawn: (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts.cwd })
        if (cmd === 'cargo') {
          mkdirSync(path.dirname(builtWasmPath), { recursive: true })
          writeFileSync(builtWasmPath, 'built-wasm', 'utf8')
          return { status: 0 }
        }
        if (cmd === 'wasm-bindgen') {
          writeBundle(outDir)
          return { status: 0 }
        }
        return { status: 1, stderr: 'unexpected command' }
      }
    })
    assert.deepEqual(built, { built: true, present: true, outDir })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].cmd, 'cargo')
    assert.equal(calls[0].cwd, path.join(repo, 'apps', 'cli-rs'))
    assert.deepEqual(calls[0].args, [
      'build',
      '--locked',
      '-p',
      'lody-next-wasm',
      '--target',
      'wasm32-unknown-unknown',
      '--release'
    ])
    assert.equal(calls[1].cmd, 'wasm-bindgen')
    assert.deepEqual(calls[1].args, [builtWasmPath, '--out-dir', outDir, '--target', 'web'])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

void test('ensureCanonicalNextWasm fails loudly when cargo, wasm-bindgen, or generated outputs are missing', () => {
  const repo = makeTempDir('lody-next-wasm-fail-')
  try {
    const outDir = defaultCanonicalWasmOutDir(repo)
    assert.throws(
      () =>
        ensureCanonicalNextWasm({
          repoRoot: repo,
          outDir,
          require: true,
          env: {},
          spawn: () => ({ status: 1, stderr: 'target wasm32-unknown-unknown not installed' })
        }),
      /\[next-wasm\] \(required\) cargo build lody-next-wasm failed.*wasm32-unknown-unknown/
    )

    const debugWasm = path.join(
      repo,
      'apps',
      'cli-rs',
      'target',
      'wasm32-unknown-unknown',
      'debug',
      'lody_next_wasm.wasm'
    )
    assert.throws(
      () =>
        ensureCanonicalNextWasm({
          repoRoot: repo,
          outDir,
          require: true,
          env: {},
          spawn: (cmd) => {
            if (cmd === 'cargo') {
              mkdirSync(path.dirname(debugWasm), { recursive: true })
              writeFileSync(debugWasm, 'wasm', 'utf8')
              return { status: 0 }
            }
            return { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }
          }
        }),
      /wasm-bindgen failed.*ENOENT.*cargo install wasm-bindgen-cli/
    )

    assert.throws(
      () =>
        ensureCanonicalNextWasm({
          repoRoot: repo,
          outDir,
          require: true,
          env: {},
          spawn: (cmd) => {
            if (cmd === 'cargo') {
              mkdirSync(path.dirname(debugWasm), { recursive: true })
              writeFileSync(debugWasm, 'wasm', 'utf8')
            }
            return { status: 0 }
          }
        }),
      /canonical Wasm bundle is missing or empty/
    )

    assert.deepEqual(parseBuildNextWasmArgs(['--force', '--release', '--require']), {
      force: true,
      release: true,
      require: true,
      outDir: undefined
    })
    assert.throws(() => parseBuildNextWasmArgs(['--out-dir']), /Missing value for --out-dir/)
    assert.throws(() => parseBuildNextWasmArgs(['--bogus']), /Unknown option: --bogus/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

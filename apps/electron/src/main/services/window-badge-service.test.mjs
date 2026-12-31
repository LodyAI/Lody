import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)

async function loadWindowBadgeModule() {
  const app = new EventEmitter()
  const source = await readFile(new URL('./window-badge-service.ts', import.meta.url), 'utf8')
  const exports = {}
  runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS
      }
    }).outputText,
    {
      exports,
      console,
      process: { platform: 'darwin' },
      require: (id) => (id === 'electron' ? { app, BrowserWindow: class {} } : require(id))
    }
  )
  return { mod: exports, app }
}

function createFakeDock() {
  const badges = []
  let bounces = 0
  return {
    badges,
    get bounces() {
      return bounces
    },
    api: {
      setBadge(value) {
        badges.push(value)
      },
      bounce() {
        bounces += 1
      }
    }
  }
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : value
}

void test('parseWindowBadge accepts bounded safe non-negative integers and rejects invalid input', async () => {
  const { mod } = await loadWindowBadgeModule()
  assert.deepEqual(plain(mod.parseWindowBadge({ unread: 0, waiting: 0 })), {
    unread: 0,
    waiting: 0
  })
  assert.deepEqual(plain(mod.parseWindowBadge({ unread: 3, waiting: 1 })), {
    unread: 3,
    waiting: 1
  })
  for (const invalid of [
    null,
    undefined,
    [],
    { unread: -1, waiting: 0 },
    { unread: 0, waiting: -1 },
    { unread: 1.5, waiting: 0 },
    { unread: Number.POSITIVE_INFINITY, waiting: 0 },
    { unread: Number.MAX_SAFE_INTEGER + 1, waiting: 0 },
    { unread: 1_000_001, waiting: 0 },
    { unread: '1', waiting: 0 },
    { unread: 1 }
  ]) {
    assert.equal(mod.parseWindowBadge(invalid), undefined)
  }
})

void test('regular and cloud mode continue summing badges across windows', async () => {
  const { mod } = await loadWindowBadgeModule()
  const dock = createFakeDock()
  const service = new mod.WindowBadgeService({
    platform: 'darwin',
    getDock: () => dock.api
  })

  service.setBadge(1, { unread: 3, waiting: 1 })
  service.setBadge(2, { unread: 2, waiting: 1 })
  assert.deepEqual(plain(service.getAggregated()), { unread: 5, waiting: 2, bounce: true })
  assert.equal(dock.badges.at(-1), '7')
  assert.equal(dock.bounces, 1)

  service.clearWindow(1)
  assert.deepEqual(plain(service.getAggregated()), { unread: 2, waiting: 1, bounce: true })
  assert.equal(dock.badges.at(-1), '3')

  service.reset()
  assert.deepEqual(plain(service.getAggregated()), { unread: 0, waiting: 0, bounce: false })
  assert.equal(dock.badges.at(-1), '')
})

void test('Next local single-workspace mode deduplicates windows and keeps remaining counts on clear', async () => {
  const { mod } = await loadWindowBadgeModule()
  const dock = createFakeDock()
  const service = new mod.WindowBadgeService({
    platform: 'darwin',
    dedupeSingleWorkspace: true,
    getDock: () => dock.api
  })

  service.setBadge(1, { unread: 3, waiting: 1 })
  service.setBadge(2, { unread: 3, waiting: 1 })
  assert.deepEqual(plain(service.getAggregated()), { unread: 3, waiting: 1, bounce: true })
  assert.equal(dock.badges.at(-1), '4')
  assert.equal(dock.bounces, 1)

  service.setBadge(2, { unread: 5, waiting: 0 })
  assert.deepEqual(plain(service.getAggregated()), { unread: 5, waiting: 1, bounce: true })
  assert.equal(dock.badges.at(-1), '6')

  // Clearing window 1 leaves window 2's contribution intact.
  service.setBadge(1, { unread: 0, waiting: 0 })
  assert.deepEqual(plain(service.getAggregated()), { unread: 5, waiting: 0, bounce: false })
  assert.equal(dock.badges.at(-1), '5')

  service.clearWindow(2)
  assert.deepEqual(plain(service.getAggregated()), { unread: 0, waiting: 0, bounce: false })
  assert.equal(dock.badges.at(-1), '')
})

void test('bindWindowBadgeToBrowserWindows drops crashed, navigated, and closed windows without wiping peers', async () => {
  const { mod, app } = await loadWindowBadgeModule()
  const badgeCounts = []
  const service = new mod.WindowBadgeService({
    platform: 'linux',
    dedupeSingleWorkspace: true,
    getApp: () => ({
      setBadgeCount(value) {
        badgeCounts.push(value)
      }
    })
  })
  mod.bindWindowBadgeToBrowserWindows(service)

  const makeWindow = (id) => {
    const win = new EventEmitter()
    win.id = id
    win.webContents = new EventEmitter()
    app.emit('browser-window-created', {}, win)
    return win
  }

  const w1 = makeWindow(1)
  const w2 = makeWindow(2)
  const w3 = makeWindow(3)

  service.setBadge(w1.id, { unread: 2, waiting: 0 })
  service.setBadge(w2.id, { unread: 2, waiting: 1 })
  service.setBadge(w3.id, { unread: 2, waiting: 1 })
  assert.equal(badgeCounts.at(-1), 3)

  // In-place navigation must not clear an active window.
  w1.webContents.emit('did-start-navigation', {}, 'file:///app/index.html#a', true, true)
  service.setBadge(w1.id, { unread: 4, waiting: 0 })
  assert.equal(badgeCounts.at(-1), 5)

  // Main-frame navigation drops w1 while keeping w2/w3.
  w1.webContents.emit('did-start-navigation', {}, 'file:///app/other.html', false, true)
  assert.deepEqual(plain(service.getAggregated()), { unread: 2, waiting: 1, bounce: true })
  assert.equal(badgeCounts.at(-1), 3)

  // Crash drops w2 while keeping w3.
  w2.webContents.emit('render-process-gone')
  assert.deepEqual(plain(service.getAggregated()), { unread: 2, waiting: 1, bounce: true })
  assert.equal(badgeCounts.at(-1), 3)

  // Closing the final window leaves zero residue.
  w3.emit('closed')
  assert.deepEqual(plain(service.getAggregated()), { unread: 0, waiting: 0, bounce: false })
  assert.equal(badgeCounts.at(-1), 0)
})

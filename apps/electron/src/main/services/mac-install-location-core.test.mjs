import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applicationBundlePath,
  isInApplicationsDirectory,
  offerMoveToApplications
} from './mac-install-location-core.ts'

const dmgExecutable = '/Volumes/Lody 0.127.0-arm64/Lody.app/Contents/MacOS/Lody'

function fixture(overrides = {}) {
  const state = {
    readyCalls: 0,
    languageCalls: 0,
    messageBoxes: [],
    syncBoxes: [],
    moveCalls: 0,
    warnings: []
  }
  const options = {
    platform: 'darwin',
    packaged: true,
    e2e: false,
    executablePath: dmgExecutable,
    homeDir: '/Users/tester',
    productName: 'Lody',
    whenReady: async () => {
      state.readyCalls += 1
    },
    prepareLanguage: async () => {
      state.languageCalls += 1
    },
    translate: (key, vars) =>
      vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
    showMessageBox: async (box) => {
      state.messageBoxes.push(box)
      return { response: 0 }
    },
    showMessageBoxSync: (box) => {
      state.syncBoxes.push(box)
      return 0
    },
    moveToApplicationsFolder: () => {
      state.moveCalls += 1
      return true
    },
    warn: (message, error) => {
      state.warnings.push([message, error])
    },
    ...overrides
  }
  return { options, state }
}

test('applicationBundlePath resolves only packaged macOS app executables', () => {
  assert.equal(applicationBundlePath(dmgExecutable), '/Volumes/Lody 0.127.0-arm64/Lody.app')
  assert.equal(
    applicationBundlePath('/Applications/Lody Tech.app/Contents/MacOS/Lody'),
    '/Applications/Lody Tech.app'
  )
  assert.equal(applicationBundlePath('/usr/local/bin/node'), null)
  assert.equal(applicationBundlePath('/Applications/Lody.app/Contents/Resources/helper'), null)
})

test('isInApplicationsDirectory accepts only system and user Applications', () => {
  assert.equal(isInApplicationsDirectory('/Applications/Lody.app', '/Users/tester'), true)
  assert.equal(
    isInApplicationsDirectory('/Users/tester/Applications/Lody Nightly.app', '/Users/tester'),
    true
  )
  assert.equal(
    isInApplicationsDirectory('/Volumes/Lody 0.127.0-arm64/Lody.app', '/Users/tester'),
    false
  )
  assert.equal(
    isInApplicationsDirectory('/Users/tester/Downloads/Lody.app', '/Users/tester'),
    false
  )
  assert.equal(
    isInApplicationsDirectory('/Volumes/MyDisk/Applications/Lody.app', '/Users/tester'),
    false
  )
})

test('skips the prompt when relocation does not apply', async () => {
  const cases = [
    { platform: 'linux' },
    { packaged: false },
    { e2e: true },
    { executablePath: '/usr/local/bin/node' },
    { executablePath: '/Applications/Lody.app/Contents/MacOS/Lody' },
    {
      homeDir: '/Users/tester',
      executablePath: '/Users/tester/Applications/Lody.app/Contents/MacOS/Lody'
    }
  ]
  for (const overrides of cases) {
    const { options, state } = fixture(overrides)
    assert.equal(await offerMoveToApplications(options), 'continue')
    assert.equal(state.readyCalls, 0)
    assert.equal(state.languageCalls, 0)
    assert.equal(state.messageBoxes.length, 0)
    assert.equal(state.moveCalls, 0)
  }
})

test('offers the move with the current bundle path and continues when deferred', async () => {
  const { options, state } = fixture({
    showMessageBox: async (box) => {
      state.messageBoxes.push(box)
      return { response: 1 }
    }
  })
  assert.equal(await offerMoveToApplications(options), 'continue')
  assert.equal(state.readyCalls, 1)
  assert.equal(state.languageCalls, 1)
  assert.equal(state.moveCalls, 0)
  assert.equal(state.messageBoxes.length, 1)
  const box = state.messageBoxes[0]
  assert.equal(box.message, 'desktop.installLocation.move.message:{"appName":"Lody"}')
  assert.deepEqual(box.buttons, [
    'desktop.installLocation.move.confirm',
    'desktop.installLocation.move.later'
  ])
  assert.equal(box.defaultId, 0)
  assert.equal(box.cancelId, 1)
  assert.equal(box.title, 'Lody')
  assert.equal(
    box.detail,
    'desktop.installLocation.move.detail:{"appName":"Lody","path":"/Volumes/Lody 0.127.0-arm64/Lody.app"}'
  )
})

test('relaunches into Applications after a successful move', async () => {
  const { options, state } = fixture()
  assert.equal(await offerMoveToApplications(options), 'relaunching')
  assert.equal(state.moveCalls, 1)
  assert.equal(state.messageBoxes.length, 1)
})

test('asks before replacing an existing app in Applications', async () => {
  let conflictAllowed = null
  const { options, state } = fixture({
    showMessageBoxSync: (box) => {
      state.syncBoxes.push(box)
      return 1
    },
    moveToApplicationsFolder: (moveOptions) => {
      state.moveCalls += 1
      conflictAllowed = moveOptions.conflictHandler('exists')
      return conflictAllowed
    }
  })
  assert.equal(await offerMoveToApplications(options), 'relaunching')
  assert.equal(conflictAllowed, true)
  assert.equal(state.syncBoxes.length, 1)
  assert.equal(
    state.syncBoxes[0].message,
    'desktop.installLocation.conflict.message:{"appName":"Lody"}'
  )
  assert.deepEqual(state.syncBoxes[0].buttons, [
    'desktop.installLocation.conflict.cancel',
    'desktop.installLocation.conflict.replace'
  ])
  assert.equal(state.syncBoxes[0].defaultId, 0)
})

test('keeps the current copy running when replacement is declined', async () => {
  const { options, state } = fixture({
    moveToApplicationsFolder: (moveOptions) => {
      state.moveCalls += 1
      return moveOptions.conflictHandler('exists')
    }
  })
  assert.equal(await offerMoveToApplications(options), 'continue')
  assert.equal(state.syncBoxes.length, 1)
  assert.equal(state.messageBoxes.length, 1)
})

test('stops instead of launching a second copy when Applications copy is running', async () => {
  const { options, state } = fixture({
    moveToApplicationsFolder: (moveOptions) => {
      state.moveCalls += 1
      assert.equal(moveOptions.conflictHandler('existsAndRunning'), false)
      return false
    }
  })
  assert.equal(await offerMoveToApplications(options), 'quit')
  assert.equal(state.syncBoxes.length, 1)
  assert.equal(
    state.syncBoxes[0].message,
    'desktop.installLocation.conflictRunning.message:{"appName":"Lody"}'
  )
  assert.deepEqual(state.syncBoxes[0].buttons, ['desktop.dialog.ok'])
})

test('reports a failed move and keeps starting from the current location', async () => {
  const failure = new Error('copy failed')
  const { options, state } = fixture({
    moveToApplicationsFolder: () => {
      state.moveCalls += 1
      throw failure
    }
  })
  assert.equal(await offerMoveToApplications(options), 'continue')
  assert.equal(state.messageBoxes.length, 2)
  assert.equal(state.messageBoxes[1].type, 'error')
  assert.equal(
    state.messageBoxes[1].message,
    'desktop.installLocation.failed.message:{"appName":"Lody"}'
  )
  assert.equal(state.messageBoxes[1].detail, 'copy failed')
  assert.deepEqual(state.warnings, [['[Electron] Failed to move the app to Applications', failure]])
})

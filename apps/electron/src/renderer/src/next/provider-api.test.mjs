import assert from 'node:assert/strict'
import test from 'node:test'
import { providerApi, providerFlow } from './provider-api.ts'

const available = {
  agentType: 'codex',
  name: 'Codex',
  detected: true,
  status: 'available',
  configId: null
}
const pending = { ...available, status: 'preparing', configId: 'local-codex' }
const loginRequired = { ...pending, status: 'awaitingAuth' }
const added = { ...pending, status: 'added' }

function setup(initial, command) {
  let current = initial
  let view
  const choices = []
  const flow = providerFlow(
    providerApi(async (route, data) => {
      assert.equal(route, 'nextProvider')
      if (data.action === 'list') return { items: [current] }
      return command(data, (row) => {
        current = row
      })
    }),
    (next) => {
      view = next
    },
    (choice) => choices.push(choice)
  )
  return { flow, choices, state: () => view }
}

void test('local settings and pending setup cannot be chosen until the owner publishes a real Agent', async () => {
  const save = Promise.withResolvers()
  let settle
  const { flow, choices, state } = setup(
    { ...available, env: { private: 'ignored' } },
    async (data, publish) => {
      if (data.action === 'add') {
        assert.deepEqual(data, { action: 'add', agentType: 'codex' })
        await save.promise
        publish(pending)
        settle = () => publish(loginRequired)
      } else {
        assert.deepEqual(data, { action: 'retry', agentType: 'codex', configId: 'local-codex' })
        publish(added)
      }
    }
  )
  await flow.load()
  flow.use()
  const adding = flow.load('add')
  assert.equal(state().busy, 'add')
  save.resolve()
  await adding
  flow.use()
  assert.equal(state().current.status, 'preparing')
  assert.deepEqual(choices, [])
  settle()
  await flow.poll()
  assert.equal(state().current.status, 'awaitingAuth')
  await flow.load('retry')
  assert.equal(state().current.status, 'added')
  flow.use()
  assert.deepEqual(choices, [{ id: 'local-codex', name: 'Codex' }])
})

void test('a login without a matching published id never selects a replacement Agent', async () => {
  for (const published of [loginRequired, { ...added, configId: 'replacement' }, added]) {
    const { flow, choices, state } = setup(loginRequired, (data, publish) => {
      if (data.action === 'signIn') {
        assert.deepEqual(data, { action: 'signIn', agentType: 'codex', configId: 'local-codex' })
        return { ticket: 'run' }
      }
      assert.deepEqual(data, { action: 'progress', ticket: 'run' })
      publish(published)
      return { status: 'verified' }
    })
    await flow.load()
    await flow.signIn()
    await flow.poll()
    assert.equal(state().login, null)
    if (published === added) {
      assert.deepEqual(choices, [{ id: 'local-codex', name: 'Codex' }])
    } else {
      assert.equal(state().error, 'signIn')
      assert.deepEqual(choices, [])
    }
  }
})

void test('cancel clears the device code at once and fences a late login result', async () => {
  const late = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  let progress = {
    status: 'authorize',
    userCode: 'ABCD-1234',
    url: 'https://auth.openai.com/codex/device'
  }
  const { flow, choices, state } = setup(added, (data) => {
    if (data.action === 'signIn') return { ticket: 'first' }
    if (data.action === 'progress') return progress
    assert.deepEqual(data, { action: 'cancelSignIn', ticket: 'first' })
    return stopped.promise
  })
  await flow.load()
  await flow.signIn()
  await flow.poll()
  assert.equal(state().login.userCode, 'ABCD-1234')
  progress = late.promise
  const waiting = flow.poll()
  const cancelling = flow.cancel()
  assert.equal(state().login, null)
  late.resolve({ status: 'verified' })
  await waiting
  stopped.resolve(null)
  await cancelling
  assert.equal(state().login, null)
  assert.deepEqual(choices, [])
})

void test('an abandoned sign-in reply is cancelled on its own connection, without changing the next window', async () => {
  const started = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const { flow, state, choices } = setup(loginRequired, (data) => {
    if (data.action === 'signIn') return started.promise
    stopped.resolve(data)
    return null
  })
  await flow.load()
  const signing = flow.signIn()
  const oldView = state()
  flow.close()
  started.resolve({ ticket: 'old-window' })
  await signing
  assert.deepEqual(await stopped.promise, { action: 'cancelSignIn', ticket: 'old-window' })
  assert.equal(state(), oldView)
  assert.deepEqual(choices, [])
})

void test('failed setup stays retryable and never shows raw daemon details', async () => {
  const { flow, state } = setup(loginRequired, (data, publish) => {
    if (data.action === 'retry') throw new Error('private details')
    assert.deepEqual(data, { action: 'cancelSetup', agentType: 'codex', configId: 'local-codex' })
    publish(available)
  })
  await flow.load()
  await flow.load('retry')
  assert.equal(state().busy, null)
  assert.equal(state().error, 'request')
  assert.deepEqual(state().current, loginRequired)
  await flow.load()
  await flow.load('cancelSetup')
  assert.equal(state().current.status, 'available')
})

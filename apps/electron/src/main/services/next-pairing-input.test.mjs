import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_OUTPUT_BYTES,
  MAX_PAIRING_STRING_BYTES,
  MAX_PROMPT_TIMEOUT_MS,
  createNextPairingInput,
  resolvePairingPromptPlan
} from './next-pairing-input.ts'

function makeContext(overrides = {}) {
  const controller = new AbortController()
  return {
    controller,
    context: {
      connectionId: 'conn-secret-name',
      attemptId: 'att-dynamic-id',
      workspaceId: 'ws-dynamic-id',
      workspaceName: 'Evil " ; rm -rf /',
      expiresAt: 100_000,
      owner: { isDestroyed: () => false },
      signal: controller.signal,
      ...overrides
    }
  }
}

void test('resolvePairingPromptPlan uses fixed static native commands and strips unrelated env vars', () => {
  const dirtyEnv = {
    PATH: '/tmp/evil:/usr/bin',
    HOME: '/home/u',
    TMPDIR: '/tmp',
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-0',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    XAUTHORITY: '/home/u/.Xauthority',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    OPENAI_API_KEY: 'sk-should-not-leak',
    LODY_TOKEN: 'tok-should-not-leak',
    LD_PRELOAD: '/tmp/evil.so',
    GTK_MODULES: 'evil',
    NODE_OPTIONS: '--inspect'
  }

  const mac = resolvePairingPromptPlan('darwin', dirtyEnv)
  assert.ok(mac)
  assert.equal(mac.command, '/usr/bin/osascript')
  assert.equal(mac.args[0], '-e')
  assert.match(mac.args[1], /with hidden answer/)
  assert.deepEqual(mac.env, { PATH: '/usr/bin:/bin', HOME: '/home/u', TMPDIR: '/tmp' })

  const linux = resolvePairingPromptPlan('linux', dirtyEnv)
  assert.ok(linux)
  assert.equal(linux.command, '/usr/bin/zenity')
  assert.ok(linux.args.includes('--entry'))
  assert.ok(linux.args.includes('--hide-text'))
  assert.deepEqual(linux.env, {
    PATH: '/usr/bin:/bin',
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-0',
    XAUTHORITY: '/home/u/.Xauthority',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    HOME: '/home/u'
  })

  assert.equal(resolvePairingPromptPlan('win32', dirtyEnv), null)
})

void test('createNextPairingInput never passes dynamic context strings and enforces bounds', async () => {
  const seen = []
  const prompt = createNextPairingInput({
    platform: 'darwin',
    env: { HOME: '/Users/alice', SECRET_ENV: 'nope' },
    now: () => 10_000,
    run: async (plan, limits) => {
      seen.push({ plan, limits })
      return { code: 0, signal: null, stdout: 'lody-pair-code-123\n', stderr: '' }
    }
  })

  const { context } = makeContext({ expiresAt: 10_000 + MAX_PROMPT_TIMEOUT_MS + 60_000 })
  const code = await prompt(context)
  assert.equal(code, 'lody-pair-code-123')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].limits.timeoutMs, MAX_PROMPT_TIMEOUT_MS)
  assert.equal(seen[0].limits.maxOutputBytes, MAX_OUTPUT_BYTES)
  assert.equal(seen[0].limits.signal, context.signal)

  const serializedPlan = JSON.stringify(seen[0].plan)
  for (const dynamic of [
    context.connectionId,
    context.attemptId,
    context.workspaceId,
    context.workspaceName,
    'rm -rf',
    'SECRET_ENV',
    'nope'
  ]) {
    assert.ok(!serializedPlan.includes(dynamic), `dynamic value leaked: ${dynamic}`)
  }
})

void test('createNextPairingInput cancels cleanly on win32, abort, expiry, destroy, errors, and invalid secrets', async () => {
  let called = 0
  const winPrompt = createNextPairingInput({
    platform: 'win32',
    env: {},
    now: () => 1_000,
    run: async () => {
      called += 1
      return { code: 0, signal: null, stdout: 'should-not-run\n', stderr: '' }
    }
  })
  assert.equal(await winPrompt(makeContext().context), null)
  assert.equal(called, 0)

  // Pre-aborted, expired, and destroyed owner never spawn.
  const macNoSpawn = createNextPairingInput({
    platform: 'darwin',
    env: {},
    now: () => 100_000,
    run: async () => {
      called += 1
      return { code: 0, signal: null, stdout: 'x\n', stderr: '' }
    }
  })
  const aborted = makeContext({ expiresAt: 200_000 })
  aborted.controller.abort()
  assert.equal(await macNoSpawn(aborted.context), null)
  assert.equal(await macNoSpawn(makeContext({ expiresAt: 100_000 }).context), null)
  assert.equal(
    await macNoSpawn(
      makeContext({ expiresAt: 200_000, owner: { isDestroyed: () => true } }).context
    ),
    null
  )
  assert.equal(called, 0)

  // Late completion after abort discards secret.
  const late = makeContext({ expiresAt: 200_000 })
  const latePrompt = createNextPairingInput({
    platform: 'linux',
    env: { DISPLAY: ':0' },
    now: () => 100_000,
    run: async () => {
      late.controller.abort()
      return { code: 0, signal: null, stdout: 'secret-late\n', stderr: '' }
    }
  })
  assert.equal(await latePrompt(late.context), null)

  // Thrown error (even containing secret text), non-zero exit, and signal kill all cancel silently.
  const failing = (fn) =>
    createNextPairingInput({ platform: 'darwin', env: {}, now: () => 1_000, run: fn })
  assert.equal(
    await failing(async () => {
      throw new Error('sensitive-raw-stderr')
    })(makeContext().context),
    null
  )
  assert.equal(
    await failing(async () => ({ code: 1, signal: null, stdout: 'secret\n', stderr: 'cancel' }))(
      makeContext().context
    ),
    null
  )
  assert.equal(
    await failing(async () => ({ code: null, signal: 'SIGKILL', stdout: 'secret\n', stderr: '' }))(
      makeContext().context
    ),
    null
  )

  // Invalid outputs: empty, padded, control/bidi chars, and oversized > 512 UTF-8 bytes.
  for (const bad of [
    '',
    '\n',
    '  padded\n',
    'bad\x00code\n',
    'bad\u202ecode\n',
    'a'.repeat(MAX_PAIRING_STRING_BYTES + 1) + '\n'
  ]) {
    assert.equal(
      await failing(async () => ({ code: 0, signal: null, stdout: bad, stderr: '' }))(
        makeContext().context
      ),
      null
    )
  }

  // Exact CRLF strip works for a valid secret.
  assert.equal(
    await failing(async () => ({ code: 0, signal: null, stdout: 'valid-code\r\n', stderr: '' }))(
      makeContext().context
    ),
    'valid-code'
  )

  // Env values containing CR/LF are dropped; abort settles promptly even if runner ignores signal.
  const sanitizedLinux = resolvePairingPromptPlan('linux', {
    DISPLAY: ':0\nEVIL=1',
    HOME: '/home/u\r\n',
    WAYLAND_DISPLAY: 'wayland-0'
  })
  assert.deepEqual(sanitizedLinux?.env, {
    PATH: '/usr/bin:/bin',
    WAYLAND_DISPLAY: 'wayland-0'
  })

  const stuck = makeContext({ expiresAt: 200_000 })
  const stuckPrompt = createNextPairingInput({
    platform: 'darwin',
    env: {},
    now: () => 100_000,
    run: () => new Promise(() => {})
  })
  const pending = stuckPrompt(stuck.context)
  stuck.controller.abort()
  assert.equal(await pending, null)
})

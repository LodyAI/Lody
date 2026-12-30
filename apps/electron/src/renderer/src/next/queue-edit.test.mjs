import assert from 'node:assert/strict'
import test from 'node:test'
import {
  QUEUE_EDIT_MAX_TEXT_BYTES,
  buildQueueEditPreview,
  canSaveQueueEdit,
  getQueueEditCopy,
  hasUnsavedQueueEdit,
  isQueueBusyError,
  isQueueEditUnknownError,
  isQueueStaleError,
  isQueueUnsupportedError,
  isValidQueueId,
  isValidQueueVersion,
  parseQueueEditCancelResult,
  parseQueueEditSaveResult,
  parseQueueEditStartResult,
  resolveEditCancelFailure,
  resolveEditSaveFailure,
  resolveEditStartError,
  utf8ByteLength,
  validateQueueEditText
} from './queue-edit.ts'

const HEX64 = 'a'.repeat(64)
const HEX64_B = 'b'.repeat(64)

void test('utf8ByteLength and validateQueueEditText enforce empty and 32KiB UTF-8 limits', () => {
  assert.equal(utf8ByteLength('abc'), 3)
  assert.equal(utf8ByteLength('中'), 3)

  assert.deepEqual(validateQueueEditText('   ', false), { ok: false, reason: 'empty', bytes: 3 })
  assert.deepEqual(validateQueueEditText('   ', true), { ok: true, bytes: 3 })
  assert.deepEqual(validateQueueEditText('', true), { ok: true, bytes: 0 })

  const exact = 'a'.repeat(QUEUE_EDIT_MAX_TEXT_BYTES)
  assert.deepEqual(validateQueueEditText(exact, false), {
    ok: true,
    bytes: QUEUE_EDIT_MAX_TEXT_BYTES
  })
  const over = `${exact}中`
  assert.deepEqual(validateQueueEditText(over, true), {
    ok: false,
    reason: 'tooLarge',
    bytes: QUEUE_EDIT_MAX_TEXT_BYTES + 3
  })
})

void test('buildQueueEditPreview truncates cleanly at UTF-8 code-point boundaries', () => {
  assert.deepEqual(buildQueueEditPreview('hello', 10), { text: 'hello', truncated: false })
  const cjk = buildQueueEditPreview('你好世界', 7)
  assert.equal(cjk.text, '你好')
  assert.equal(cjk.truncated, true)
  const emoji = buildQueueEditPreview('a😀b', 4)
  assert.equal(emoji.text, 'a')
  assert.equal(emoji.truncated, true)
})

void test('id and version validators enforce contract formats', () => {
  assert.equal(isValidQueueId('q-1'), true)
  assert.equal(isValidQueueId('   '), false)
  assert.equal(isValidQueueId('a'.repeat(257)), false)

  assert.equal(isValidQueueVersion(HEX64), true)
  assert.equal(isValidQueueVersion('A'.repeat(64)), false)
  assert.equal(isValidQueueVersion('a'.repeat(63)), false)
})

void test('edit result parsers enforce expected IDs, lock flags, bounds, and strip extra fields', () => {
  const start = parseQueueEditStartResult(
    {
      queueItemId: 'q1',
      inputId: 'in1',
      text: 'full text',
      paused: true,
      editing: true,
      editingStartedAt: 1735600000000,
      editToken: 'tok-1',
      version: HEX64,
      hasAttachments: true,
      acpSessionConfig: { secret: 'must-drop' }
    },
    { queueItemId: 'q1', inputId: 'in1' }
  )
  assert.deepEqual(start, {
    queueItemId: 'q1',
    inputId: 'in1',
    text: 'full text',
    paused: true,
    editing: true,
    editingStartedAt: 1735600000000,
    editToken: 'tok-1',
    version: HEX64,
    hasAttachments: true
  })
  assert.equal('acpSessionConfig' in start, false)

  assert.equal(
    parseQueueEditStartResult(
      {
        queueItemId: 'q2',
        inputId: 'in1',
        text: 'x',
        paused: false,
        editing: true,
        editingStartedAt: 1,
        editToken: 'tok-1',
        version: HEX64,
        hasAttachments: false
      },
      { queueItemId: 'q1', inputId: 'in1' }
    ),
    null
  )
  assert.equal(
    parseQueueEditStartResult(
      {
        queueItemId: 'q1',
        inputId: 'in1',
        text: 'x',
        paused: false,
        editing: false,
        editingStartedAt: 1,
        editToken: 'tok-1',
        version: HEX64,
        hasAttachments: false
      },
      { queueItemId: 'q1', inputId: 'in1' }
    ),
    null
  )

  const save = parseQueueEditSaveResult(
    {
      queueItemId: 'q1',
      inputId: 'in1',
      text: 'updated',
      paused: true,
      editing: false,
      version: HEX64_B,
      hasAttachments: false,
      extra: 'drop'
    },
    { queueItemId: 'q1', inputId: 'in1' }
  )
  assert.deepEqual(save, {
    queueItemId: 'q1',
    inputId: 'in1',
    text: 'updated',
    paused: true,
    editing: false,
    version: HEX64_B,
    hasAttachments: false
  })
  assert.equal(
    parseQueueEditSaveResult(
      {
        queueItemId: 'q1',
        inputId: 'in1',
        text: 'a'.repeat(QUEUE_EDIT_MAX_TEXT_BYTES + 1),
        paused: false,
        editing: false,
        version: HEX64_B,
        hasAttachments: false
      },
      { queueItemId: 'q1', inputId: 'in1' }
    ),
    null
  )

  const cancel = parseQueueEditCancelResult(
    {
      queueItemId: 'q1',
      inputId: 'in1',
      paused: false,
      editing: false,
      version: HEX64,
      extra: 'drop'
    },
    { queueItemId: 'q1', inputId: 'in1' }
  )
  assert.deepEqual(cancel, {
    queueItemId: 'q1',
    inputId: 'in1',
    paused: false,
    editing: false,
    version: HEX64
  })
})

void test('error classifiers and edit session helpers prevent saving dead locks and detect unsaved drafts', () => {
  assert.equal(isQueueBusyError(new Error('busy')), true)
  assert.equal(isQueueBusyError(new Error('stale')), false)
  assert.equal(isQueueStaleError(new Error('stale')), true)
  assert.equal(isQueueStaleError(new Error('busy')), false)

  const held = {
    queueItemId: 'q1',
    inputId: 'in1',
    originalText: 'a',
    draftText: 'b',
    paused: false,
    hasAttachments: false,
    editingStartedAt: 1,
    editToken: 'tok',
    expectedVersion: HEX64,
    lockState: 'held',
    message: null
  }
  assert.equal(canSaveQueueEdit(held), true)
  assert.equal(hasUnsavedQueueEdit(held), true)
  assert.equal(canSaveQueueEdit({ ...held, lockState: 'stale', editToken: null }), false)
  assert.equal(hasUnsavedQueueEdit({ ...held, draftText: 'a' }), false)
})

void test('failure resolvers handle unsupported, busy, stale, and lost-reply without dropping drafts', () => {
  const qe = getQueueEditCopy({ send: 'Send' })
  assert.equal(isQueueUnsupportedError(new Error('unsupported')), true)
  assert.equal(isQueueEditUnknownError(new Error('timeout')), true)

  assert.deepEqual(resolveEditStartError(new Error('unsupported'), qe, 'unsupported'), {
    tone: 'warning',
    text: qe.unsupportedError
  })
  assert.deepEqual(resolveEditStartError(new Error('unconfirmed'), qe, 'unconfirmed'), {
    tone: 'warning',
    text: qe.startUnknown
  })

  const held = {
    queueItemId: 'q1',
    inputId: 'in1',
    originalText: 'old',
    draftText: 'user typed text',
    paused: false,
    hasAttachments: false,
    editingStartedAt: 1,
    editToken: 'tok-1',
    expectedVersion: HEX64,
    lockState: 'held',
    message: null
  }

  const saveStale = resolveEditSaveFailure(held, new Error('stale'), qe, 'stale')
  assert.equal(saveStale.releaseLock, true)
  assert.equal(saveStale.clearRowEditing, true)
  assert.equal(saveStale.session.lockState, 'stale')
  assert.equal(saveStale.session.editToken, null)
  assert.equal(saveStale.session.draftText, 'user typed text')
  assert.equal(canSaveQueueEdit(saveStale.session), false)

  const saveUnknown = resolveEditSaveFailure(held, new Error('timeout'), qe, 'timeout')
  assert.equal(saveUnknown.releaseLock, true)
  assert.equal(saveUnknown.clearRowEditing, false)
  assert.equal(saveUnknown.session.lockState, 'unconfirmed')
  assert.equal(saveUnknown.session.editToken, null)
  assert.equal(saveUnknown.session.draftText, 'user typed text')
  assert.equal(canSaveQueueEdit(saveUnknown.session), false)

  const saveValidation = resolveEditSaveFailure(
    held,
    new Error('invalidRequest'),
    qe,
    'invalidRequest'
  )
  assert.equal(saveValidation.releaseLock, false)
  assert.equal(saveValidation.session.lockState, 'held')
  assert.equal(saveValidation.session.editToken, 'tok-1')

  const cancelUnknownUnsaved = resolveEditCancelFailure(
    held,
    true,
    new Error('unconfirmed'),
    qe,
    'unconfirmed'
  )
  assert.equal(cancelUnknownUnsaved.session?.lockState, 'unconfirmed')
  assert.equal(cancelUnknownUnsaved.session?.draftText, 'user typed text')

  const cancelUnknownClean = resolveEditCancelFailure(
    held,
    false,
    new Error('unconfirmed'),
    qe,
    'unconfirmed'
  )
  assert.equal(cancelUnknownClean.session, null)
  assert.deepEqual(cancelUnknownClean.notice, { tone: 'warning', text: qe.cancelUnknown })
})

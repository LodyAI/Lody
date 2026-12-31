import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ATTACHMENT_CHUNK_BYTES,
  MAX_ATTACHMENTS,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  attachmentDraftGuards,
  attachmentsApi,
  bytesToBase64,
  describeFile,
  matchesDescriptor,
  resolveAttachmentMode,
  sanitizeFileName,
  uploadAttachmentChunks,
  validateAttachments
} from './attachment-api.ts'

function fakeFile(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const slices = []
  return {
    size: buf.byteLength,
    slices,
    slice(start, end) {
      slices.push([start, end])
      return {
        async arrayBuffer() {
          return buf.slice(start, end).buffer
        }
      }
    }
  }
}

void test('attachmentDraftGuards blocks submit, resume, reselect and restore while canceling', () => {
  const ready = { uploading: false, canceling: false, ready: true, submitted: false }
  assert.deepEqual(attachmentDraftGuards(ready, true, false, false), {
    canSubmit: true,
    canResume: false,
    canReselect: true,
    canRestore: true
  })
  assert.deepEqual(attachmentDraftGuards({ ...ready, canceling: true }, true, false, false), {
    canSubmit: false,
    canResume: false,
    canReselect: false,
    canRestore: false
  })
  const incomplete = { uploading: false, canceling: true, ready: false, submitted: false }
  assert.deepEqual(attachmentDraftGuards(incomplete, true, false, false), {
    canSubmit: false,
    canResume: false,
    canReselect: false,
    canRestore: false
  })
  assert.deepEqual(attachmentDraftGuards(null, true, false, false), {
    canSubmit: false,
    canResume: false,
    canReselect: false,
    canRestore: true
  })
})

void test('sanitizeFileName and describeFile drop paths and keep only safe metadata', () => {
  assert.equal(sanitizeFileName('/Users/alice/secret/photo.png'), 'photo.png')
  assert.equal(sanitizeFileName('C:\\tmp\\notes.txt'), 'notes.txt')
  assert.equal(sanitizeFileName('   '), 'attachment')

  const img = describeFile({ name: '/a/b/cat.png', type: 'image/png', size: 123 })
  assert.deepEqual(img, {
    kind: 'image',
    fileName: 'cat.png',
    mimeType: 'image/png',
    sizeBytes: 123
  })

  const doc = describeFile({ name: 'report.pdf', type: '', size: 456 })
  assert.deepEqual(doc, {
    kind: 'file',
    fileName: 'report.pdf',
    mimeType: 'application/octet-stream',
    sizeBytes: 456
  })
})

void test('validateAttachments enforces limits, forbids steer, and requires turn id on interruptAndSend', () => {
  const okImg = { kind: 'image', fileName: 'a.png', mimeType: 'image/png', sizeBytes: 10 }
  assert.equal(validateAttachments([okImg], { mode: 'send' }), null)
  assert.equal(validateAttachments([okImg], { mode: 'queue' }), null)
  assert.equal(
    validateAttachments([okImg], { mode: 'interruptAndSend', expectedTurnId: 't-1' }),
    null
  )
  assert.equal(
    validateAttachments([okImg], { mode: 'steer', expectedTurnId: 't-1' }),
    'steer_forbidden'
  )
  assert.equal(
    validateAttachments([okImg], { mode: 'interruptAndSend', expectedTurnId: '  ' }),
    'missing_turn_id'
  )
  assert.equal(validateAttachments([], { mode: 'send' }), 'empty')
  assert.equal(
    validateAttachments(Array(MAX_ATTACHMENTS + 1).fill(okImg), { mode: 'send' }),
    'too_many'
  )
  assert.equal(
    validateAttachments([{ ...okImg, sizeBytes: MAX_IMAGE_BYTES + 1 }], { mode: 'send' }),
    'image_too_large'
  )
  assert.equal(
    validateAttachments(
      [
        {
          kind: 'file',
          fileName: 'big.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: MAX_FILE_BYTES + 1
        }
      ],
      { mode: 'send' }
    ),
    'file_too_large'
  )
  assert.equal(
    validateAttachments(
      [
        {
          kind: 'file',
          fileName: '1.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: MAX_TOTAL_ATTACHMENT_BYTES - 10
        },
        { kind: 'file', fileName: '2.bin', mimeType: 'application/octet-stream', sizeBytes: 11 }
      ],
      { mode: 'send' }
    ),
    'total_too_large'
  )
  assert.equal(resolveAttachmentMode({ mode: 'steer', expectedTurnId: 't' }).ok, false)
})

void test('attachmentsApi emits exact nextAttachments wire payloads without path or digest', async () => {
  const calls = []
  const api = attachmentsApi(async (action, data) => {
    calls.push({ action, data })
    return { received: [0], verified: [0], ready: false, submitted: false }
  })

  await api.begin({
    sessionId: 's1',
    inputId: 'i1',
    text: 'hi',
    mode: 'interruptAndSend',
    expectedTurnId: ' turn-9 ',
    attachments: [{ kind: 'image', fileName: 'x.png', mimeType: 'image/png', sizeBytes: 4 }]
  })
  await api.chunk({ sessionId: 's1', inputId: 'i1', index: 0, offset: 0, base64: 'YWJjZA==' })
  await api.status('s1', 'i1')
  await api.list('s1')
  await api.original('s1', 'i1')
  await api.cancel('s1', 'i1')

  assert.equal(calls.length, 6)
  assert.ok(calls.every((c) => c.action === 'nextAttachments'))
  assert.deepEqual(calls[0].data, {
    sessionId: 's1',
    inputId: 'i1',
    action: 'begin',
    text: 'hi',
    mode: 'interruptAndSend',
    expectedTurnId: 'turn-9',
    attachments: [{ kind: 'image', fileName: 'x.png', mimeType: 'image/png', sizeBytes: 4 }]
  })
  assert.deepEqual(calls[3].data, { sessionId: 's1', action: 'list' })
  assert.deepEqual(calls[5].data, { sessionId: 's1', inputId: 'i1', action: 'cancel' })
  await assert.rejects(() =>
    api.begin({
      sessionId: 's1',
      inputId: 'i2',
      text: 'x',
      mode: 'interruptAndSend',
      attachments: []
    })
  )
})

void test('bytesToBase64 matches Buffer across boundary sizes', () => {
  for (const len of [0, 1, 2, 3, 17, ATTACHMENT_CHUNK_BYTES]) {
    const arr = new Uint8Array(len)
    for (let i = 0; i < len; i++) arr[i] = (i * 31) & 0xff
    assert.equal(bytesToBase64(arr), Buffer.from(arr).toString('base64'))
  }
})

void test('uploadAttachmentChunks resumes from verified offset in bounded serial 32KiB chunks', async () => {
  const total = ATTACHMENT_CHUNK_BYTES * 2 + 105
  const raw = new Uint8Array(total)
  for (let i = 0; i < total; i++) raw[i] = i & 0xff
  const file = fakeFile(raw)
  const sent = []
  const verifiedOffset = 100

  const result = await uploadAttachmentChunks({
    api: {
      async chunk(req) {
        sent.push(req)
        const nextOff = req.offset + Buffer.from(req.base64, 'base64').byteLength
        return {
          received: [nextOff],
          verified: [nextOff],
          ready: nextOff === total,
          submitted: false
        }
      }
    },
    sessionId: 's1',
    inputId: 'i1',
    descriptors: [
      { kind: 'file', fileName: 'data.bin', mimeType: 'application/octet-stream', sizeBytes: total }
    ],
    files: [file],
    // Intentionally disagree: received > verified must resume from verified.
    initialState: { received: [5000], verified: [verifiedOffset], ready: false, submitted: false },
    isCancelled: () => false
  })

  assert.equal(result?.ready, true)
  assert.equal(sent[0].offset, verifiedOffset)
  assert.ok(sent.every((c) => Buffer.from(c.base64, 'base64').byteLength <= ATTACHMENT_CHUNK_BYTES))
  assert.equal(file.slices.length, 3)

  const reassembled = Buffer.concat(sent.map((c) => Buffer.from(c.base64, 'base64')))
  assert.deepEqual(reassembled, Buffer.from(raw.subarray(verifiedOffset)))
})

void test('uploadAttachmentChunks stops on cancel, stall, or missing file without retrying', async () => {
  const desc = {
    kind: 'file',
    fileName: 'a.bin',
    mimeType: 'application/octet-stream',
    sizeBytes: 10
  }
  let calls = 0
  await assert.rejects(() =>
    uploadAttachmentChunks({
      api: {
        async chunk() {
          calls += 1
          return { received: [0], verified: [0], ready: false, submitted: false }
        }
      },
      sessionId: 's1',
      inputId: 'i1',
      descriptors: [desc],
      files: [fakeFile(new Uint8Array(10))],
      initialState: { received: [0], verified: [0], ready: false, submitted: false },
      isCancelled: () => false
    })
  )
  assert.equal(calls, 1)

  const cancelled = await uploadAttachmentChunks({
    api: {
      async chunk() {
        throw new Error('should not run')
      }
    },
    sessionId: 's1',
    inputId: 'i1',
    descriptors: [desc],
    files: [fakeFile(new Uint8Array(10))],
    initialState: { received: [0], verified: [0], ready: false, submitted: false },
    isCancelled: () => true
  })
  assert.equal(cancelled, null)

  assert.equal(
    matchesDescriptor({ name: '/x/a.bin', type: 'application/octet-stream', size: 10 }, desc),
    true
  )
  assert.equal(
    matchesDescriptor({ name: '/x/a.bin', type: 'application/octet-stream', size: 11 }, desc),
    false
  )
})

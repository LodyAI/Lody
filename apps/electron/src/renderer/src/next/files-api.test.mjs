import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FILES_MAX_EDIT_BYTES,
  FILES_READ_PAGE_BYTES,
  appendFileBlocks,
  createFileStreamState,
  encodeTextForSave,
  finalizeTextFormat,
  isDescriptorFormatEditable,
  nextFileReadOffset
} from './files-api.ts'

function b64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

function makeBlock({ version = 'v1', offset, bytes, totalBytes, encoding = 'raw' }) {
  const buf = Buffer.from(bytes)
  return {
    version,
    offset,
    rawLength: buf.byteLength,
    totalBytes,
    encoding,
    encodedLength: b64(buf).length,
    blockDigest: 'sha256:00',
    data: b64(buf)
  }
}

test('empty inlineBlocks with nextOffset=null on non-empty file does not indicate EOF', () => {
  const state = createFileStreamState({ version: 'v1', rawBytes: 102000 })
  appendFileBlocks(state, undefined, { requireProgress: false, reportedNextOffset: null })
  assert.equal(state.error, null)
  assert.equal(state.eof, false)
  assert.equal(state.loadedBytes, 0)
  assert.equal(nextFileReadOffset(state), 0)

  // `read` returning empty blocks when bytes remain must fail with `no_progress`.
  appendFileBlocks(state, [], { requireProgress: true, reportedNextOffset: null })
  assert.equal(state.error, 'no_progress')
  assert.equal(nextFileReadOffset(state), null)
})

test('streams 102000-byte file in 32 KiB pages even when inline range reports nextOffset=null', () => {
  const fullText = '0123456789abcdef\n'.repeat(6000)
  const fullBytes = Buffer.from(fullText, 'utf8')
  assert.equal(fullBytes.byteLength, 102000)

  const state = createFileStreamState({ version: 'v1', rawBytes: fullBytes.byteLength })
  // Simulate server returning only first 16 KiB with nextOffset: null for the inline range.
  appendFileBlocks(
    state,
    [
      makeBlock({
        offset: 0,
        bytes: fullBytes.subarray(0, 16384),
        totalBytes: fullBytes.byteLength
      })
    ],
    { requireProgress: false, reportedNextOffset: null }
  )
  assert.equal(state.error, null)
  assert.equal(state.eof, false)
  assert.equal(nextFileReadOffset(state), 16384)

  while (!state.eof && state.error === null) {
    const offset = nextFileReadOffset(state)
    assert.notEqual(offset, null)
    const slice = fullBytes.subarray(
      offset,
      Math.min(fullBytes.byteLength, offset + FILES_READ_PAGE_BYTES)
    )
    const reportedNext =
      offset + slice.byteLength < fullBytes.byteLength ? offset + slice.byteLength : null
    appendFileBlocks(
      state,
      [makeBlock({ offset, bytes: slice, totalBytes: fullBytes.byteLength })],
      { requireProgress: true, reportedNextOffset: reportedNext }
    )
  }

  assert.equal(state.error, null)
  assert.equal(state.eof, true)
  const finalized = finalizeTextFormat(state, { encoding: 'utf8', bom: false, eol: 'lf' })
  assert.equal(finalized.ok, true)
  if (finalized.ok) {
    assert.equal(finalized.text, fullText)
    assert.deepEqual(finalized.format, { hasBom: false, eol: 'lf' })
  }
})

test('streaming fatal UTF-8 decoder handles split multibyte characters without U+FFFD', () => {
  const text = '你好世界🚀tail'
  const raw = Buffer.from(text, 'utf8')
  const state = createFileStreamState({ version: 'v1', rawBytes: raw.byteLength })

  // Split every single byte (cuts through 3-byte CJK and 4-byte emoji sequences).
  for (let i = 0; i < raw.byteLength; i += 1) {
    appendFileBlocks(
      state,
      [makeBlock({ offset: i, bytes: raw.subarray(i, i + 1), totalBytes: raw.byteLength })],
      { requireProgress: true }
    )
  }

  assert.equal(state.error, null)
  assert.equal(state.eof, true)
  assert.equal(state.text.includes('\uFFFD'), false)
  assert.equal(state.text, text)
})

test('rejects invalid UTF-8 and truncated sequences at EOF', () => {
  const truncated = Buffer.from([0xe4, 0xbd]) // incomplete CJK lead
  const state = createFileStreamState({ version: 'v1', rawBytes: truncated.byteLength })
  appendFileBlocks(
    state,
    [makeBlock({ offset: 0, bytes: truncated, totalBytes: truncated.byteLength })],
    {
      requireProgress: true
    }
  )
  assert.equal(state.error, 'invalid_encoding')
  assert.equal(state.eof, false)
})

test('preserves UTF-8 BOM + CRLF split across chunks and round-trips losslessly', () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf])
  const body = Buffer.from('alpha\r\nbeta\r\n', 'utf8')
  const raw = Buffer.concat([bom, body])
  const state = createFileStreamState({ version: 'v1', rawBytes: raw.byteLength })

  // Split right inside the 3-byte BOM and inside CRLF.
  const cuts = [0, 1, 8, 9, raw.byteLength]
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    appendFileBlocks(
      state,
      [
        makeBlock({
          offset: cuts[i],
          bytes: raw.subarray(cuts[i], cuts[i + 1]),
          totalBytes: raw.byteLength
        })
      ],
      { requireProgress: true }
    )
  }

  const finalized = finalizeTextFormat(state, { encoding: 'utf8', bom: true, eol: 'crlf' })
  assert.equal(finalized.ok, true)
  if (!finalized.ok) return
  assert.equal(finalized.text, 'alpha\nbeta\n')
  assert.deepEqual(finalized.format, { hasBom: true, eol: 'crlf' })

  const reencoded = encodeTextForSave('alpha\ngamma\n', finalized.format)
  assert.deepEqual(
    Buffer.from(reencoded),
    Buffer.concat([bom, Buffer.from('alpha\r\ngamma\r\n', 'utf8')])
  )
})

test('rejects mixed EOL, bare CR, and unsupported or mismatched formats', () => {
  for (const sample of ['a\r\nb\nc', 'a\rb']) {
    const raw = Buffer.from(sample, 'utf8')
    const state = createFileStreamState({ version: 'v1', rawBytes: raw.byteLength })
    appendFileBlocks(state, [makeBlock({ offset: 0, bytes: raw, totalBytes: raw.byteLength })], {
      requireProgress: true
    })
    assert.deepEqual(finalizeTextFormat(state), { ok: false, error: 'mixed_eol' })
  }

  assert.equal(isDescriptorFormatEditable({ encoding: 'latin1' }), 'unsupported_encoding')
  assert.equal(isDescriptorFormatEditable({ encoding: 'utf8', eol: 'mixed' }), 'mixed_eol')

  const plain = Buffer.from('hello\n', 'utf8')
  const state = createFileStreamState({ version: 'v1', rawBytes: plain.byteLength })
  appendFileBlocks(state, [makeBlock({ offset: 0, bytes: plain, totalBytes: plain.byteLength })], {
    requireProgress: true
  })
  assert.deepEqual(finalizeTextFormat(state, { encoding: 'utf8', bom: true, eol: 'lf' }), {
    ok: false,
    error: 'format_mismatch'
  })
})

test('rejects budget overflow, version mismatch, gaps, unknown encoding, and bad base64', () => {
  const over = createFileStreamState({ version: 'v1', rawBytes: FILES_MAX_EDIT_BYTES + 1 })
  assert.equal(over.error, 'too_large')
  assert.equal(nextFileReadOffset(over), null)

  const sample = Buffer.from('abcdef', 'utf8')

  const verState = createFileStreamState({ version: 'v1', rawBytes: sample.byteLength })
  appendFileBlocks(
    verState,
    [makeBlock({ version: 'v2', offset: 0, bytes: sample, totalBytes: sample.byteLength })],
    { requireProgress: true }
  )
  assert.equal(verState.error, 'version_mismatch')

  const gapState = createFileStreamState({ version: 'v1', rawBytes: sample.byteLength })
  appendFileBlocks(
    gapState,
    [makeBlock({ offset: 1, bytes: sample.subarray(1), totalBytes: sample.byteLength })],
    { requireProgress: true }
  )
  assert.equal(gapState.error, 'block_gap')

  const encState = createFileStreamState({ version: 'v1', rawBytes: sample.byteLength })
  appendFileBlocks(
    encState,
    [makeBlock({ offset: 0, bytes: sample, totalBytes: sample.byteLength, encoding: 'gzip' })],
    { requireProgress: true }
  )
  assert.equal(encState.error, 'unsupported_encoding')

  const b64State = createFileStreamState({ version: 'v1', rawBytes: sample.byteLength })
  appendFileBlocks(
    b64State,
    [
      {
        ...makeBlock({ offset: 0, bytes: sample, totalBytes: sample.byteLength }),
        data: '!!!bad!!!'
      }
    ],
    { requireProgress: true }
  )
  assert.equal(b64State.error, 'invalid_base64')
})

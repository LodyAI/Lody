import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_CHUNK_BYTES,
  MAX_IMAGE_PIXELS,
  assetsApi,
  decodeBase64Strict,
  decodeVerifiedUtf8,
  formatAssetSize,
  isImagePixelBudgetSafe,
  loadAssetBytes,
  validAssetId
} from './assets-api.ts'

const ASSET_ID = 'a1:0123456789abcdef'

function b64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

void test('assetsApi validates list contract, readable invariants, and rejects unsafe MIME or stale version', async () => {
  const api = assetsApi(async (payload) => {
    assert.deepEqual(payload, { action: 'list', sessionId: 's1', id: 'm1', version: 7 })
    return {
      id: 'm1',
      version: 7,
      items: [
        {
          assetId: ASSET_ID,
          index: 0,
          kind: 'image',
          name: 'shot.png',
          mimeType: 'image/png',
          sizeBytes: 12,
          readable: true,
          reason: null
        },
        {
          assetId: 'a1:fedcba9876543210',
          index: 1,
          kind: 'file',
          name: 'bad.svg',
          mimeType: null,
          sizeBytes: null,
          readable: false,
          reason: 'unsupported_type'
        }
      ]
    }
  })
  const list = await api.list('s1', 'm1', 7)
  assert.equal(list.items.length, 2)
  assert.equal(list.items[0].readable, true)
  assert.equal(list.items[1].reason, 'unsupported_type')

  const svgApi = assetsApi(async () => ({
    id: 'm1',
    version: 7,
    items: [
      {
        assetId: ASSET_ID,
        index: 0,
        kind: 'image',
        name: 'x.svg',
        mimeType: 'image/svg+xml',
        sizeBytes: 10,
        readable: true,
        reason: null
      }
    ]
  }))
  await assert.rejects(() => svgApi.list('s1', 'm1', 7), { message: 'unconfirmed' })

  const staleApi = assetsApi(async () => ({ id: 'm1', version: 8, items: [] }))
  await assert.rejects(() => staleApi.list('s1', 'm1', 7), { message: 'stale' })

  assert.equal(validAssetId(ASSET_ID), true)
  assert.equal(validAssetId('a1:short'), false)
  assert.equal(validAssetId('a2:0123456789abcdef'), false)
})

void test('loadAssetBytes streams multi-chunk text, checks bounds, and cancels cleanly', async () => {
  const full = new TextEncoder().encode('hello next assets world')
  const part1 = full.subarray(0, 10)
  const part2 = full.subarray(10)
  const offsets = []
  const api = assetsApi(async (payload) => {
    assert.equal(payload.length, MAX_CHUNK_BYTES)
    offsets.push(payload.offset)
    const part = payload.offset === 0 ? part1 : part2
    return {
      id: 'm1',
      version: 3,
      assetId: ASSET_ID,
      index: 0,
      kind: 'text',
      mimeType: 'text/plain',
      offset: payload.offset,
      length: part.byteLength,
      totalBytes: full.byteLength,
      base64: b64(part),
      more: payload.offset === 0
    }
  })

  const progress = []
  const loaded = await loadAssetBytes(
    api,
    { sessionId: 's1', id: 'm1', version: 3, assetId: ASSET_ID, index: 0, expectedKind: 'text' },
    { onProgress: (done, total) => progress.push([done, total]) }
  )
  assert.ok(loaded)
  assert.deepEqual(offsets, [0, 10])
  assert.deepEqual(progress, [
    [10, full.byteLength],
    [full.byteLength, full.byteLength]
  ])
  assert.equal(decodeVerifiedUtf8(loaded.bytes), 'hello next assets world')

  // Cancellation aborts before next chunk without returning bytes.
  let checks = 0
  const cancelled = await loadAssetBytes(
    api,
    { sessionId: 's1', id: 'm1', version: 3, assetId: ASSET_ID, index: 0, expectedKind: 'text' },
    { isCancelled: () => ++checks >= 2 }
  )
  assert.equal(cancelled, null)

  // Non-advancing chunk (length 0 with more:true) fails closed instead of looping.
  const loopApi = assetsApi(async () => ({
    id: 'm1',
    version: 3,
    assetId: ASSET_ID,
    index: 0,
    kind: 'text',
    mimeType: 'text/plain',
    offset: 0,
    length: 0,
    totalBytes: 10,
    base64: '',
    more: true
  }))
  await assert.rejects(
    () =>
      loadAssetBytes(loopApi, {
        sessionId: 's1',
        id: 'm1',
        version: 3,
        assetId: ASSET_ID,
        index: 0,
        expectedKind: 'text'
      }),
    { message: 'unconfirmed' }
  )
})

void test('strict base64, utf8 NUL rejection, pixel budget, and size formatting', () => {
  assert.deepEqual(decodeBase64Strict('', 0), new Uint8Array(0))
  assert.throws(() => decodeBase64Strict('AAAA', 0), { message: 'unconfirmed' })
  assert.throws(() => decodeBase64Strict('AA==', 4), { message: 'unconfirmed' })
  assert.throws(() => decodeVerifiedUtf8(new Uint8Array([0x61, 0x00, 0x62])), {
    message: 'unsupported_type'
  })
  assert.equal(isImagePixelBudgetSafe(1920, 1080), true)
  assert.equal(isImagePixelBudgetSafe(5000, 5000), false)
  assert.equal(isImagePixelBudgetSafe(0, 10), false)
  assert.equal(
    isImagePixelBudgetSafe(Math.sqrt(MAX_IMAGE_PIXELS), Math.sqrt(MAX_IMAGE_PIXELS)),
    true
  )
  assert.equal(formatAssetSize(512), '512 B')
  assert.equal(formatAssetSize(2048), '2.0 KB')
  assert.equal(formatAssetSize(2 * 1024 * 1024), '2.00 MB')
})
